import { WebSocket, type RawData } from 'ws';
import type { ManagedBrowser } from '../browsers/manager.ts';
import type { CdpClient } from '../cdp/client.ts';
import { CLOSE_GOING_AWAY, CLOSE_NORMAL, CLOSE_POLICY } from '../cdp/pipe.ts';
import { TooManyRequests } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { PageWatch } from './follow.ts';
import type { PageSizes } from './sizing.ts';
import { MAX_VIEWERS, type InstructionCard, type LiveOptions } from './options.ts';
import { connectToPage, describePage, type PageLabel } from './pages.ts';
import {
  parseViewerMessage,
  toInputCommands,
  type Geometry,
  type InputCommand,
  type ViewerFeedback,
  type ViewportSize,
} from './viewer-input.ts';

export type LiveEndReason = 'closed' | 'timeout' | 'target_destroyed' | 'userDone' | 'userFailed';
export type LiveEvent = 'liveComplete' | 'liveViewerConnected';
/** Delivers an event to the client that created the view. */
export type LiveNotify = (event: LiveEvent, params: Record<string, unknown>) => void;

export interface LiveOutcome {
  reason: LiveEndReason;
  feedback: ViewerFeedback | null;
}

export interface LiveViewInit {
  id: string;
  browser: ManagedBrowser;
  /** The page the view starts on. */
  targetId: string;
  options: LiveOptions;
  /** A session of our own on that page. The view owns it and closes it when it moves on or ends. */
  client: CdpClient;
  /** Present in follow mode. The view owns it. */
  watch: PageWatch | null;
  /** Ids of the browser's open pages, the one it showed most recently first. */
  recentPages(): Promise<string[]>;
  /** Changes the size of pages of this browser. Shared with the browser's other views. */
  sizes: PageSizes;
  logger: Logger;
  heartbeatMs: number;
  notify: LiveNotify | null;
  onEnd(view: LiveView): void;
  /** Makes work that finishes after `end()` returned, such as giving a page its size back, known to the owner. */
  track(work: Promise<void>): void;
}

interface Frame {
  sequence: number;
  data: Buffer;
  geometry: Geometry;
}

/** The page a view is showing, with the session of our own on it. */
interface Shown {
  targetId: string;
  client: CdpClient;
  casting: boolean;
  castSince: number;
  /** Frames received since the screencast last started. */
  castFrames: number;
  /** The size the page last said it has, and how often the screencast was restarted to match it. */
  sized: { key: string; restarts: number } | null;
}

interface Viewer {
  socket: WebSocket;
  alive: boolean;
  /** True while a frame is on its way; the next one waits, and only the newest is kept. */
  sending: boolean;
  sentSequence: number;
  sentGeometry: Geometry | null;
  windowStart: number;
  windowCount: number;
  windowBytes: number;
  pressed: { x: number; y: number; button: string } | null;
  touching: boolean;
  /** Size of this viewer's window, once it has said so. */
  size: ViewportSize | null;
}

const MAX_FRAME_SIDE = 1920;
const IDLE_NOTICE_MS = 2000;
const PROBE_INTERVAL_MS = 2000;
const PROBE_TIMEOUT_MS = 1500;
/** A page that has just opened has no address yet; it is asked again after these delays. */
const PROBE_AFTER_SWITCH_MS = [0, 400, 1200];
/** A page that was just given a size is asked whether its picture has caught up. */
const PROBE_AFTER_RESIZE_MS = [150, 600, 1500];
/** How long a screencast that has just started is given to show the size of its page. */
const FIRST_FRAME_MS = 1000;
const MAX_RESTARTS_PER_SIZE = 3;
const INPUT_TIMEOUT_MS = 10_000;
/** Input commands waiting for the page to answer. Beyond this the page is stuck and input is dropped. */
const MAX_INPUT_IN_FLIGHT = 128;
const MESSAGES_PER_SECOND = 400;
const FLOOD_PER_SECOND = 4000;
/**
 * Real input is a few kilobytes a second. A viewer that sends this much is cut off instead of
 * being read and ignored.
 */
const FLOOD_BYTES_PER_SECOND = 2 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
const CLOSE_GRACE_MS = 3000;
/** A page is given a new size at most this often, however fast a viewer's window changes. */
const RESIZE_INTERVAL_MS = 250;
const NEW_PAGE_RETRY_MS = 250;

function byteLength(raw: RawData): number {
  if (Array.isArray(raw)) return raw.reduce((total, part) => total + part.length, 0);
  return raw.byteLength;
}

function toBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.close(code, reason.slice(0, 120));
    // A peer that never answers the close frame must not keep the socket.
    setTimeout(() => socket.terminate(), CLOSE_GRACE_MS).unref();
  } else if (socket.readyState === WebSocket.CONNECTING) {
    socket.terminate();
  }
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * One shareable view: a screencast that runs while somebody is watching, the viewers it is sent
 * to and, for interactable views, their input on its way back. A view in tab mode stays on one
 * page; in follow mode it moves to pages that open and returns when they close.
 */
export class LiveView {
  readonly id: string;
  readonly browser: ManagedBrowser;
  /** The page the view was made for. It identifies the view among those of its browser. */
  readonly homeTargetId: string;
  readonly interactable: boolean;
  readonly timeoutMs: number;
  readonly expiresAt: number;
  readonly #options: LiveOptions;
  readonly #logger: Logger;
  readonly #onEnd: (view: LiveView) => void;
  readonly #track: (work: Promise<void>) => void;
  readonly #watch: PageWatch | null;
  readonly #recentPages: () => Promise<string[]>;
  readonly #sizes: PageSizes;
  readonly #viewers = new Set<Viewer>();
  readonly #expiry: NodeJS.Timeout;
  readonly #heartbeat: NodeJS.Timeout;
  readonly #probeTimer: NodeJS.Timeout;
  #idleNotice: NodeJS.Timeout | null = null;
  #resizeTimer: NodeJS.Timeout | null = null;
  #resizedAt = 0;
  #notify: LiveNotify | null;
  #card: InstructionCard | null;
  #outcome: LiveOutcome | null = null;
  #reserved = 0;
  #shown: Shown;
  /** Pages this view has shown, the most recent last. */
  #history: string[];
  /** Everything that changes a page or moves between pages runs through here, one step at a time. */
  #work: Promise<void> = Promise.resolve();
  #frame: Frame | null = null;
  #geometry: Geometry | null = null;
  #sequence = 0;
  #hidden = false;
  #label: PageLabel | null = null;
  /** True from a move to another page until the viewers have been told about it. */
  #moved = false;
  #probing: Shown | null = null;
  #inputInFlight = 0;

  constructor(init: LiveViewInit) {
    this.id = init.id;
    this.browser = init.browser;
    this.homeTargetId = init.targetId;
    this.interactable = init.options.interactable;
    this.timeoutMs = init.options.timeoutMs;
    this.expiresAt = Date.now() + init.options.timeoutMs;
    this.#options = init.options;
    this.#card = init.options.card;
    this.#logger = init.logger;
    this.#notify = init.notify;
    this.#onEnd = init.onEnd;
    this.#track = init.track;
    this.#watch = init.watch;
    this.#recentPages = init.recentPages;
    this.#sizes = init.sizes;
    this.#history = [init.targetId];
    this.#shown = this.#show(init.targetId, init.client);

    this.#expiry = setTimeout(() => this.end('timeout'), init.options.timeoutMs);
    this.#heartbeat = setInterval(() => this.#ping(), init.heartbeatMs);
    this.#probeTimer = setInterval(() => {
      if (this.#shown.casting) void this.#probe();
    }, PROBE_INTERVAL_MS);
    for (const timer of [this.#expiry, this.#heartbeat, this.#probeTimer]) timer.unref();

    this.#watch?.onOpened((targetId) => void this.#enqueue(() => this.#adopt(targetId, true).then(() => undefined)));
    // Registered last: a session that is already closed ends the view on the spot, timers included.
    this.#listen(this.#shown);
    void this.#probe();
  }

  get outcome(): LiveOutcome | null {
    return this.#outcome;
  }

  get viewerCount(): number {
    return this.#outcome ? 0 : this.#viewers.size;
  }

  /** Stops sending events to the creator, whose connection has gone away. */
  dropNotify(): void {
    this.#notify = null;
  }

  setCard(card: InstructionCard | null): void {
    this.#card = card;
    this.#broadcast({ type: 'card', card });
  }

  /**
   * Holds a viewer slot while the WebSocket handshake completes, so two handshakes racing for the
   * last slot cannot both get it. Call the returned function once the handshake is settled.
   */
  reserve(): () => void {
    if (this.#viewers.size + this.#reserved >= MAX_VIEWERS) {
      throw new TooManyRequests(`This live view already has ${MAX_VIEWERS} viewers, which is the limit.`);
    }
    this.#reserved += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#reserved -= 1;
    };
  }

  /** Adds a connected viewer. Resolves when that viewer has gone. */
  attach(socket: WebSocket, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const viewer: Viewer = {
        socket,
        alive: true,
        sending: false,
        sentSequence: 0,
        sentGeometry: null,
        windowStart: Date.now(),
        windowCount: 0,
        windowBytes: 0,
        pressed: null,
        touching: false,
        size: null,
      };
      const onAbort = (): void => closeSocket(socket, CLOSE_GOING_AWAY, 'The server is shutting down.');

      socket.on('message', (raw, isBinary) => this.#onMessage(viewer, raw, isBinary));
      socket.on('pong', () => {
        viewer.alive = true;
      });
      // The socket library has by now answered a protocol error or an oversized message with a
      // close frame of its own. That frame must get out, so the socket is not destroyed at once.
      socket.on('error', () => {
        setTimeout(() => socket.terminate(), CLOSE_GRACE_MS).unref();
      });
      socket.on('close', () => {
        signal.removeEventListener('abort', onAbort);
        this.#detach(viewer);
        resolve();
      });

      if (this.#outcome) {
        this.#send(viewer, { type: 'end', reason: this.#outcome.reason });
        closeSocket(socket, CLOSE_NORMAL, this.#outcome.reason);
        return;
      }
      this.#viewers.add(viewer);
      if (this.#idleNotice) clearTimeout(this.#idleNotice);
      this.#idleNotice = null;
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      this.#send(viewer, {
        type: 'hello',
        interactable: this.interactable,
        resizable: this.#resizes,
        imageType: `image/${this.#options.type}`,
        remainingMs: Math.max(0, this.expiresAt - Date.now()),
        showTimer: this.#options.showTimer,
        card: this.#card,
        hidden: this.#hidden,
        page: this.#label,
      });
      this.#notify?.('liveViewerConnected', { liveURLId: this.id });
      this.#syncScreencast();
      this.#deliver(viewer);
    });
  }

  /** Ends the view once: viewers are told and disconnected, the screencast stops, the creator is notified. */
  end(reason: LiveEndReason, feedback: ViewerFeedback | null = null): void {
    if (this.#outcome) return;
    this.#outcome = { reason, feedback };
    clearTimeout(this.#expiry);
    clearInterval(this.#heartbeat);
    clearInterval(this.#probeTimer);
    if (this.#idleNotice) clearTimeout(this.#idleNotice);
    if (this.#resizeTimer) clearTimeout(this.#resizeTimer);
    this.#idleNotice = null;
    this.#resizeTimer = null;

    for (const viewer of this.#viewers) {
      this.#send(viewer, { type: 'end', reason });
      closeSocket(viewer.socket, CLOSE_NORMAL, reason);
    }
    this.#frame = null;
    this.#watch?.close();
    // Steps already under way finish first; none of them moves the view once it has an outcome.
    // Closing our session is what stops the screencast inside the browser.
    this.#track(this.#enqueue(() => this.#retire(this.#shown)));
    this.#onEnd(this);
    this.#notify?.('liveComplete', {
      liveURLId: this.id,
      // The event knows fewer reasons than the status endpoint: a page that went away counts as closed.
      reason: reason === 'target_destroyed' ? 'closed' : reason,
      targetId: this.#shown.targetId,
      ...(feedback ? { feedback } : {}),
    });
    this.#notify = null;
  }

  /** Whether viewers of this view decide the size of the page. Spectators of a read-only view do not. */
  get #resizes(): boolean {
    return this.#options.resizable && this.interactable;
  }

  #show(targetId: string, client: CdpClient): Shown {
    return { targetId, client, casting: false, castSince: 0, castFrames: 0, sized: null };
  }

  #enqueue(step: () => Promise<void>): Promise<void> {
    this.#work = this.#work.then(step).catch((error: unknown) => {
      if (!this.#outcome) this.#logger.debug('A live view step failed', { liveURLId: this.id, error });
    });
    return this.#work;
  }

  #listen(shown: Shown): void {
    shown.client.on('Page.screencastFrame', (params) => this.#onFrame(shown, params));
    shown.client.onClose(() => {
      if (shown !== this.#shown || this.#outcome) return;
      if (!this.#watch) {
        this.end('target_destroyed');
        return;
      }
      void this.#enqueue(() => this.#fallBack(shown));
    });
  }

  #detach(viewer: Viewer): void {
    if (!this.#viewers.delete(viewer) || this.#outcome) return;
    // A viewer that vanishes mid-gesture must not leave the page with a held button or finger.
    this.#releaseInput(viewer, this.#shown);
    this.#syncScreencast();
    this.#scheduleResize();
    if (this.#viewers.size > 0) return;
    this.#idleNotice = setTimeout(() => {
      this.#idleNotice = null;
      if (this.#outcome || this.#viewers.size > 0) return;
      this.#notify?.('liveComplete', {
        liveURLId: this.id,
        reason: 'viewerDisconnected',
        targetId: this.#shown.targetId,
      });
    }, IDLE_NOTICE_MS);
    this.#idleNotice.unref();
  }

  #releaseInput(viewer: Viewer, shown: Shown): void {
    if (viewer.pressed) {
      this.#dispatch(
        {
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseReleased', ...viewer.pressed, buttons: 0, clickCount: 1 },
          droppable: false,
        },
        shown,
      );
    }
    if (viewer.touching) {
      this.#dispatch(
        { method: 'Input.dispatchTouchEvent', params: { type: 'touchCancel', touchPoints: [] }, droppable: false },
        shown,
      );
    }
    viewer.pressed = null;
    viewer.touching = false;
  }

  // ---- Moving between pages (follow mode) -----------------------------------------------------

  /** Moves the view to another page. Returns false when that page could not be reached. */
  async #adopt(targetId: string, justOpened = false): Promise<boolean> {
    if (this.#outcome) return true;
    const previous = this.#shown;
    if (previous.targetId === targetId && !previous.client.closed) return true;
    let client: CdpClient;
    try {
      client = await connectToPage(this.browser, targetId);
    } catch {
      if (!justOpened) return false;
      // A page can be announced a moment before it accepts sessions.
      await sleep(NEW_PAGE_RETRY_MS);
      return this.#adopt(targetId);
    }
    if (this.#outcome) {
      client.close();
      return true;
    }

    const shown = this.#show(targetId, client);
    this.#shown = shown;
    this.#history = [...this.#history.filter((id) => id !== targetId), targetId];
    // Input waits for the first frame of the new page: until then nothing says how large it is.
    this.#frame = null;
    this.#geometry = null;
    this.#hidden = false;
    this.#label = null;
    this.#moved = true;
    this.#listen(shown);

    try {
      // One screencast at a time: the old one stops before the new one starts.
      if (previous.casting && !previous.client.closed) {
        previous.casting = false;
        await previous.client.send('Page.stopScreencast').catch(() => undefined);
      }
      await this.#cast();
      await this.#resize();
    } finally {
      await this.#retire(previous);
    }
    for (const delay of PROBE_AFTER_SWITCH_MS) setTimeout(() => void this.#probe(), delay).unref();
    return true;
  }

  /** The shown page has gone: return to the page shown before it, or to any page that is left. */
  async #fallBack(gone: Shown): Promise<void> {
    if (this.#outcome || this.#shown !== gone) return;
    const watch = this.#watch;
    if (watch && !watch.closed) {
      const seen = [...this.#history].reverse();
      // Pages this view has never shown come last, the one the browser itself turned to first.
      const unseen = [...(await this.#recentPages()), ...watch.newestFirst()];
      for (const targetId of new Set([...seen, ...unseen])) {
        if (targetId === gone.targetId || !watch.isOpen(targetId)) continue;
        if (await this.#adopt(targetId)) return;
      }
    }
    this.end('target_destroyed');
  }

  /** Leaves a page as it was found: no held input, its own size, and no session of ours. */
  async #retire(shown: Shown): Promise<void> {
    if (!shown.client.closed) {
      for (const viewer of this.#viewers) this.#releaseInput(viewer, shown);
    }
    shown.client.close();
    await this.#sizes.release(shown.targetId, this);
  }

  // ---- Screencast -----------------------------------------------------------------------------

  /** Runs the screencast only while somebody is watching. */
  #syncScreencast(): void {
    void this.#enqueue(() => this.#cast());
  }

  async #cast(): Promise<void> {
    const shown = this.#shown;
    const wanted = this.#outcome === null && this.#viewers.size > 0;
    if (wanted === shown.casting || shown.client.closed) return;
    shown.casting = wanted;
    if (!wanted) {
      this.#frame = null;
      await shown.client.send('Page.stopScreencast');
      return;
    }
    try {
      // The browser does not paint a background tab, so it would never produce a frame.
      await shown.client.send('Page.bringToFront');
      this.#hidden = false;
      await this.#startScreencast(shown);
    } catch (error) {
      // Not running after all; the next viewer to arrive tries again.
      shown.casting = false;
      throw error;
    }
  }

  async #startScreencast(shown: Shown): Promise<void> {
    shown.castSince = Date.now();
    shown.castFrames = 0;
    await shown.client.send('Page.startScreencast', {
      format: this.#options.type,
      ...(this.#options.type === 'jpeg' ? { quality: this.#options.quality } : {}),
      maxWidth: MAX_FRAME_SIDE,
      maxHeight: MAX_FRAME_SIDE,
      everyNthFrame: 1,
    });
  }

  /**
   * A screencast is set up for the size the page has when it starts. After the page changes size
   * it keeps scaling frames to the old one, and it can stop sending frames altogether, leaving
   * viewers with a picture and a geometry that are no longer true. Starting it again fixes both.
   */
  async #recast(shown: Shown): Promise<void> {
    if (this.#outcome || shown !== this.#shown || !shown.casting || shown.client.closed) return;
    await shown.client.send('Page.stopScreencast');
    await this.#startScreencast(shown);
  }

  /** Compares the size a page reports with the picture being sent, and acts when they differ. */
  #checkPicture(shown: Shown, width: number, height: number, ratio: number): void {
    if (!shown.casting) return;
    const key = `${width}x${height}@${ratio}`;
    const geometry = this.#geometry;
    const matches =
      geometry !== null && Math.abs(geometry.width - width) <= 1 && Math.abs(geometry.height - height) <= 1;
    if (shown.sized?.key !== key) {
      const first = shown.sized === null;
      shown.sized = { key, restarts: 0 };
      // What a page reports the first time is what the screencast started with.
      if (first) return;
      shown.sized.restarts = 1;
      void this.#enqueue(() => this.#recast(shown));
      return;
    }
    // A page that is zoomed never agrees with its picture; it is not restarted for ever.
    if (matches || shown.sized.restarts >= MAX_RESTARTS_PER_SIZE) return;
    if (Date.now() - shown.castSince < FIRST_FRAME_MS) return;
    shown.sized.restarts += 1;
    // A screencast that had its time and shows another size has it from the page: the page is in
    // two minds about its size, which happens when the client sets one at the moment this view does.
    const undecided = shown.castFrames > 0 && this.#wantedSize() !== null;
    void this.#enqueue(async () => {
      if (undecided) await this.#sizes.reassert(shown.targetId, this);
      await this.#recast(shown);
    });
  }

  #onFrame(shown: Shown, params: Record<string, unknown>): void {
    // Without the acknowledgement the browser stops sending frames.
    if (typeof params.sessionId === 'number') {
      void shown.client.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
    }
    if (this.#outcome || shown !== this.#shown || !shown.casting || typeof params.data !== 'string') return;
    const metadata = (params.metadata ?? {}) as Record<string, unknown>;
    const width = positive(metadata.deviceWidth);
    const height = positive(metadata.deviceHeight);
    if (width === null || height === null) return;

    shown.castFrames += 1;
    this.#geometry = { width, height };
    this.#sequence += 1;
    this.#frame = { sequence: this.#sequence, data: Buffer.from(params.data, 'base64'), geometry: this.#geometry };
    for (const viewer of this.#viewers) this.#deliver(viewer);
  }

  /**
   * Sends the newest frame to a viewer unless one is still in flight. A slow viewer therefore skips
   * frames instead of building up a queue, and always ends on the latest picture.
   */
  #deliver(viewer: Viewer): void {
    const frame = this.#frame;
    if (!frame || viewer.sending || viewer.sentSequence >= frame.sequence) return;
    if (viewer.socket.readyState !== WebSocket.OPEN) return;
    if (viewer.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      closeSocket(viewer.socket, CLOSE_POLICY, 'The viewer is not reading fast enough.');
      return;
    }
    const { geometry } = frame;
    if (viewer.sentGeometry?.width !== geometry.width || viewer.sentGeometry.height !== geometry.height) {
      viewer.sentGeometry = geometry;
      this.#send(viewer, { type: 'geometry', width: geometry.width, height: geometry.height });
    }
    viewer.sending = true;
    viewer.socket.send(frame.data, { binary: true }, (error) => {
      viewer.sending = false;
      if (error) return;
      viewer.sentSequence = frame.sequence;
      this.#deliver(viewer);
    });
  }

  // ---- Page size ------------------------------------------------------------------------------

  /** The size the page should have: that of the viewer who has been here longest and has said its own. */
  #wantedSize(): ViewportSize | null {
    if (!this.#resizes || this.#outcome) return null;
    for (const viewer of this.#viewers) {
      if (viewer.size) return viewer.size;
    }
    return null;
  }

  /** Applies the wanted size soon, but not more often than the interval allows. The latest wish wins. */
  #scheduleResize(): void {
    if (!this.#resizes || this.#resizeTimer || this.#outcome) return;
    const wait = Math.max(0, this.#resizedAt + RESIZE_INTERVAL_MS - Date.now());
    this.#resizeTimer = setTimeout(() => {
      this.#resizeTimer = null;
      void this.#enqueue(() => this.#resize());
    }, wait);
    this.#resizeTimer.unref();
  }

  async #resize(): Promise<void> {
    const { targetId } = this.#shown;
    const wanted = this.#wantedSize();
    if (!wanted) {
      await this.#sizes.release(targetId, this);
      return;
    }
    this.#resizedAt = Date.now();
    await this.#sizes.request(targetId, this, wanted);
    for (const delay of PROBE_AFTER_RESIZE_MS) setTimeout(() => void this.#probe(), delay).unref();
  }

  // ---- Viewer input ---------------------------------------------------------------------------

  #onMessage(viewer: Viewer, raw: RawData, isBinary: boolean): void {
    viewer.alive = true;
    const now = Date.now();
    if (now - viewer.windowStart >= 1000) {
      viewer.windowStart = now;
      viewer.windowCount = 0;
      viewer.windowBytes = 0;
    }
    const size = byteLength(raw);
    viewer.windowCount += 1;
    viewer.windowBytes += size;
    if (viewer.windowCount > FLOOD_PER_SECOND || viewer.windowBytes > FLOOD_BYTES_PER_SECOND) {
      closeSocket(viewer.socket, CLOSE_POLICY, 'Too much input.');
      return;
    }
    if (!this.interactable || this.#outcome || viewer.windowCount > MESSAGES_PER_SECOND) return;

    const message = parseViewerMessage(toBuffer(raw), isBinary);
    if (!message) return;
    if (message.type === 'verdict') {
      this.end(message.result === 'done' ? 'userDone' : 'userFailed', message.feedback);
      return;
    }
    if (message.type === 'size') {
      if (!this.#resizes) return;
      viewer.size = message.size;
      this.#scheduleResize();
      return;
    }
    const geometry = this.#geometry;
    if (!geometry) return;

    const pressing =
      (message.type === 'mouse' && message.action === 'down') ||
      (message.type === 'touch' && message.action === 'start') ||
      (message.type === 'key' && message.action === 'down');
    if (pressing && this.#hidden) {
      // Somebody is trying to use a page that another tab has covered; show it again.
      this.#hidden = false;
      this.#broadcast({ type: 'visibility', hidden: false });
      void this.#shown.client.send('Page.bringToFront').catch(() => undefined);
    }

    for (const command of toInputCommands(message, geometry)) {
      if (!this.#dispatch(command, this.#shown)) continue;
      if (message.type === 'mouse' && message.action !== 'move') {
        const { x, y, button } = command.params as { x: number; y: number; button: string };
        viewer.pressed = message.action === 'down' ? { x, y, button } : null;
      } else if (message.type === 'touch') {
        viewer.touching = message.action !== 'cancel' && message.points.length > 0;
      }
    }
  }

  #dispatch(command: InputCommand, shown: Shown): boolean {
    const limit = command.droppable ? MAX_INPUT_IN_FLIGHT / 2 : MAX_INPUT_IN_FLIGHT;
    if (shown.client.closed || this.#inputInFlight >= limit) return false;
    this.#inputInFlight += 1;
    void shown.client
      .send(command.method, command.params, null, INPUT_TIMEOUT_MS)
      .catch(() => undefined)
      .finally(() => {
        this.#inputInFlight -= 1;
      });
    return true;
  }

  // ---- What the viewers are told about the page -------------------------------------------------

  /** Asks the page whether it is visible, what it is called and how large it is, and acts on what changed. */
  async #probe(): Promise<void> {
    const shown = this.#shown;
    if (this.#probing === shown || this.#outcome || shown.client.closed) return;
    this.#probing = shown;
    try {
      const reply = await shown.client.send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        {
          expression:
            'JSON.stringify([document.visibilityState, document.title, location.href, innerWidth, innerHeight, devicePixelRatio])',
          returnByValue: true,
        },
        null,
        PROBE_TIMEOUT_MS,
      );
      if (this.#outcome || shown !== this.#shown || typeof reply.result?.value !== 'string') return;
      const [visibility, title, url, ...size] = JSON.parse(reply.result.value) as unknown[];
      const [width, height, ratio] = size.map(positive);
      if (width && height && ratio) this.#checkPicture(shown, Math.round(width), Math.round(height), ratio);

      const hidden = visibility === 'hidden';
      if (hidden !== this.#hidden && shown.casting) {
        this.#hidden = hidden;
        this.#broadcast({ type: 'visibility', hidden });
      }
      const label = describePage(String(title ?? ''), String(url ?? ''));
      if (this.#moved || label.title !== this.#label?.title || label.address !== this.#label.address) {
        this.#label = label;
        this.#broadcast({ type: 'page', ...label, moved: this.#moved });
        this.#moved = false;
      }
    } catch {
      // A page that is busy or paused cannot answer; what was last known about it stands.
    } finally {
      if (this.#probing === shown) this.#probing = null;
    }
  }

  #ping(): void {
    for (const viewer of this.#viewers) {
      if (!viewer.alive) {
        viewer.socket.terminate();
        continue;
      }
      viewer.alive = false;
      if (viewer.socket.readyState === WebSocket.OPEN) viewer.socket.ping();
    }
  }

  #send(viewer: Viewer, message: Record<string, unknown>): void {
    if (viewer.socket.readyState === WebSocket.OPEN) viewer.socket.send(JSON.stringify(message), () => undefined);
  }

  #broadcast(message: Record<string, unknown>): void {
    for (const viewer of this.#viewers) this.#send(viewer, message);
  }
}
