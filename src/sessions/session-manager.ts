import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserLease, BrowserManager, LaunchContext, ManagedBrowser } from '../browsers/manager.ts';
import type { Config } from '../config.ts';
import { tokenMatches } from '../core/auth.ts';
import type { AppServices } from '../core/services.ts';
import { compileValidator } from '../core/validate.ts';
import { NotFound, ServerError, TooManyRequests } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { ensurePrivateDir, readJsonFile, removeTree, resolveInside, writeJsonAtomic } from './files.ts';
import { buildLaunchOptions, type SessionLaunchSettings, type SessionSettings } from './session-settings.ts';

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Every session owns a browser data directory on disk, so the count is capped. */
export const MAX_SESSIONS = 100;

const RECORD_FILE = 'session.json';
const USER_DATA_FOLDER = 'user-data';
/** Where the browser keeps the list of tabs that were open when it last quit, inside its data directory. */
const OPEN_TABS_FOLDER = join('Default', 'Sessions');
const RECORD_VERSION = 1;
/** `setTimeout` cannot wait longer than this; longer lifetimes are covered by re-arming. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const ACTIVITY_WAIT_MS = 15_000;
const BROWSER_EXIT_WAIT_MS = 30_000;
const REMOVAL_RETRY_MS = 30_000;

const GONE = 'No session has that id; it may have expired or been stopped.';
const BUSY = 'This session is already in use by another client; a session accepts one client at a time.';

/** What is written to disk for a session. The secret itself is never stored, only its digest. */
interface SessionRecord {
  version: number;
  id: string;
  secretHash: string;
  createdAt: number;
  expiresAt: number;
  ttl: number;
  processKeepAlive: number;
  label: string | null;
  profile: string | null;
  /** True once the profile was loaded into the session's data, so later starts keep newer state. */
  profileLoaded: boolean;
  launch: SessionLaunchSettings;
}

const parseRecord = compileValidator<SessionRecord>({
  type: 'object',
  additionalProperties: false,
  required: [
    'version',
    'id',
    'secretHash',
    'createdAt',
    'expiresAt',
    'ttl',
    'processKeepAlive',
    'label',
    'profile',
    'profileLoaded',
    'launch',
  ],
  properties: {
    version: { const: RECORD_VERSION },
    id: { type: 'string', pattern: SESSION_ID.source },
    secretHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    createdAt: { type: 'number' },
    expiresAt: { type: 'number' },
    ttl: { type: 'number' },
    processKeepAlive: { type: 'number', minimum: 0 },
    label: { type: ['string', 'null'] },
    profile: { type: ['string', 'null'] },
    profileLoaded: { type: 'boolean' },
    launch: {
      type: 'object',
      additionalProperties: false,
      required: ['browser', 'stealth', 'headless', 'blockAds', 'args', 'defaultViewport', 'proxy'],
      properties: {
        browser: { enum: ['chromium', 'chrome'] },
        stealth: { type: 'boolean' },
        headless: { type: ['boolean', 'null'] },
        blockAds: { type: 'boolean' },
        args: { type: 'array', items: { type: 'string' } },
        defaultViewport: { type: ['object', 'null'] },
        proxy: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['server', 'username', 'password'],
          properties: {
            server: { type: 'string' },
            username: { type: ['string', 'null'] },
            password: { type: ['string', 'null'] },
          },
        },
      },
    },
  },
});

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Waits for `work` to settle, but never longer than `limitMs`. */
async function settleWithin(work: Promise<unknown>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
    timer.unref();
  });
  try {
    await Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      limit,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A live session: its stored record plus what this process currently holds for it. */
export class Session {
  readonly directory: string;
  readonly userDataDir: string;
  readonly record: SessionRecord;
  browser: ManagedBrowser | null = null;
  /** True while a client holds the session. */
  busy = false;
  /** Work on the session's browser that has not fully unwound yet, including browser shutdown. */
  readonly activities = new Set<Promise<void>>();
  ending: Promise<void> | null = null;
  timer: NodeJS.Timeout | null = null;

  constructor(record: SessionRecord, directory: string) {
    this.record = record;
    this.directory = directory;
    this.userDataDir = join(directory, USER_DATA_FOLDER);
  }

  get id(): string {
    return this.record.id;
  }

  get ttl(): number {
    return this.record.ttl;
  }
}

/**
 * Owns long-lived sessions: their records on disk, their expiry, the single-client rule and the
 * browser each one runs. Records outlive the server process; browsers do not.
 */
export class SessionManager {
  readonly #root: string;
  readonly #config: Config;
  readonly #browsers: BrowserManager;
  readonly #logger: Logger;
  readonly #sessions = new Map<string, Session>();
  readonly #endings = new Set<Promise<void>>();
  readonly #leftovers = new Set<string>();
  #loading: Promise<void> | null = null;
  #retryTimer: NodeJS.Timeout | null = null;
  #creating = 0;
  #stopping = false;

  constructor(services: AppServices) {
    this.#config = services.config;
    this.#browsers = services.browsers;
    this.#logger = services.logger.child('sessions');
    this.#root = join(services.config.dataDir, 'sessions');
  }

  /** Begins reading stored sessions. Expired ones are cleaned up even if no request ever arrives. */
  start(): void {
    this.#loading = this.#load();
    this.#loading.catch((error: unknown) => this.#logger.error('Stored sessions could not be read', { error }));
  }

  /** Resolves once stored sessions are known. Every request handler waits for this first. */
  async ready(): Promise<void> {
    try {
      await this.#loading;
    } catch {
      throw new ServerError('Session storage is not available.');
    }
  }

  async create(settings: SessionSettings): Promise<{ session: Session; secret: string }> {
    await this.ready();
    if (this.#stopping) throw new ServerError('The server is shutting down.');
    if (this.#sessions.size + this.#creating >= MAX_SESSIONS) {
      throw new TooManyRequests(
        `The server already holds ${MAX_SESSIONS} sessions, which is its limit. Stop one or wait for one to expire.`,
      );
    }
    this.#creating += 1;
    try {
      const id = randomUUID();
      const secret = randomBytes(32).toString('base64url');
      const createdAt = Date.now();
      const record: SessionRecord = {
        version: RECORD_VERSION,
        id,
        secretHash: hashSecret(secret),
        createdAt,
        expiresAt: createdAt + settings.ttl,
        ttl: settings.ttl,
        processKeepAlive: settings.processKeepAlive,
        label: settings.label,
        profile: settings.profile,
        profileLoaded: false,
        launch: settings.launch,
      };
      const session = new Session(record, resolveInside(this.#root, id));
      // Fails here, before anything is stored, when the settings cannot produce a launchable browser.
      this.#launchOptions(session);
      await ensurePrivateDir(session.directory);
      try {
        await writeJsonAtomic(join(session.directory, RECORD_FILE), record);
      } catch (error) {
        await this.#discard(session.directory);
        throw error;
      }
      this.#adopt(session);
      this.#logger.debug('Session created', { id, ttl: settings.ttl });
      return { session, secret };
    } finally {
      this.#creating -= 1;
    }
  }

  /** Looks a session up by id. A session past its lifetime is treated as gone and cleaned up. */
  get(id: string): Session | null {
    const session = this.#sessions.get(id);
    if (!session) return null;
    if (session.record.expiresAt <= Date.now()) {
      void this.#end(session, 'expired');
      return null;
    }
    return session;
  }

  secretMatches(session: Session, provided: string | null): boolean {
    return tokenMatches(session.record.secretHash, provided === null ? null : hashSecret(provided));
  }

  /**
   * Runs `work` with the session's browser, starting it when needed. Only one caller at a time may
   * hold a session; a second one is refused rather than queued.
   */
  async withBrowser<T>(
    session: Session,
    context: LaunchContext,
    work: (browser: ManagedBrowser) => Promise<T>,
  ): Promise<T> {
    // The caller was admitted before it waited for a slot; the session can have ended or run out since.
    if (this.#stopping || this.get(session.id) !== session) throw new NotFound(GONE);
    if (session.busy) throw new TooManyRequests(BUSY);
    session.busy = true;
    const run = this.#run(session, context, work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    session.activities.add(settled);
    void settled.then(() => session.activities.delete(settled));
    return run;
  }

  /**
   * Ends a session now: its client is cut off, its browser closed and its data deleted. Resolves
   * with false when the directory could not be removed yet; removal is then retried in the background.
   */
  async stop(session: Session): Promise<boolean> {
    await this.#end(session, 'stopped');
    return !this.#leftovers.has(session.directory);
  }

  /** Stops timers and closes session browsers. Records stay on disk for the next start. */
  async shutdown(): Promise<void> {
    this.#stopping = true;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    await this.#loading?.catch(() => undefined);
    const sessions = [...this.#sessions.values()];
    for (const session of sessions) {
      if (session.timer) clearTimeout(session.timer);
      session.timer = null;
    }
    await Promise.all(sessions.map((session) => this.#closeBrowser(session)));
    await Promise.all([...this.#endings]);
  }

  async #load(): Promise<void> {
    await ensurePrivateDir(this.#root);
    const now = Date.now();
    for (const entry of await readdir(this.#root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue;
      const directory = resolveInside(this.#root, entry.name);
      const file = await readJsonFile(join(directory, RECORD_FILE));
      if (file.status === 'unreadable') {
        // Possibly a passing fault; deleting a session's data over it would be irreversible.
        this.#logger.warn('A stored session could not be read and was left untouched', { id: entry.name });
        continue;
      }
      let record: SessionRecord | null = null;
      if (file.status === 'ok') {
        try {
          record = parseRecord(file.value);
        } catch {
          record = null;
        }
      }
      if (!record || record.id !== entry.name || record.expiresAt <= now) {
        // Nobody can authenticate against a directory without a valid, current record.
        await this.#discard(directory);
        continue;
      }
      this.#adopt(new Session(record, directory));
    }
    this.#logger.debug('Stored sessions loaded', { count: this.#sessions.size });
  }

  #adopt(session: Session): void {
    this.#sessions.set(session.id, session);
    this.#arm(session);
  }

  #arm(session: Session): void {
    const remaining = Math.max(session.record.expiresAt - Date.now(), 0);
    session.timer = setTimeout(
      () => {
        if (session.record.expiresAt <= Date.now()) void this.#end(session, 'expired');
        else this.#arm(session);
      },
      Math.min(remaining, MAX_TIMER_MS),
    );
    session.timer.unref();
  }

  #launchOptions(session: Session) {
    const { record } = session;
    return buildLaunchOptions(record.launch, {
      dataDir: this.#config.dataDir,
      userDataDir: session.userDataDir,
      profile: record.profileLoaded ? null : record.profile,
    });
  }

  async #run<T>(session: Session, context: LaunchContext, work: (browser: ManagedBrowser) => Promise<T>): Promise<T> {
    let lease: BrowserLease;
    try {
      lease = await this.#lease(session, context);
    } catch (error) {
      session.busy = false;
      throw error;
    }
    try {
      return await work(lease.browser);
    } finally {
      // The client is gone from here on. The next one may arrive while this process is still
      // winding down; it waits for that in #lease instead of being turned away.
      session.busy = false;
      try {
        this.#keepWarm(session, lease.browser);
      } finally {
        await lease.release();
      }
    }
  }

  async #lease(session: Session, context: LaunchContext): Promise<BrowserLease> {
    const running = session.browser;
    if (running) {
      if (!running.isClosed) {
        try {
          return this.#browsers.lease(running);
        } catch {
          // The process is on its way out; a new one is started below.
        }
      }
      // The data directory stays locked until the old process is completely gone.
      await settleWithin(running.closed, BROWSER_EXIT_WAIT_MS);
    }
    if (session.ending) throw new NotFound(GONE);

    // A browser that quits on request reopens its tabs when it next starts: pages would reload
    // before any client asked for them and pile up from one process to the next. A new process is
    // meant to start blank and to bring back only what is stored: cookies, localStorage, cache.
    await rm(join(session.userDataDir, OPEN_TABS_FOLDER), { recursive: true, force: true }).catch(() => undefined);

    const loadsProfile = session.record.profile !== null && !session.record.profileLoaded;
    const lease = await this.#browsers.acquire(this.#launchOptions(session), context);
    const browser = lease.browser;
    session.browser = browser;
    browser.onClose(() => {
      if (session.browser === browser) session.browser = null;
    });
    if (session.ending || this.#stopping) {
      await this.#browsers.close(browser);
      await lease.release();
      throw new NotFound(GONE);
    }
    if (loadsProfile) {
      session.record.profileLoaded = true;
      await this.#persist(session);
    }
    return lease;
  }

  /** Arms the idle period before the last lease goes, so the process outlives its client. */
  #keepWarm(session: Session, browser: ManagedBrowser): void {
    if (session.ending || this.#stopping || browser.isClosed) return;
    const keepFor = Math.min(session.record.processKeepAlive, session.record.expiresAt - Date.now());
    if (keepFor <= 0) return;
    if (!this.#browsers.keepAlive(browser, keepFor)) {
      this.#logger.debug('Too many idle browsers; the session process is not kept running', { id: session.id });
    }
  }

  async #persist(session: Session): Promise<void> {
    if (session.ending) return;
    try {
      await writeJsonAtomic(join(session.directory, RECORD_FILE), session.record);
    } catch (error) {
      this.#logger.warn('A session record could not be saved', { id: session.id, error });
    }
  }

  async #closeBrowser(session: Session): Promise<void> {
    const browser = session.browser;
    if (browser && !browser.isClosed) await this.#browsers.close(browser);
  }

  #end(session: Session, reason: 'stopped' | 'expired'): Promise<void> {
    session.ending ??= this.#track(this.#teardown(session, reason));
    return session.ending;
  }

  /** Remembers background cleanup so that shutdown can wait for it. */
  #track(work: Promise<void>): Promise<void> {
    this.#endings.add(work);
    void work.finally(() => this.#endings.delete(work));
    return work;
  }

  async #teardown(session: Session, reason: string): Promise<void> {
    this.#sessions.delete(session.id);
    if (session.timer) clearTimeout(session.timer);
    session.timer = null;
    this.#logger.debug('Session ended', { id: session.id, reason });
    const recordFile = join(session.directory, RECORD_FILE);
    try {
      // The record goes first: a crash from here on must not bring the session back at the next start.
      await rm(recordFile, { force: true }).catch(() => undefined);
      await this.#closeBrowser(session);
      await settleWithin(Promise.all([...session.activities]), ACTIVITY_WAIT_MS);
      // A launch that was under way when the session ended may have produced a browser since.
      await this.#closeBrowser(session);
      await rm(recordFile, { force: true }).catch(() => undefined);
    } catch (error) {
      this.#logger.warn('A session did not shut down cleanly', { id: session.id, error });
    }
    await this.#discard(session.directory);
  }

  async #discard(directory: string): Promise<void> {
    if (await removeTree(directory)) {
      this.#leftovers.delete(directory);
      return;
    }
    this.#logger.warn('A session directory could not be removed yet; it will be retried', { directory });
    this.#leftovers.add(directory);
    this.#scheduleRetry();
  }

  #scheduleRetry(): void {
    if (this.#retryTimer || this.#stopping) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      for (const directory of [...this.#leftovers]) void this.#track(this.#discard(directory));
    }, REMOVAL_RETRY_MS);
    this.#retryTimer.unref();
  }
}
