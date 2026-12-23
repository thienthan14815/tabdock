import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { ManagedBrowser } from '../browsers/manager.ts';
import type { CdpClient } from '../cdp/client.ts';
import type { ExtensionConnection } from '../cdp/extensions.ts';
import type { AppServices } from '../core/services.ts';
import { HttpError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { connectToPage } from './pages.ts';
import { NO_PARAMS, paramsValidator } from './protocol.ts';

type Encoder = ChildProcessByStdio<Writable, null, Readable>;

const FRAME_RATE = 25;
const MIN_SIDE = 16;
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1080;
const MAX_DURATION_MS = 10 * 60 * 1000;
const MAX_BYTES = 64 * 1024 * 1024;
/** Encoders running at once across the server; each one is a process using a full core. */
const MAX_ACTIVE = 4;
/** Frames waiting for the encoder. Past this the encoder is behind and frames are skipped. */
const ENCODER_BACKLOG_BYTES = 8 * 1024 * 1024;
const FINALISE_TIMEOUT_MS = 60_000;
const KILL_TIMEOUT_MS = 5000;
const JPEG_QUALITY = 80;

const BROWSER_RECORDINGS = Symbol('live.recordings');
const CONNECTION_RECORDINGS = Symbol('live.connection-recordings');

const NOT_ENABLED = 'Recording is off for this browser. Connect with record=true to use it.';
const NO_ENCODER = 'Recording needs ffmpeg, which could not be started on this server. Install it or set FFMPEG_PATH.';

/** A failure the client is told about in the `error` field of the result. */
class RecordingError extends Error {}

interface FrameSize {
  width: number;
  height: number;
}

function clampEven(value: number, max: number): number {
  const bounded = Math.max(MIN_SIDE, Math.min(max, Math.round(value)));
  return bounded - (bounded % 2);
}

function encoderArguments(size: FrameSize, output: string): string[] {
  const { width, height } = size;
  // Frames whose shape changes mid-recording are fitted into the size the recording started with.
  const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'image2pipe',
    '-framerate',
    String(FRAME_RATE),
    '-c:v',
    'mjpeg',
    '-i',
    'pipe:0',
    '-vf',
    `${fit},format=yuv420p`,
    '-c:v',
    'libvpx',
    '-deadline',
    'realtime',
    '-cpu-used',
    '8',
    '-b:v',
    '1M',
    '-an',
    '-t',
    String(MAX_DURATION_MS / 1000),
    '-fs',
    String(MAX_BYTES),
    '-f',
    'webm',
    output,
  ];
}

/** Starts the encoder without a shell. Rejects with `RecordingError` when the program is missing. */
function startEncoder(executable: string, args: string[]): Promise<Encoder> {
  return new Promise<Encoder>((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, shell: false });
    child.once('error', () => reject(new RecordingError(NO_ENCODER)));
    child.once('spawn', () => {
      child.removeAllListeners('error');
      child.on('error', () => undefined);
      resolve(child);
    });
  });
}

interface RecordingInit {
  client: CdpClient;
  encoder: Encoder;
  directory: string;
  file: string;
  logger: Logger;
  onDisposed(): void;
}

/** One screen recording: screencast frames of a page, fed to an encoder at a steady rate. */
class Recording {
  readonly #client: CdpClient;
  readonly #encoder: Encoder;
  readonly #directory: string;
  readonly #file: string;
  readonly #logger: Logger;
  readonly #onDisposed: () => void;
  readonly #exited: Promise<void>;
  readonly #ticker: NodeJS.Timeout;
  readonly #limit: NodeJS.Timeout;
  #capturing = true;
  #latest: Buffer | null = null;
  #startedAt = 0;
  #written = 0;
  #encoderLog = '';
  #disposal: Promise<void> | null = null;

  constructor(init: RecordingInit) {
    this.#client = init.client;
    this.#encoder = init.encoder;
    this.#directory = init.directory;
    this.#file = init.file;
    this.#logger = init.logger;
    this.#onDisposed = init.onDisposed;

    this.#exited = new Promise<void>((resolve) => {
      this.#encoder.once('exit', () => {
        // The encoder also stops by itself at the size and duration limits.
        this.#stopCapture();
        resolve();
      });
    });
    this.#encoder.stdin.on('error', () => undefined);
    this.#encoder.stderr.on('data', (chunk: Buffer) => {
      this.#encoderLog = (this.#encoderLog + chunk.toString('utf8')).slice(-2000);
    });

    this.#ticker = setInterval(() => this.#pump(), 1000 / FRAME_RATE);
    this.#limit = setTimeout(() => this.#stopCapture(), MAX_DURATION_MS);
    this.#ticker.unref();
    this.#limit.unref();

    this.#client.on('Page.screencastFrame', (params) => {
      if (typeof params.sessionId === 'number') {
        void this.#client.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
      }
      if (!this.#capturing || typeof params.data !== 'string') return;
      this.#latest = Buffer.from(params.data, 'base64');
      if (this.#startedAt === 0) this.#startedAt = Date.now();
    });
    // The page went away: nobody can collect this recording any more.
    this.#client.onClose(() => void this.dispose());
  }

  async begin(size: FrameSize): Promise<void> {
    // A background tab is not painted and would give no frames.
    await this.#client.send('Page.bringToFront');
    await this.#client.send('Page.startScreencast', {
      format: 'jpeg',
      quality: JPEG_QUALITY,
      maxWidth: size.width,
      maxHeight: size.height,
      everyNthFrame: 1,
    });
  }

  /** Stops capturing and returns the finished WebM. The recording is gone afterwards either way. */
  async finish(): Promise<Buffer> {
    try {
      if (this.#disposal) throw new RecordingError('The recording was discarded.');
      this.#stopCapture();
      await this.#waitForExit(FINALISE_TIMEOUT_MS);
      if (this.#written === 0) throw new RecordingError('The page produced no frames to record.');
      const data = await readFile(this.#file);
      if (data.length === 0) throw new RecordingError('The encoder produced no output.');
      return data;
    } catch (error) {
      if (this.#encoderLog) this.#logger.warn('The recording encoder reported a problem', { output: this.#encoderLog });
      throw error;
    } finally {
      await this.dispose();
    }
  }

  /** Stops everything this recording started and removes its files. Safe to call more than once. */
  dispose(): Promise<void> {
    this.#disposal ??= (async () => {
      this.#capturing = false;
      clearInterval(this.#ticker);
      clearTimeout(this.#limit);
      this.#client.close();
      if (this.#encoder.exitCode === null && this.#encoder.signalCode === null) {
        this.#encoder.kill();
        if (!(await this.#waitForExit(KILL_TIMEOUT_MS))) this.#encoder.kill('SIGKILL');
        await this.#waitForExit(KILL_TIMEOUT_MS);
      }
      try {
        await rm(this.#directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
      } catch (error) {
        this.#logger.warn('A recording directory could not be removed', { directory: this.#directory, error });
      }
      this.#onDisposed();
    })();
    return this.#disposal;
  }

  /**
   * The screencast only yields a frame when the page changes, so the newest frame is repeated at
   * a fixed rate. That keeps the video in step with the clock, pauses included.
   */
  #pump(): void {
    const frame = this.#latest;
    const { stdin } = this.#encoder;
    if (!frame || stdin.destroyed || stdin.writableEnded) return;
    const owed = Math.floor(((Date.now() - this.#startedAt) / 1000) * FRAME_RATE) + 1 - this.#written;
    for (let count = 0; count < Math.min(owed, FRAME_RATE); count += 1) {
      if (stdin.writableLength > ENCODER_BACKLOG_BYTES) break;
      stdin.write(frame);
      this.#written += 1;
    }
  }

  #stopCapture(): void {
    if (!this.#capturing) return;
    this.#pump();
    this.#capturing = false;
    clearInterval(this.#ticker);
    clearTimeout(this.#limit);
    void this.#client.send('Page.stopScreencast').catch(() => undefined);
    const { stdin } = this.#encoder;
    if (!stdin.destroyed && !stdin.writableEnded) stdin.end();
  }

  /** Resolves true when the encoder has exited within the time given. */
  #waitForExit(timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
      void this.#exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/** The recordings a client connection started. */
interface OwnedRecordings {
  recordings: Set<Recording>;
  closed: boolean;
}

export interface RecordingFeature {
  /** Discards every recording and waits until no encoder or temporary file is left. */
  shutdown(): Promise<void>;
}

const validateStart = paramsValidator<{ width?: number; height?: number }>({
  type: 'object',
  additionalProperties: false,
  properties: {
    width: { type: 'number', minimum: MIN_SIDE, maximum: MAX_WIDTH },
    height: { type: 'number', minimum: MIN_SIDE, maximum: MAX_HEIGHT },
  },
});

const validateStop = paramsValidator<{ encoding?: 'binary' | 'base64' }>({
  type: 'object',
  additionalProperties: false,
  properties: { encoding: { enum: ['binary', 'base64'] } },
});

const validateNone = paramsValidator<Record<string, never>>(NO_PARAMS);

export function registerRecording(services: AppServices): RecordingFeature {
  const { config, browsers } = services;
  const logger = services.logger.child('recording');
  const active = new Set<Recording>();
  const starting = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  let stopped = false;

  browsers.provide('record');

  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    const forget = (): void => void pending.delete(work);
    work.then(forget, forget);
    return work;
  };

  const recordingsOf = (browser: ManagedBrowser): Map<string, Recording> => {
    let recordings = browser.state.get(BROWSER_RECORDINGS) as Map<string, Recording> | undefined;
    if (!recordings) {
      const created = new Map<string, Recording>();
      recordings = created;
      browser.state.set(BROWSER_RECORDINGS, created);
      browser.onClose(() => {
        for (const recording of created.values()) void track(recording.dispose());
      });
    }
    return recordings;
  };

  /** A client that goes away can no longer collect its recordings, so they are discarded. */
  const ownedBy = (connection: ExtensionConnection): OwnedRecordings => {
    let owned = connection.state.get(CONNECTION_RECORDINGS) as OwnedRecordings | undefined;
    if (!owned) {
      const created: OwnedRecordings = { recordings: new Set(), closed: false };
      owned = created;
      connection.state.set(CONNECTION_RECORDINGS, created);
      connection.onClose(() => {
        created.closed = true;
        for (const recording of created.recordings) void track(recording.dispose());
      });
    }
    return owned;
  };

  const frameSize = async (client: CdpClient, requested: { width?: number; height?: number }): Promise<FrameSize> => {
    let { width, height } = requested;
    if (width === undefined || height === undefined) {
      const metrics = await client.send<{ cssVisualViewport?: { clientWidth?: number; clientHeight?: number } }>(
        'Page.getLayoutMetrics',
        {},
        null,
        5000,
      );
      width ??= metrics.cssVisualViewport?.clientWidth || 1280;
      height ??= metrics.cssVisualViewport?.clientHeight || 720;
    }
    return { width: clampEven(width, MAX_WIDTH), height: clampEven(height, MAX_HEIGHT) };
  };

  const start = async (
    browser: ManagedBrowser,
    targetId: string,
    requested: { width?: number; height?: number },
    onDisposed: (recording: Recording) => void,
  ): Promise<Recording> => {
    const client = await connectToPage(browser, targetId);
    let directory: string | null = null;
    let recording: Recording | null = null;
    try {
      const size = await frameSize(client, requested);
      const root = join(config.dataDir, 'tmp');
      await mkdir(root, { recursive: true });
      directory = await mkdtemp(join(root, 'recording-'));
      const file = join(directory, 'recording.webm');
      const encoder = await startEncoder(config.executables.ffmpeg ?? 'ffmpeg', encoderArguments(size, file));
      const created: Recording = new Recording({
        client,
        encoder,
        directory,
        file,
        logger,
        onDisposed: () => onDisposed(created),
      });
      recording = created;
      await created.begin(size);
      return created;
    } catch (error) {
      if (recording) await recording.dispose();
      else {
        client.close();
        if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
      }
      throw error;
    }
  };

  services.extensions.register('startRecording', async (context) => {
    const requested = validateStart(context.params);
    const { browser, connection } = context;
    if (!browser.options.record) return { recording: false, error: NOT_ENABLED };
    const targetId = await context.targetId();
    const recordings = recordingsOf(browser);
    const key = `${browser.id}/${targetId}`;
    if (recordings.has(targetId) || starting.has(key)) {
      return { recording: true, error: 'A recording of this page is already running.' };
    }
    if (stopped || active.size + starting.size >= MAX_ACTIVE) {
      return { recording: false, error: `This server runs at most ${MAX_ACTIVE} recordings at a time.` };
    }

    const owned = ownedBy(connection);
    starting.add(key);
    try {
      const recording = await track(
        start(browser, targetId, requested, (disposed) => {
          active.delete(disposed);
          owned.recordings.delete(disposed);
          if (recordings.get(targetId) === disposed) recordings.delete(targetId);
        }),
      );
      active.add(recording);
      recordings.set(targetId, recording);
      owned.recordings.add(recording);
      // Any of these may have happened while the encoder was starting, after their listeners ran.
      if (stopped || browser.isClosed || owned.closed) {
        await track(recording.dispose());
        return { recording: false, error: 'The session ended before the recording could start.' };
      }
      return { recording: true };
    } catch (error) {
      if (error instanceof RecordingError || error instanceof HttpError) {
        return { recording: false, error: error.message };
      }
      throw error;
    } finally {
      starting.delete(key);
    }
  });

  services.extensions.register('stopRecording', async (context) => {
    const { encoding = 'binary' } = validateStop(context.params);
    const targetId = await context.targetId();
    const recordings = context.browser.state.get(BROWSER_RECORDINGS) as Map<string, Recording> | undefined;
    const recording = recordings?.get(targetId);
    if (!recording) return { error: 'No recording of this page is running.' };
    try {
      const data = await track(recording.finish());
      // "binary" is one character per byte, which is what Buffer.from(value, 'binary') reverses.
      return { value: data.toString(encoding === 'base64' ? 'base64' : 'latin1') };
    } catch (error) {
      if (!(error instanceof RecordingError)) logger.warn('A recording could not be completed', { error });
      return { error: error instanceof RecordingError ? error.message : 'The recording could not be completed.' };
    }
  });

  services.extensions.register('stopSessionRecording', async (context) => {
    validateNone(context.params);
    return { error: 'Session replay is not available on this server, so there is no session recording to stop.' };
  });

  return {
    shutdown: async () => {
      stopped = true;
      await Promise.allSettled([...active].map((recording) => recording.dispose()));
      // A start that was under way adds its own clean-up when it notices the server has stopped.
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}
