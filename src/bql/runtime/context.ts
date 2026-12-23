import type { Browser, CDPSession, JSHandle, Page, Target } from 'puppeteer-core';
import type { ManagedBrowser } from '../../browsers/manager.ts';
import type { PuppeteerSession } from '../../browsers/puppeteer-session.ts';
import type { AppServices, PublicBase } from '../../core/services.ts';
import { RequestPolicy, type RequestRule } from '../../net/request-policy.ts';
import { ExportStore } from '../engine/exports.ts';
import { StepError } from '../errors.ts';
import { DEFAULT_TIMEOUT_MS, MAX_REQUEST_RULES, MAX_TIMEOUT_MS } from '../limits.ts';
import { LifecycleTracker } from './lifecycle.ts';
import { NetworkLog } from './network.ts';
import type { EventWatch } from './page-functions.ts';
import { abortReason } from './timing.ts';

/** Everything the run keeps for one page it drives. */
export interface PageDriver {
  page: Page;
  /** A protocol session of our own, for the few things the driver has no call for. */
  client: CDPSession;
  targetId: string;
  lifecycle: LifecycleTracker;
}

export interface RunContextInit {
  services: AppServices;
  base: PublicBase;
  signal: AbortSignal;
  /** Null for requests that never touch a browser, such as introspection. */
  session: PuppeteerSession | null;
}

const targetIds = new WeakMap<Page, string>();
/** Addresses that reach the network or the disk, which is what the destination rules are about. */
const GUARDED_SCHEME = /^(?:https?|wss?|file):/i;

/** The protocol target id of a page, which is how windows are named to callers. */
export async function targetIdOf(page: Page): Promise<string> {
  const known = targetIds.get(page);
  if (known !== undefined) return known;
  const client = await page.createCDPSession();
  try {
    const { targetInfo } = await client.send('Target.getTargetInfo');
    targetIds.set(page, targetInfo.targetId);
    return targetInfo.targetId;
  } finally {
    await client.detach().catch(() => undefined);
  }
}

export async function pageByTargetId(browser: Browser, targetId: string): Promise<Page | null> {
  for (const page of await browser.pages()) {
    if (page.isClosed()) continue;
    try {
      if ((await targetIdOf(page)) === targetId) return page;
    } catch {
      // The page went away while we were asking; it is not the one we want.
    }
  }
  return null;
}

/** State of one run: the browser and page being driven, and what the steps share with each other. */
export class RunContext {
  readonly services: AppServices;
  readonly base: PublicBase;
  readonly signal: AbortSignal;
  readonly exports = new ExportStore();
  readonly network = new NetworkLog();
  /** One policy for the run; it is the only thing that intercepts requests on the run's pages. */
  readonly policy: RequestPolicy;
  /** Removers of the `reject` rules, so that `reject(enabled: false)` can lift them. */
  readonly rejectRules: Array<() => void> = [];
  readonly eventWatches = new Map<string, JSHandle<EventWatch>>();
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS;

  readonly #session: PuppeteerSession | null;
  readonly #drivers = new Map<Page, PageDriver>();
  /** Every page the run has come across: the ones it drives and the windows they opened. */
  readonly #pages = new Set<Page>();
  readonly #cancelled: Promise<never>;
  readonly #stopListening: () => void;
  #current: PageDriver | null = null;
  #handles: JSHandle[] = [];
  #ruleCount = 0;
  #stepSeq = 0;
  #previousStepSeq = 0;

  constructor(init: RunContextInit) {
    this.services = init.services;
    this.base = init.base;
    this.signal = init.signal;
    this.#session = init.session;
    this.policy = new RequestPolicy(init.services.urlGuard);
    const { signal, session } = init;
    let onAbort = (): void => undefined;
    this.#cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortReason(signal));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    this.#cancelled.catch(() => undefined);

    const onTarget = (target: Target): void => void this.#adopt(target);
    session?.browser.on('targetcreated', onTarget);
    this.#stopListening = () => {
      signal.removeEventListener('abort', onAbort);
      session?.browser.off('targetcreated', onTarget);
    };
  }

  get hasBrowser(): boolean {
    return this.#session !== null;
  }

  get browser(): Browser {
    return this.#require().browser;
  }

  get managed(): ManagedBrowser {
    return this.#require().managed;
  }

  get driver(): PageDriver {
    if (!this.#current) throw new StepError('No page is open for this step.');
    return this.#current;
  }

  get page(): Page {
    return this.driver.page;
  }

  /** The window the run is on, or null when it never opened one. */
  get currentTargetId(): string | null {
    return this.#current?.targetId ?? null;
  }

  /** Text that must never reach a caller: the browser's loopback debugging address. */
  get redactions(): string[] {
    if (!this.#session) return [];
    const { managed } = this.#session;
    return [managed.wsEndpoint, `127.0.0.1:${managed.port}`, `localhost:${managed.port}`];
  }

  /** Makes `page` the one later steps act on, preparing it the first time it is used. */
  async use(page: Page): Promise<PageDriver> {
    let driver = this.#drivers.get(page);
    if (!driver) {
      const client = await page.createCDPSession();
      const { targetInfo } = await client.send('Target.getTargetInfo');
      targetIds.set(page, targetInfo.targetId);
      const lifecycle = await LifecycleTracker.attach(client);
      this.#pages.add(page);
      this.network.observe(page);
      await this.policy.attach(page);
      driver = { page, client, targetId: targetInfo.targetId, lifecycle };
      this.#drivers.set(page, driver);
    }
    this.#current = driver;
    return driver;
  }

  /** Adds a request rule and makes sure interception is running on every page of the run. */
  async addRule(rule: RequestRule): Promise<() => void> {
    if (this.#ruleCount >= MAX_REQUEST_RULES) {
      throw new StepError(`A run can hold at most ${MAX_REQUEST_RULES} request rules.`);
    }
    this.#ruleCount += 1;
    const remove = this.policy.add(rule);
    // The policy skips interception while it has nothing to decide, so it is attached again here.
    for (const page of this.#pages) {
      if (page.isClosed()) this.#pages.delete(page);
      else await this.policy.attach(page);
    }
    return () => {
      this.#ruleCount -= 1;
      remove();
    };
  }

  /** Registers a handle to be released when the current step is over. */
  track<T extends JSHandle>(handle: T): T {
    this.#handles.push(handle);
    return handle;
  }

  async releaseHandles(): Promise<void> {
    const handles = this.#handles;
    this.#handles = [];
    await Promise.all(handles.map((handle) => handle.dispose().catch(() => undefined)));
  }

  /** Lets go of everything the run still holds in the page. The page itself is left as it is. */
  async dispose(): Promise<void> {
    this.#stopListening();
    const watches = [...this.eventWatches.values()];
    this.eventWatches.clear();
    await Promise.all(watches.map((watch) => watch.dispose().catch(() => undefined)));
    await this.releaseHandles();
  }

  /** Marks the start of a step, so waits can tell what the page did since the step before it. */
  beginStep(): void {
    this.#previousStepSeq = this.#stepSeq;
    this.#stepSeq = this.network.seq;
  }

  /** Network entries after this sequence number count as "since the previous step began". */
  get lookbackSeq(): number {
    return this.#previousStepSeq;
  }

  /** The time limit for a wait: the caller's, or the run's default. Zero asks for the longest allowed. */
  timeout(requested: number | null | undefined): number {
    if (requested === null || requested === undefined) return this.defaultTimeoutMs;
    if (!Number.isFinite(requested) || requested < 0 || requested > MAX_TIMEOUT_MS) {
      throw new StepError(`"timeout" must be between 0 and ${MAX_TIMEOUT_MS} milliseconds.`);
    }
    return requested === 0 ? MAX_TIMEOUT_MS : requested;
  }

  throwIfCancelled(): void {
    if (this.signal.aborted) throw abortReason(this.signal);
  }

  /** Lets go of `work` as soon as the run is cancelled, so a stuck step cannot hold the run. */
  guard<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.#cancelled]);
  }

  /**
   * Why the address a page is on is off limits, or null when it is fine. Only asked where the
   * request policy may have come too late to stop the page from getting there.
   */
  async refusedAddress(page: Page): Promise<string | null> {
    const guard = this.services.urlGuard;
    const url = page.url();
    if (!guard.inspectsRequests || !GUARDED_SCHEME.test(url)) return null;
    const verdict = await guard.check(url);
    return verdict.allowed ? null : (verdict.reason ?? 'The destination is not allowed.');
  }

  /**
   * Puts a window that appears during the run under its request policy as soon as the browser
   * announces it. A window the page opened has usually sent its first request by then, so where it
   * ends up is checked as well, and a window on a refused address is closed.
   */
  async #adopt(target: Target): Promise<void> {
    if (target.type() !== 'page') return;
    try {
      const page = await target.page();
      if (!page || this.#pages.has(page)) return;
      this.#pages.add(page);
      this.network.observe(page);
      await this.policy.attach(page);
      if (!this.services.urlGuard.inspectsRequests) return;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) void this.#expelIfRefused(page);
      });
      await this.#expelIfRefused(page);
    } catch {
      // The window closed again before it could be prepared.
    }
  }

  async #expelIfRefused(page: Page): Promise<void> {
    try {
      if ((await this.refusedAddress(page)) !== null && !page.isClosed()) await page.close();
    } catch {
      // Already gone, which is the outcome wanted here.
    }
  }

  #require(): PuppeteerSession {
    if (!this.#session) throw new StepError('This step needs a browser, and this request was run without one.');
    return this.#session;
  }
}
