import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import type { ManagedBrowser } from '../browsers/manager.ts';
import { CdpClient } from '../cdp/client.ts';
import { ExtensionError, type ExtensionConnection } from '../cdp/extensions.ts';
import type { AppServices } from '../core/services.ts';
import type { Logger } from '../logger.ts';
import { DEFAULT_MIME_TYPE, mimeFromName } from './mime.ts';
import { CONNECT_TIMEOUT_MS, connectToPage } from './pages.ts';
import { INVALID_PARAMS, NO_PARAMS, paramsValidator } from './protocol.ts';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_UPLOAD_FILES = 32;
/** Characters of base64 handed to the page per call; a multiple of four so each piece decodes alone. */
const UPLOAD_CHUNK_CHARS = 4 * 1024 * 1024;
const UPLOAD_WORLD = 'tabdock-upload';

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** Downloads followed at once per browser; more than this are cancelled as they start. */
const MAX_TRACKED_DOWNLOADS = 16;
const RESET_TIMEOUT_MS = 2000;

const BROWSER_DOWNLOADS = Symbol('live.downloads');
const CONNECTION_DOWNLOADS = Symbol('live.connection-downloads');

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const DOWNLOAD_GUID = /^[A-Za-z0-9-]{8,64}$/;
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 20, retryDelay: 150 } as const;

interface UploadFile {
  name?: string;
  content: string;
  mimeType?: string;
}

interface CallReply {
  result?: { type?: string; value?: unknown; objectId?: string };
  exceptionDetails?: unknown;
}

const validateUpload = paramsValidator<{ selector: string; files: UploadFile[] }>({
  type: 'object',
  additionalProperties: false,
  required: ['selector', 'files'],
  properties: {
    selector: { type: 'string', minLength: 1, maxLength: 4096 },
    files: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_UPLOAD_FILES,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          // A file name, not a path: no separators and no control characters.
          name: { type: 'string', minLength: 1, maxLength: 255, pattern: '^[^\\\\/\\u0000-\\u001f\\u007f]+$' },
          content: { type: 'string' },
          mimeType: { type: 'string', maxLength: 127, pattern: '^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$' },
        },
      },
    },
  },
});

const validateDownload = paramsValidator<{ enabled?: boolean }>({
  type: 'object',
  additionalProperties: false,
  properties: { enabled: { type: 'boolean' } },
});

const validateNone = paramsValidator<Record<string, never>>(NO_PARAMS);

/**
 * Size of the bytes a base64 string stands for, or null when the string is not base64 as the
 * page's own decoder accepts it: padding may be left out, but where present it must be complete.
 */
function decodedLength(content: string): number | null {
  if (!BASE64.test(content)) return null;
  const padding = content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0;
  const digits = content.length - padding;
  if (digits % 4 === 1 || (padding > 0 && content.length % 4 !== 0)) return null;
  return Math.floor((digits * 3) / 4);
}

// The functions below run inside the page, in a world of their own, so a page that has replaced
// built-ins such as File or atob cannot interfere. They receive data as arguments, never as source.
const FIND_INPUT = `function (selector, count) {
  let element;
  try { element = document.querySelector(selector); } catch { return 'SelectorNotFound'; }
  if (!element) return 'SelectorNotFound';
  if (!(element instanceof HTMLInputElement) || element.type !== 'file') return 'InvalidTarget';
  if (count > 1 && !element.multiple) return 'InvalidTarget';
  return element;
}`;
const NEW_HOLDER = 'function () { return { parts: [], files: [] }; }';
const ADD_CHUNK = `function (chunk) {
  const text = atob(chunk);
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
  this.parts.push(bytes);
}`;
const END_FILE = `function (name, type) {
  this.files.push(new File(this.parts, name, { type }));
  this.parts = [];
}`;
const ASSIGN_FILES = `function (input) {
  const transfer = new DataTransfer();
  for (const file of this.files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return input.files.length;
}`;

async function call(client: CdpClient, params: Record<string, unknown>): Promise<CallReply['result']> {
  const reply = await client.send<CallReply>('Runtime.callFunctionOn', params);
  if (reply.exceptionDetails) throw new ExtensionError('The page could not take the files.');
  return reply.result;
}

/** Builds the files inside the page and assigns them to the input, as a file chooser would. */
async function setInputFiles(client: CdpClient, selector: string, files: UploadFile[]): Promise<string | null> {
  const tree = await client.send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree');
  const frameId = tree.frameTree?.frame?.id;
  if (typeof frameId !== 'string') throw new ExtensionError('The page has no document to upload into.');
  const world = await client.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
    frameId,
    worldName: UPLOAD_WORLD,
  });
  const executionContextId = world.executionContextId;

  const input = await call(client, {
    executionContextId,
    functionDeclaration: FIND_INPUT,
    arguments: [{ value: selector }, { value: files.length }],
  });
  if (input?.type === 'string') return String(input.value);
  if (typeof input?.objectId !== 'string') return 'InvalidTarget';

  const holder = await call(client, { executionContextId, functionDeclaration: NEW_HOLDER });
  const objectId = holder?.objectId;
  if (typeof objectId !== 'string') throw new ExtensionError('The page could not take the files.');

  for (const file of files) {
    for (let offset = 0; offset < file.content.length; offset += UPLOAD_CHUNK_CHARS) {
      const chunk = file.content.slice(offset, offset + UPLOAD_CHUNK_CHARS);
      await call(client, { objectId, functionDeclaration: ADD_CHUNK, arguments: [{ value: chunk }] });
    }
    const name = file.name ?? 'file';
    const type = file.mimeType ?? mimeFromName(name) ?? DEFAULT_MIME_TYPE;
    await call(client, { objectId, functionDeclaration: END_FILE, arguments: [{ value: name }, { value: type }] });
  }
  const assigned = await call(client, {
    objectId,
    functionDeclaration: ASSIGN_FILES,
    arguments: [{ objectId: input.objectId }],
    returnByValue: true,
  });
  return assigned?.value === files.length ? null : 'InvalidTarget';
}

interface Subscriber {
  /** One per client session that turned downloads on. */
  key: string;
  targetId: string;
  /** Browser context of the page when it is not the default one. */
  contextId: string | null;
  emit(payload: Record<string, unknown>): void;
}

interface TrackedDownload {
  filename: string;
  frameId: string;
  refused: boolean;
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function sizeOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Collects the downloads of one browser while at least one client session has asked for them.
 * Files land in a folder of their own under the download directory, named by the browser's
 * download id, are handed to the subscribers and are deleted again.
 */
class DownloadHub {
  readonly #client: CdpClient;
  readonly #directory: string;
  readonly #logger: Logger;
  readonly #subscribers = new Map<string, Subscriber>();
  /** How many subscribers each browser context has; the default context is the empty string. */
  readonly #contexts = new Map<string, number>();
  readonly #tracked = new Map<string, TrackedDownload>();
  readonly #work = new Set<Promise<void>>();
  #disposal: Promise<void> | null = null;

  private constructor(client: CdpClient, directory: string, logger: Logger) {
    this.#client = client;
    this.#directory = directory;
    this.#logger = logger;
    client.on('Browser.downloadWillBegin', (params) => this.#onBegin(params));
    client.on('Browser.downloadProgress', (params) => this.#onProgress(params));
  }

  static async open(browser: ManagedBrowser, root: string, logger: Logger): Promise<DownloadHub> {
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, 'session-'));
    try {
      return new DownloadHub(await CdpClient.connect(browser.wsEndpoint, CONNECT_TIMEOUT_MS), directory, logger);
    } catch (error) {
      await rm(directory, REMOVE_OPTIONS);
      throw error;
    }
  }

  get idle(): boolean {
    return this.#subscribers.size === 0;
  }

  /** The id to address a page's browser context with, or null when it is the default context. */
  async contextOf(browserContextId: string | undefined): Promise<string | null> {
    if (!browserContextId) return null;
    const reply = await this.#client.send<{ browserContextIds?: string[] }>('Target.getBrowserContexts');
    return (reply.browserContextIds ?? []).includes(browserContextId) ? browserContextId : null;
  }

  async subscribe(subscriber: Subscriber): Promise<void> {
    const context = subscriber.contextId ?? '';
    const previous = this.#subscribers.get(subscriber.key);
    if (previous && (previous.contextId ?? '') === context) {
      // The same session asking again: nothing changes in the browser, so no download can slip past.
      this.#subscribers.set(subscriber.key, subscriber);
      return;
    }
    if (previous) await this.unsubscribe(previous.key);
    if (!this.#contexts.has(context)) {
      await this.#client.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: this.#directory,
        eventsEnabled: true,
        ...(subscriber.contextId ? { browserContextId: subscriber.contextId } : {}),
      });
    }
    this.#contexts.set(context, (this.#contexts.get(context) ?? 0) + 1);
    this.#subscribers.set(subscriber.key, subscriber);
  }

  async unsubscribe(key: string): Promise<void> {
    const subscriber = this.#subscribers.get(key);
    if (!subscriber) return;
    this.#subscribers.delete(key);
    const context = subscriber.contextId ?? '';
    const remaining = (this.#contexts.get(context) ?? 1) - 1;
    if (remaining > 0) {
      this.#contexts.set(context, remaining);
      return;
    }
    this.#contexts.delete(context);
    await this.#resetContext(context);
  }

  /** Hands downloads back to the browser's own behaviour and removes the folder. */
  dispose(): Promise<void> {
    this.#disposal ??= (async () => {
      this.#subscribers.clear();
      await Promise.all([...this.#contexts.keys()].map((context) => this.#resetContext(context)));
      this.#contexts.clear();
      // Closing the session also resets anything the commands above could not.
      this.#client.close();
      await Promise.allSettled([...this.#work]);
      try {
        await rm(this.#directory, REMOVE_OPTIONS);
      } catch (error) {
        this.#logger.warn('A download folder could not be removed', { directory: this.#directory, error });
      }
    })();
    return this.#disposal;
  }

  async #resetContext(context: string): Promise<void> {
    await this.#client
      .send(
        'Browser.setDownloadBehavior',
        { behavior: 'default', ...(context ? { browserContextId: context } : {}) },
        null,
        RESET_TIMEOUT_MS,
      )
      .catch(() => undefined);
  }

  #onBegin(params: Record<string, unknown>): void {
    const guid = textOf(params.guid);
    if (!DOWNLOAD_GUID.test(guid)) return;
    if (this.#tracked.size >= MAX_TRACKED_DOWNLOADS) {
      void this.#cancel(guid);
      return;
    }
    // The name comes from the site. It is reported, and never used as a path on this machine.
    const filename = textOf(params.suggestedFilename)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .slice(0, 255);
    this.#tracked.set(guid, { filename: filename || 'download', frameId: textOf(params.frameId), refused: false });
  }

  #onProgress(params: Record<string, unknown>): void {
    const guid = textOf(params.guid);
    const download = this.#tracked.get(guid);
    if (!download) return;
    if (params.state === 'inProgress') {
      const size = Math.max(sizeOf(params.receivedBytes), sizeOf(params.totalBytes));
      if (!download.refused && size > MAX_DOWNLOAD_BYTES) {
        download.refused = true;
        // Stop the transfer instead of filling the disk with a file that will not be delivered.
        void this.#cancel(guid);
        this.#report(download, this.#tooLarge(download, size));
      }
      return;
    }
    this.#tracked.delete(guid);
    const work = this.#finish(guid, download, params.state === 'completed' && !download.refused);
    this.#work.add(work);
    void work.finally(() => this.#work.delete(work));
  }

  async #finish(guid: string, download: TrackedDownload, deliver: boolean): Promise<void> {
    const file = join(this.#directory, guid);
    try {
      if (!deliver) return;
      const { size } = await stat(file);
      if (size > MAX_DOWNLOAD_BYTES) {
        this.#report(download, this.#tooLarge(download, size));
        return;
      }
      const data = await readFile(file);
      const mimeType = mimeFromName(download.filename) ?? (await fileTypeFromBuffer(data))?.mime ?? DEFAULT_MIME_TYPE;
      this.#report(download, { filename: download.filename, mimeType, size, data: data.toString('base64') });
    } catch (error) {
      this.#logger.warn('A finished download could not be read', { error });
    } finally {
      await rm(file, { force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
    }
  }

  #tooLarge(download: TrackedDownload, size: number): Record<string, unknown> {
    return {
      filename: download.filename,
      mimeType: mimeFromName(download.filename) ?? DEFAULT_MIME_TYPE,
      size,
      error: 'FileTooLarge',
      maxBytes: MAX_DOWNLOAD_BYTES,
    };
  }

  /** A download started by a page goes to that page's subscribers; otherwise to all of them. */
  #report(download: TrackedDownload, payload: Record<string, unknown>): void {
    const all = [...this.#subscribers.values()];
    const own = all.filter((subscriber) => subscriber.targetId === download.frameId);
    for (const subscriber of own.length > 0 ? own : all) subscriber.emit(payload);
  }

  async #cancel(guid: string): Promise<void> {
    for (const context of ['', ...this.#contexts.keys()].filter(
      (value, index, list) => list.indexOf(value) === index,
    )) {
      const cancelled = await this.#client
        .send('Browser.cancelDownload', { guid, ...(context ? { browserContextId: context } : {}) })
        .then(() => true)
        .catch(() => false);
      if (cancelled) return;
    }
  }
}

/** Download bookkeeping of one browser. Changes run one after another so they cannot interleave. */
interface BrowserDownloads {
  hub: DownloadHub | null;
  queue: Promise<unknown>;
}

/** The sessions of one client connection that have downloads turned on. */
interface ConnectionDownloads {
  keys: Map<string, ManagedBrowser>;
  closed: boolean;
}

export interface TransferFeature {
  /** Turns every download collector off and waits until their folders are gone. */
  shutdown(): Promise<void>;
}

export function registerTransfers(services: AppServices): TransferFeature {
  const logger = services.logger.child('transfers');
  const hubs = new Set<DownloadHub>();
  const pending = new Set<Promise<unknown>>();
  let stopped = false;

  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    const forget = (): void => void pending.delete(work);
    work.then(forget, forget);
    return work;
  };

  const closeHub = (hub: DownloadHub): Promise<void> => track(hub.dispose().finally(() => hubs.delete(hub)));

  const downloadsOf = (browser: ManagedBrowser): BrowserDownloads => {
    let downloads = browser.state.get(BROWSER_DOWNLOADS) as BrowserDownloads | undefined;
    if (!downloads) {
      const created: BrowserDownloads = { hub: null, queue: Promise.resolve() };
      downloads = created;
      browser.state.set(BROWSER_DOWNLOADS, created);
      browser.onClose(() => {
        const { hub } = created;
        created.hub = null;
        if (hub) void closeHub(hub);
      });
    }
    return downloads;
  };

  const exclusive = <T>(downloads: BrowserDownloads, task: () => Promise<T>): Promise<T> => {
    const next = downloads.queue.then(task, task);
    downloads.queue = next.catch(() => undefined);
    return track(next);
  };

  const disable = (browser: ManagedBrowser, key: string): Promise<void> => {
    const downloads = downloadsOf(browser);
    return exclusive(downloads, async () => {
      const { hub } = downloads;
      if (!hub) return;
      await hub.unsubscribe(key);
      if (!hub.idle) return;
      downloads.hub = null;
      await closeHub(hub);
    });
  };

  const enable = (browser: ManagedBrowser, subscriber: Omit<Subscriber, 'contextId'>, contextId?: string) => {
    const downloads = downloadsOf(browser);
    return exclusive(downloads, async () => {
      if (stopped || browser.isClosed) throw new Error('The browser is no longer running.');
      let hub = downloads.hub;
      if (!hub) {
        hub = await DownloadHub.open(browser, services.config.downloadDir, logger);
        hubs.add(hub);
        downloads.hub = hub;
      }
      try {
        await hub.subscribe({ ...subscriber, contextId: await hub.contextOf(contextId) });
      } finally {
        // Covers a failed subscription, and a browser or server that stopped while it was being set up.
        if (hub.idle || browser.isClosed || stopped) {
          if (downloads.hub === hub) downloads.hub = null;
          await closeHub(hub);
        }
      }
    });
  };

  const sessionsOf = (connection: ExtensionConnection): ConnectionDownloads => {
    let sessions = connection.state.get(CONNECTION_DOWNLOADS) as ConnectionDownloads | undefined;
    if (!sessions) {
      const created: ConnectionDownloads = { keys: new Map(), closed: false };
      sessions = created;
      connection.state.set(CONNECTION_DOWNLOADS, created);
      connection.onClose(() => {
        created.closed = true;
        for (const [key, browser] of created.keys) void disable(browser, key).catch(() => undefined);
        created.keys.clear();
      });
    }
    return sessions;
  };

  services.extensions.register('uploadFile', async (context) => {
    const { selector, files } = validateUpload(context.params);
    let total = 0;
    for (const [index, file] of files.entries()) {
      const size = decodedLength(file.content);
      if (size === null) throw new ExtensionError(`files[${index}].content must be base64.`, INVALID_PARAMS);
      total += size;
    }
    if (total > MAX_UPLOAD_BYTES) return { ok: false, error: 'FileTooLarge' };

    const client = await connectToPage(context.browser, await context.targetId()).catch(() => {
      throw new ExtensionError('The page is no longer open.');
    });
    try {
      const error = await setInputFiles(client, selector, files);
      return error === null ? { ok: true } : { ok: false, error };
    } finally {
      client.close();
    }
  });

  services.extensions.register('setDownloadEnabled', async (context) => {
    const enabled = validateDownload(context.params).enabled ?? false;
    const { browser, connection } = context;
    const { targetInfo } = await context.send<{
      targetInfo?: { targetId?: string; type?: string; browserContextId?: string };
    }>('Target.getTargetInfo');
    if (targetInfo?.type !== 'page' || typeof targetInfo.targetId !== 'string') {
      throw new ExtensionError('This command must be sent on a page session.');
    }
    const sessions = sessionsOf(connection);
    const key = `${connection.id}/${context.sessionId ?? ''}`;
    try {
      if (enabled) {
        const emit = (payload: Record<string, unknown>): void => context.emit('fileDownloaded', payload);
        await enable(browser, { key, targetId: targetInfo.targetId, emit }, targetInfo.browserContextId);
        sessions.keys.set(key, browser);
        // The connection may have closed while the collector was starting, after its listener ran.
        if (sessions.closed) {
          sessions.keys.delete(key);
          await disable(browser, key);
          return { ok: false, enabled: false };
        }
      } else {
        sessions.keys.delete(key);
        await disable(browser, key);
      }
      return { ok: true, enabled };
    } catch (error) {
      logger.warn('Download collection could not be changed', { error });
      return { ok: false, enabled: false };
    }
  });

  services.extensions.register('pageId', async (context) => {
    validateNone(context.params);
    return { pageId: await context.targetId() };
  });

  return {
    shutdown: async () => {
      stopped = true;
      await Promise.allSettled([...hubs].map((hub) => closeHub(hub)));
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}
