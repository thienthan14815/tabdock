import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CdpClient } from '../cdp/client.ts';
import { keepTimezone } from '../cdp/target-setup.ts';
import type { Config } from '../config.ts';
import { Conflict, NotFound, NotImplemented, ServerError, TooManyRequests } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { startProxyForwarder, type ProxyForwarder } from '../net/upstream-proxy.ts';
import { buildAdBlockRules } from './ad-hosts.ts';
import { startChromium, type BrowserProcess } from './chromium-process.ts';
import { defaultLaunchOptions, toUpstreamProxy, type BrowserProtocol, type LaunchOptions } from './launch-options.ts';
import { seedProfileDefaults } from './profile-defaults.ts';
import { startPlaywrightServer } from './playwright-server.ts';
import type { BrowserKind, BrowserRegistry } from './registry.ts';

export interface LaunchContext {
  /** Route that asked for the browser, e.g. `/chromium`. */
  routePath: string;
  /** The request URL with secrets removed, for listings. */
  initialConnectUrl: string;
}

export interface PageTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  description: string;
  webSocketDebuggerUrl: string;
  devtoolsFrontendUrl: string;
}

export interface ManagedBrowser {
  readonly id: string;
  readonly kind: BrowserKind;
  readonly protocol: BrowserProtocol;
  /** Loopback endpoint of the browser. Never hand this to a client. */
  readonly wsEndpoint: string;
  /** Loopback debugging port; 0 for Playwright servers. */
  readonly port: number;
  readonly pid: number | null;
  readonly options: LaunchOptions;
  readonly routePath: string;
  readonly initialConnectUrl: string;
  readonly startedAt: number;
  readonly userDataDir: string | null;
  readonly isTempDataDir: boolean;
  /** Number of leases currently held on this browser. */
  readonly connections: number;
  /** Epoch milliseconds until which the browser survives with no leases, or null. */
  readonly keepAliveUntil: number | null;
  readonly isClosed: boolean;
  /** Resolves after the process is gone and its temporary files are removed. */
  readonly closed: Promise<void>;
  /** Scratch space for feature modules, keyed by module-owned symbols. */
  readonly state: Map<symbol, unknown>;
  /** Value a client must present to reconnect, when one was set. */
  reconnectAuth: string | null;
  onClose(listener: () => void): void;
}

export interface BrowserLease {
  readonly browser: ManagedBrowser;
  /** Gives the lease back. The browser closes when no lease and no keep-alive remains. */
  release(): Promise<void>;
}

type LaunchListener = (browser: ManagedBrowser) => void | Promise<void>;

/** Launch options that only work when a feature module has taken responsibility for them. */
export type LaunchCapability = 'profile' | 'record' | 'replay';

const GRACEFUL_CLOSE_MS = 5000;
/** A throw-away browser has nothing worth saving, so it gets less time to leave on its own. */
const QUICK_CLOSE_MS = 1500;
/** Longest time a browser may be kept alive without a client. */
export const MAX_KEEP_ALIVE_MS = 24 * 60 * 60 * 1000;

class BrowserRecord implements ManagedBrowser {
  readonly id: string;
  readonly kind: BrowserKind;
  readonly protocol: BrowserProtocol;
  readonly wsEndpoint: string;
  readonly port: number;
  readonly pid: number | null;
  readonly options: LaunchOptions;
  readonly routePath: string;
  readonly initialConnectUrl: string;
  readonly startedAt = Date.now();
  readonly userDataDir: string | null;
  readonly isTempDataDir: boolean;
  readonly state = new Map<symbol, unknown>();
  readonly closed: Promise<void>;
  readonly process: BrowserProcess;
  readonly forwarder: ProxyForwarder | null;
  reconnectAuth: string | null = null;
  connections = 0;
  keepAliveUntil: number | null = null;
  isClosed = false;
  closing: Promise<void> | null = null;
  keepAliveTimer: NodeJS.Timeout | null = null;
  housekeeping: CdpClient | null = null;
  resolveClosed: () => void = () => undefined;
  readonly closeListeners = new Set<() => void>();

  constructor(init: {
    id: string;
    process: BrowserProcess;
    options: LaunchOptions;
    context: LaunchContext;
    userDataDir: string | null;
    isTempDataDir: boolean;
    forwarder: ProxyForwarder | null;
  }) {
    this.id = init.id;
    this.kind = init.options.kind;
    this.protocol = init.options.protocol;
    this.wsEndpoint = init.process.wsEndpoint;
    this.port = init.process.port;
    this.pid = init.process.pid;
    this.options = init.options;
    this.routePath = init.context.routePath;
    this.initialConnectUrl = init.context.initialConnectUrl;
    this.userDataDir = init.userDataDir;
    this.isTempDataDir = init.isTempDataDir;
    this.process = init.process;
    this.forwarder = init.forwarder;
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  onClose(listener: () => void): void {
    if (this.isClosed) listener();
    else this.closeListeners.add(listener);
  }
}

export class BrowserManager {
  readonly #config: Config;
  readonly #registry: BrowserRegistry;
  readonly #logger: Logger;
  readonly #browsers = new Map<string, BrowserRecord>();
  readonly #dataDirsInUse = new Set<string>();
  readonly #launchListeners: LaunchListener[] = [];
  readonly #capabilities = new Set<LaunchCapability>();
  readonly #stealthUserAgents = new Map<string, Promise<string | null>>();
  #adBlockRules: string | null = null;
  #launching = 0;
  #shuttingDown = false;

  constructor(config: Config, registry: BrowserRegistry, logger: Logger) {
    this.#config = config;
    this.#registry = registry;
    this.#logger = logger;
  }

  get registry(): BrowserRegistry {
    return this.#registry;
  }

  /** Declares that a module handles a launch option, normally from an `onLaunch` listener. */
  provide(capability: LaunchCapability): void {
    this.#capabilities.add(capability);
  }

  /** Runs after every launch, before the browser is handed to its first user. */
  onLaunch(listener: LaunchListener): void {
    this.#launchListeners.push(listener);
  }

  list(): ManagedBrowser[] {
    return [...this.#browsers.values()];
  }

  get(id: string): ManagedBrowser | null {
    return this.#browsers.get(id) ?? null;
  }

  findByTrackingId(trackingId: string): ManagedBrowser[] {
    return this.list().filter((browser) => browser.options.trackingId === trackingId);
  }

  /** Launches a browser and returns the first lease on it. */
  async acquire(options: LaunchOptions, context: LaunchContext): Promise<BrowserLease> {
    if (this.#shuttingDown) throw new ServerError('The server is shutting down.');
    for (const capability of ['profile', 'record', 'replay'] as const) {
      if (options[capability] && !this.#capabilities.has(capability)) {
        throw new NotImplemented(`The "${capability}" option is not available on this server.`);
      }
    }
    // Hard ceiling: running sessions plus the browsers that are allowed to idle between clients.
    if (this.#browsers.size + this.#launching >= this.#config.concurrent * 2) {
      throw new TooManyRequests('Too many browsers are open; close idle sessions or try again shortly.');
    }
    this.#launching += 1;
    let record: BrowserRecord;
    try {
      record = await this.#launch(options, context);
    } finally {
      this.#launching -= 1;
    }
    try {
      for (const listener of this.#launchListeners) await listener(record);
    } catch (error) {
      await this.close(record);
      throw error;
    }
    return this.lease(record);
  }

  /** Takes another lease on a running browser. */
  lease(browser: ManagedBrowser): BrowserLease {
    const record = this.#record(browser);
    if (record.isClosed || record.closing) throw new NotFound('That browser is no longer running.');
    record.connections += 1;
    if (record.keepAliveTimer) {
      clearTimeout(record.keepAliveTimer);
      record.keepAliveTimer = null;
    }
    let released = false;
    return {
      browser: record,
      release: async () => {
        if (released) return;
        released = true;
        record.connections -= 1;
        if (record.connections > 0 || record.isClosed) return;
        const remaining = (record.keepAliveUntil ?? 0) - Date.now();
        if (remaining > 0) this.#scheduleExpiry(record, remaining);
        else await this.close(record);
      },
    };
  }

  /**
   * Lets a browser outlive its last lease for `ttlMs`. Returns false when too many browsers are
   * already being kept alive.
   */
  keepAlive(browser: ManagedBrowser, ttlMs: number): boolean {
    const record = this.#record(browser);
    if (record.isClosed || record.closing) return false;
    const now = Date.now();
    const kept = this.list().filter((other) => other !== record && (other.keepAliveUntil ?? 0) > now).length;
    if (kept >= this.#config.concurrent) return false;
    record.keepAliveUntil = now + Math.min(Math.max(ttlMs, 0), MAX_KEEP_ALIVE_MS);
    if (record.connections === 0) this.#scheduleExpiry(record, record.keepAliveUntil - now);
    return true;
  }

  async close(browser: ManagedBrowser): Promise<void> {
    const record = this.#record(browser);
    record.closing ??= this.#close(record);
    await record.closing;
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.list().map((browser) => this.close(browser)));
  }

  /** Stops new launches and closes everything. */
  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    await this.closeAll();
  }

  /** Lists the page targets of a CDP browser through its loopback HTTP endpoint. */
  async pages(browser: ManagedBrowser): Promise<PageTarget[]> {
    if (browser.protocol !== 'cdp' || browser.isClosed) return [];
    try {
      const response = await fetch(`http://127.0.0.1:${browser.port}/json/list`, { signal: AbortSignal.timeout(5000) });
      const targets = (await response.json()) as PageTarget[];
      return Array.isArray(targets) ? targets.filter((target) => target.type === 'page') : [];
    } catch {
      return [];
    }
  }

  /** Finds the browser that owns a page target. */
  async findPage(targetId: string): Promise<{ browser: ManagedBrowser; page: PageTarget } | null> {
    const candidates = await Promise.all(
      this.list().map(async (browser) => ({ browser, pages: await this.pages(browser) })),
    );
    for (const { browser, pages } of candidates) {
      const page = pages.find((target) => target.id === targetId);
      if (page) return { browser, page };
    }
    return null;
  }

  #record(browser: ManagedBrowser): BrowserRecord {
    if (browser instanceof BrowserRecord) return browser;
    throw new NotFound('That browser is not managed by this server.');
  }

  #scheduleExpiry(record: BrowserRecord, delayMs: number): void {
    if (record.keepAliveTimer) clearTimeout(record.keepAliveTimer);
    record.keepAliveTimer = setTimeout(() => {
      record.keepAliveTimer = null;
      if (record.connections === 0) void this.close(record);
    }, delayMs);
    record.keepAliveTimer.unref();
  }

  async #launch(options: LaunchOptions, context: LaunchContext): Promise<BrowserRecord> {
    const executable = this.#registry.require(options.kind);
    const adBlockRules = options.blockAds ? this.#adRules() : null;

    if (options.protocol === 'playwright') {
      const process = await startPlaywrightServer({
        executablePath: executable.path,
        options,
        operatorArgs: this.#config.defaultLaunchArgs,
        adBlockRules,
      });
      return this.#track(
        new BrowserRecord({
          id: randomUUID(),
          process,
          options,
          context,
          userDataDir: null,
          isTempDataDir: false,
          forwarder: null,
        }),
      );
    }

    const isTempDataDir = options.userDataDir === null;
    let userDataDir: string;
    if (options.userDataDir === null) {
      const root = join(this.#config.dataDir, 'tmp');
      await mkdir(root, { recursive: true });
      userDataDir = await mkdtemp(join(root, 'browser-'));
    } else {
      userDataDir = options.userDataDir;
      if (this.#dataDirsInUse.has(userDataDir)) {
        throw new Conflict('That user data directory is in use by another browser.');
      }
      await mkdir(userDataDir, { recursive: true });
    }
    this.#dataDirsInUse.add(userDataDir);

    let forwarder: ProxyForwarder | null = null;
    let process: BrowserProcess | null = null;
    try {
      await seedProfileDefaults(userDataDir, !isTempDataDir);
      let proxyServer: string | null = null;
      if (options.proxy) {
        const upstream = toUpstreamProxy(options.proxy);
        const needsForwarder = upstream !== null && (upstream.username !== null || upstream.protocol === 'https');
        if (needsForwarder) {
          forwarder = await startProxyForwarder(upstream);
          proxyServer = forwarder.url;
        } else {
          proxyServer = options.proxy.server;
        }
      }

      const userAgent = options.stealth && options.headless ? await this.#stealthUserAgent(executable.path) : null;
      process = await startChromium({
        executablePath: executable.path,
        options,
        userDataDir,
        operatorArgs: this.#config.defaultLaunchArgs,
        proxyServer,
        adBlockRules,
        userAgent,
      });

      const id = new URL(process.wsEndpoint).pathname.split('/').pop() || randomUUID();
      const record = new BrowserRecord({ id, process, options, context, userDataDir, isTempDataDir, forwarder });
      if (options.timezone) {
        record.housekeeping = await CdpClient.connect(process.wsEndpoint);
        await keepTimezone(record.housekeeping, options.timezone);
      }
      return this.#track(record);
    } catch (error) {
      await process?.kill();
      await forwarder?.close();
      this.#dataDirsInUse.delete(userDataDir);
      if (isTempDataDir) await this.#removeDir(userDataDir);
      throw error;
    }
  }

  #track(record: BrowserRecord): BrowserRecord {
    this.#browsers.set(record.id, record);
    void record.process.exited.then(() => {
      if (!record.closing) {
        this.#logger.debug('Browser process exited on its own', { id: record.id });
        void this.close(record);
      }
    });
    this.#logger.debug('Browser started', { id: record.id, kind: record.kind, protocol: record.protocol });
    return record;
  }

  async #close(record: BrowserRecord): Promise<void> {
    if (record.keepAliveTimer) clearTimeout(record.keepAliveTimer);
    record.keepAliveTimer = null;
    record.keepAliveUntil = null;

    try {
      // Asking first lets the browser end its own helper processes, which a forced kill of the
      // process tree can miss on Windows. A persistent profile also needs the clean exit so cookies
      // and storage reach the disk.
      if (record.protocol === 'cdp') {
        await this.#requestExit(record, record.isTempDataDir ? QUICK_CLOSE_MS : GRACEFUL_CLOSE_MS);
      }
      record.housekeeping?.close();
      await record.process.kill();
      await record.process.exited;
      await record.forwarder?.close();
      if (record.userDataDir) {
        this.#dataDirsInUse.delete(record.userDataDir);
        if (record.isTempDataDir) await this.#removeDir(record.userDataDir);
      }
    } catch (error) {
      this.#logger.warn('Browser cleanup did not finish cleanly', { id: record.id, error });
    } finally {
      this.#browsers.delete(record.id);
      record.isClosed = true;
      for (const listener of record.closeListeners) {
        try {
          listener();
        } catch (error) {
          this.#logger.warn('A browser close listener failed', { id: record.id, error });
        }
      }
      record.closeListeners.clear();
      record.resolveClosed();
      this.#logger.debug('Browser closed', { id: record.id });
    }
  }

  async #requestExit(record: BrowserRecord, graceMs: number): Promise<void> {
    let client: CdpClient | null = null;
    try {
      client = record.housekeeping ?? (await CdpClient.connect(record.wsEndpoint, Math.min(graceMs, 2000)));
      void client.send('Browser.close', {}, null, graceMs).catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        record.process.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      clearTimeout(timer);
    } catch {
      // The process is already gone or not answering; the kill that follows handles it.
    } finally {
      if (client !== record.housekeeping) client?.close();
    }
  }

  async #removeDir(directory: string): Promise<void> {
    try {
      await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    } catch (error) {
      this.#logger.warn('A temporary browser directory could not be removed', { directory, error });
    }
  }

  #adRules(): string {
    this.#adBlockRules ??= buildAdBlockRules(this.#config.adHostsFile, this.#logger);
    return this.#adBlockRules;
  }

  /** Headless builds announce themselves in the user agent; this finds the ordinary form once per executable. */
  #stealthUserAgent(executablePath: string): Promise<string | null> {
    let pending = this.#stealthUserAgents.get(executablePath);
    if (!pending) {
      pending = this.#probeUserAgent(executablePath);
      this.#stealthUserAgents.set(executablePath, pending);
      void pending.then((value) => {
        if (value === null) this.#stealthUserAgents.delete(executablePath);
      });
    }
    return pending;
  }

  async #probeUserAgent(executablePath: string): Promise<string | null> {
    const root = join(this.#config.dataDir, 'tmp');
    await mkdir(root, { recursive: true });
    const userDataDir = await mkdtemp(join(root, 'probe-'));
    let process: BrowserProcess | null = null;
    try {
      process = await startChromium({
        executablePath,
        options: defaultLaunchOptions('chromium'),
        userDataDir,
        operatorArgs: this.#config.defaultLaunchArgs,
        proxyServer: null,
        adBlockRules: null,
        userAgent: null,
      });
      const response = await fetch(`http://127.0.0.1:${process.port}/json/version`, {
        signal: AbortSignal.timeout(5000),
      });
      const version = (await response.json()) as Record<string, unknown>;
      const userAgent = version['User-Agent'];
      return typeof userAgent === 'string' ? userAgent.replace('HeadlessChrome/', 'Chrome/') : null;
    } catch (error) {
      this.#logger.warn('Could not read the browser user agent for stealth mode', { error });
      return null;
    } finally {
      await process?.kill();
      await this.#removeDir(userDataDir);
    }
  }
}
