import { randomBytes } from 'node:crypto';
import type { ManagedBrowser } from '../browsers/manager.ts';
import type { AppServices, LiveService, PublicBase } from '../core/services.ts';
import { BadRequest, NotFound } from '../errors.ts';
import { PageWatch } from './follow.ts';
import { PageSizes } from './sizing.ts';
import {
  HTTP_DEFAULT_TIMEOUT_MS,
  DEFAULT_QUALITY,
  TARGET_ID_PATTERN,
  parseLiveOptions,
  type LiveOptions,
} from './options.ts';
import { assertDevToolsBrowser, connectToPage, listPages } from './pages.ts';
import { LiveView, type LiveEndReason, type LiveNotify } from './view.ts';
import type { ViewerFeedback } from './viewer-input.ts';

export interface LiveHandle {
  liveURL: string;
  liveURLId: string;
  /** The lifetime that was applied, which can be shorter than the one asked for. */
  timeout: number;
  /** The page the view was made for. A view in follow mode can be showing another one by now. */
  targetId: string;
  interactable: boolean;
}

export interface LiveStatus {
  status: 'open' | 'closed' | 'expired';
  reason: LiveEndReason | null;
  feedback: ViewerFeedback | null;
  interactable: boolean;
  viewerCount: number;
  expiresAt: number;
}

type Slot = 'primary' | 'minted';

/** The live views of one browser, kept in the browser's own state so they go when it goes. */
interface BrowserViews {
  /** One view per page it was made for; making another for the same page replaces it. */
  primary: Map<string, LiveView>;
  /** One read-only view per page for listings, so a monitor does not displace the primary one. */
  minted: Map<string, LiveView>;
  /** What became of views that ended, for status requests. Oldest entries are dropped first. */
  ended: Map<string, LiveStatus>;
  /** The one place that changes the size of this browser's pages, whichever view asks. */
  sizes: PageSizes;
}

const BROWSER_VIEWS = Symbol('live.views');
const MAX_ENDED_PER_BROWSER = 100;
const TARGET_ID = new RegExp(TARGET_ID_PATTERN);

export class LiveManager implements LiveService {
  readonly #services: AppServices;
  readonly #open = new Map<string, LiveView>();
  /** Work of views that have ended but are still putting a page back the way they found it. */
  readonly #settling = new Set<Promise<void>>();
  readonly #sizes = new Set<PageSizes>();
  #stopped = false;

  constructor(services: AppServices) {
    this.#services = services;
  }

  /** An open view by its id, whichever browser it belongs to. The id is the viewer's credential. */
  find(id: string): LiveView | null {
    return this.#open.get(id) ?? null;
  }

  /** An open view by its id, only if it belongs to the given browser. */
  viewOf(browser: ManagedBrowser, id: string): LiveView | null {
    const view = this.#open.get(id);
    return view && view.browser === browser ? view : null;
  }

  status(browser: ManagedBrowser, id: string): LiveStatus | null {
    const view = this.viewOf(browser, id);
    if (view) {
      return {
        status: 'open',
        reason: null,
        feedback: null,
        interactable: view.interactable,
        viewerCount: view.viewerCount,
        expiresAt: view.expiresAt,
      };
    }
    return (browser.state.get(BROWSER_VIEWS) as BrowserViews | undefined)?.ended.get(id) ?? null;
  }

  /** Creates the view of a page, ending the one that page already had. */
  open(
    browser: ManagedBrowser,
    options: LiveOptions,
    base: PublicBase,
    notify: LiveNotify | null = null,
  ): Promise<LiveHandle> {
    return this.#create(browser, options, base, notify, 'primary');
  }

  /** A read-only view of a page for listings. The one already open for that page is reused. */
  async mint(browser: ManagedBrowser, targetId: string, base: PublicBase): Promise<LiveHandle> {
    const existing = (browser.state.get(BROWSER_VIEWS) as BrowserViews | undefined)?.minted.get(targetId);
    if (existing && !existing.outcome) return this.#handle(existing, base);
    const options: LiveOptions = {
      targetId,
      mode: 'tab',
      interactable: false,
      resizable: false,
      timeoutMs: HTTP_DEFAULT_TIMEOUT_MS,
      quality: DEFAULT_QUALITY,
      type: 'jpeg',
      showTimer: true,
      card: null,
    };
    return this.#create(browser, options, base, null, 'minted');
  }

  async create(
    browser: ManagedBrowser,
    targetId: string,
    options: Record<string, unknown>,
    base: PublicBase,
  ): Promise<LiveHandle> {
    if (!TARGET_ID.test(targetId)) throw new BadRequest('Invalid request: targetId is not a page id.');
    // Naming the page is what makes a link stay on it unless the caller asks for follow mode.
    return this.open(browser, parseLiveOptions({ ...options, targetId }, 'command'), base);
  }

  async close(liveURLId: string): Promise<boolean> {
    const view = this.find(liveURLId);
    view?.end('closed');
    return view !== null;
  }

  /** Ends every view and waits until each has let go of its page. Nothing new can be created afterwards. */
  async shutdown(): Promise<void> {
    this.#stopped = true;
    for (const view of [...this.#open.values()]) view.end('closed');
    while (this.#settling.size > 0) await Promise.allSettled([...this.#settling]);
    for (const sizes of this.#sizes) sizes.close();
    this.#sizes.clear();
  }

  async #create(
    browser: ManagedBrowser,
    options: LiveOptions,
    base: PublicBase,
    notify: LiveNotify | null,
    slot: Slot,
  ): Promise<LiveHandle> {
    assertDevToolsBrowser(browser);
    const targetId = options.targetId ?? (await this.#visiblePage(browser));
    if (options.targetId !== null) {
      const pages = await this.#services.browsers.pages(browser);
      if (!pages.some((page) => page.id === targetId)) {
        throw new NotFound(`No open page of this browser has the id "${targetId}".`);
      }
    }

    const client = await connectToPage(browser, targetId);
    let watch: PageWatch | null = null;
    try {
      if (options.mode === 'follow') watch = await PageWatch.open(browser, targetId);
      if (this.#stopped || browser.isClosed) throw new NotFound('That browser is no longer running.');
    } catch (error) {
      client.close();
      watch?.close();
      throw error;
    }

    const views = this.#viewsOf(browser);
    views[slot].get(targetId)?.end('closed');
    const view = new LiveView({
      id: randomBytes(24).toString('base64url'),
      browser,
      targetId,
      options,
      client,
      watch,
      recentPages: async () => (await this.#services.browsers.pages(browser)).map((page) => page.id),
      sizes: views.sizes,
      logger: this.#services.logger.child('live'),
      heartbeatMs: this.#services.config.heartbeatIntervalMs,
      notify,
      onEnd: (ended) => this.#forget(ended, views, slot),
      track: (work) => {
        this.#settling.add(work);
        void work.finally(() => this.#settling.delete(work));
      },
    });
    if (view.outcome) throw new NotFound('The page closed before the live view could attach to it.');
    views[slot].set(view.homeTargetId, view);
    this.#open.set(view.id, view);
    return this.#handle(view, base);
  }

  async #visiblePage(browser: ManagedBrowser): Promise<string> {
    const pages = await listPages(this.#services.browsers, browser);
    const shown = pages.filter((page) => page.active);
    // A browser starts with an empty tab that can stay on show in a window of its own; a page with
    // content is the better guess at what the caller means.
    const chosen = shown.find((page) => page.url !== 'about:blank') ?? shown[0] ?? pages[0];
    if (!chosen) throw new NotFound('This browser has no open page.');
    return chosen.targetId;
  }

  #viewsOf(browser: ManagedBrowser): BrowserViews {
    let views = browser.state.get(BROWSER_VIEWS) as BrowserViews | undefined;
    if (!views) {
      const sizes = new PageSizes(browser, this.#services.logger.child('live'));
      const created: BrowserViews = { primary: new Map(), minted: new Map(), ended: new Map(), sizes };
      views = created;
      browser.state.set(BROWSER_VIEWS, created);
      this.#sizes.add(sizes);
      browser.onClose(() => {
        for (const view of [...created.primary.values(), ...created.minted.values()]) view.end('target_destroyed');
        sizes.close();
        this.#sizes.delete(sizes);
      });
    }
    return views;
  }

  #forget(view: LiveView, views: BrowserViews, slot: Slot): void {
    this.#open.delete(view.id);
    if (views[slot].get(view.homeTargetId) === view) views[slot].delete(view.homeTargetId);
    const reason = view.outcome?.reason ?? 'closed';
    views.ended.set(view.id, {
      status: reason === 'timeout' ? 'expired' : 'closed',
      reason,
      feedback: view.outcome?.feedback ?? null,
      interactable: view.interactable,
      viewerCount: 0,
      expiresAt: view.expiresAt,
    });
    while (views.ended.size > MAX_ENDED_PER_BROWSER) {
      const oldest = views.ended.keys().next();
      if (oldest.done) break;
      views.ended.delete(oldest.value);
    }
  }

  /** The link carries the view's own id and nothing else that grants access; never the API token. */
  #handle(view: LiveView, base: PublicBase): LiveHandle {
    const query = new URLSearchParams({ i: view.id, t: String(view.timeoutMs), showBrowserInterface: 'false' });
    return {
      liveURL: `${base.http}/live/index.html?${query.toString()}`,
      liveURLId: view.id,
      timeout: view.timeoutMs,
      targetId: view.homeTargetId,
      interactable: view.interactable,
    };
  }
}
