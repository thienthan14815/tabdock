import type { Page } from 'puppeteer-core';
import type { LaunchOptions } from '../browsers/launch-options.ts';
import type { LaunchContext, ManagedBrowser } from '../browsers/manager.ts';
import {
  withExistingBrowser,
  withPuppeteerBrowser,
  type PuppeteerSession,
  type PuppeteerSessionOptions,
} from '../browsers/puppeteer-session.ts';
import type { AppServices, BqlExecutor, BqlRequest, BqlResult, PublicBase } from '../core/services.ts';
import { BadRequest } from '../errors.ts';
import { prepare, type PreparedDocument } from './engine/prepare.ts';
import { runDocument } from './engine/run.ts';
import { claim, rememberedPage, rememberPage } from './runtime/browser-state.ts';
import { pageByTargetId, RunContext } from './runtime/context.ts';

export interface RunTarget {
  /** Public origin to build returned endpoints from. */
  base: PublicBase;
  /** Cancels the run. The promise then rejects with the signal's reason. */
  signal: AbortSignal;
}

/** How long a run waits for the first tab of a browser that shows none, before opening its own. */
const FIRST_PAGE_WAIT_MS = 1_000;

/** The page a run on an already running browser carries on with. */
async function pageToContinueOn(session: PuppeteerSession): Promise<Page> {
  const remembered = rememberedPage(session.managed);
  if (remembered !== null) {
    const page = await pageByTargetId(session.browser, remembered);
    if (page) return page;
  }
  const open = (await session.browser.pages()).filter((page) => !page.isClosed());
  if (open[0]) return open[0];
  // A browser that has only just started may not have announced its first tab yet. Opening one
  // right away would leave that tab behind as a second, blank page.
  const first = await session.browser
    .waitForTarget((target) => target.type() === 'page', { timeout: FIRST_PAGE_WAIT_MS })
    .then(
      (target) => target.page(),
      () => null,
    );
  return first ?? session.browser.newPage();
}

/** Runs documents, on a browser launched for the purpose or on one that is already running. */
export class DocumentExecutor implements BqlExecutor {
  readonly #services: AppServices;

  constructor(services: AppServices) {
    this.#services = services;
  }

  /**
   * Runs a document on a browser another part of the server owns. A document that cannot be run at
   * all comes back as a result without data, with `extensions.code` on every error.
   */
  async run(request: BqlRequest, target: RunTarget & { browser: ManagedBrowser }): Promise<BqlResult> {
    const outcome = prepare(request);
    if (!outcome.ok) return { data: null, errors: outcome.errors };
    return this.runExisting(outcome.prepared, target.browser, target);
  }

  /** Launches a browser for one document and closes it afterwards, unless a step asked to keep it. */
  runFresh(
    prepared: PreparedDocument,
    launch: LaunchOptions,
    context: LaunchContext,
    target: RunTarget,
  ): Promise<BqlResult> {
    if (!prepared.needsBrowser) return this.#execute(prepared, null, false, target);
    return withPuppeteerBrowser(
      this.#services.browsers,
      launch,
      context,
      (session) => this.#execute(prepared, session, true, target),
      this.#sessionOptions(target),
    );
  }

  async runExisting(prepared: PreparedDocument, browser: ManagedBrowser, target: RunTarget): Promise<BqlResult> {
    if (!prepared.needsBrowser) return this.#execute(prepared, null, false, target);
    if (browser.protocol !== 'cdp') {
      throw new BadRequest('Documents can only run on a browser that speaks the DevTools protocol.');
    }
    const release = claim(browser);
    try {
      return await withExistingBrowser(
        this.#services.browsers,
        browser,
        (session) => this.#execute(prepared, session, false, target),
        this.#sessionOptions(target),
      );
    } finally {
      release();
    }
  }

  #sessionOptions(target: RunTarget): PuppeteerSessionOptions {
    const limit = this.#services.config.timeoutMs;
    // One protocol call may legitimately last as long as a whole session is allowed to.
    return { signal: target.signal, protocolTimeoutMs: limit > 0 ? limit + 5000 : 0 };
  }

  async #execute(
    prepared: PreparedDocument,
    session: PuppeteerSession | null,
    fresh: boolean,
    target: RunTarget,
  ): Promise<BqlResult> {
    const ctx = new RunContext({ services: this.#services, base: target.base, signal: target.signal, session });
    try {
      if (session) {
        // A new browser gets a page of its own for the request; a running one is continued where it is.
        const page = fresh ? await session.browser.newPage() : await pageToContinueOn(session);
        await ctx.guard(ctx.use(page));
      }
      return await runDocument(prepared, ctx);
    } catch (error) {
      ctx.throwIfCancelled();
      throw error;
    } finally {
      if (session && ctx.currentTargetId !== null) rememberPage(session.managed, ctx.currentTargetId);
      await ctx.dispose();
    }
  }
}
