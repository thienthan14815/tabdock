import type { Page } from 'puppeteer-core';
import { HttpError } from '../../errors.ts';
import { StepError } from '../errors.ts';
import { MAX_RECONNECT_MS } from '../limits.ts';
import { rememberPage } from '../runtime/browser-state.ts';
import { pageByTargetId, targetIdOf, type RunContext } from '../runtime/context.ts';
import { stateEvents } from '../runtime/lifecycle.ts';
import { compileGlob } from '../runtime/network.ts';
import { Deadline, now, sleep } from '../runtime/timing.ts';
import { given, httpResponse, step, wasGiven, type Optional, type StepResolver } from './shared.ts';

interface SwitchArgs {
  targetId?: Optional<string>;
  url?: Optional<string>;
  title?: Optional<string>;
  newest?: Optional<boolean>;
  timeout?: Optional<number>;
  waitUntil?: Optional<string>;
}

const WINDOW_POLL_MS = 100;
/** How long a detached live view keeps its browser when neither the step nor the server sets a limit. */
const DETACHED_FALLBACK_MS = 5 * 60_000;
/** Arguments of `liveURL` that this module acts on itself instead of handing them to the live-view module. */
const LIVE_OWN_ARGUMENTS = new Set(['targetId', 'detached']);

/** The address a debugger front end would use for a page, pointing at this server and never at the browser. */
async function frontendUrl(ctx: RunContext, targetId: string): Promise<string | null> {
  const managed = ctx.managed;
  const target = (await ctx.services.browsers.pages(managed)).find((page) => page.id === targetId);
  if (!target) return null;
  const host = ctx.base.ws.replace(/^wss?:\/\//, '');
  const scheme = ctx.base.ws.startsWith('wss:') ? 'wss' : 'ws';
  const url = target.devtoolsFrontendUrl.replace(/\bwss?=[^&]+/, `${scheme}=${host}/devtools/page/${targetId}`);
  // If the browser ever words this differently, say nothing rather than pass on its own address.
  return ctx.redactions.some((secret) => url.includes(secret)) ? null : url;
}

const reconnect = step<{ timeout?: Optional<number> }>(async (args, ctx) => {
  const timeout = args.timeout ?? 30_000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_RECONNECT_MS) {
    throw new StepError(`"timeout" must be greater than 0 and at most ${MAX_RECONNECT_MS} milliseconds.`);
  }
  const managed = ctx.managed;
  if (!ctx.services.browsers.keepAlive(managed, timeout)) {
    throw new StepError(
      'The browser cannot be kept for a reconnect: too many browsers are already waiting for one. Try again later.',
    );
  }
  const { targetId } = ctx.driver;
  rememberPage(managed, targetId);
  return {
    browserQLEndpoint: `${ctx.base.http}/chromium/bql/reconnect/${managed.id}`,
    browserWSEndpoint: `${ctx.base.ws}/reconnect/${managed.id}`,
    devtoolsFrontendUrl: await frontendUrl(ctx, targetId),
    webSocketDebuggerUrl: `${ctx.base.ws}/devtools/page/${targetId}`,
  };
});

const liveURL = step<Record<string, unknown>>(async (args, ctx, info) => {
  const live = ctx.services.live;
  if (!live) {
    throw new StepError('Live views are not available: this server is running without its live-view module.');
  }
  const managed = ctx.managed;
  let targetId = ctx.driver.targetId;
  if (typeof args.targetId === 'string') {
    if (!(await pageByTargetId(ctx.browser, args.targetId))) {
      throw new StepError('No open window of this browser has that targetId.');
    }
    targetId = args.targetId;
  }

  // Only what the caller wrote is passed on. The live-view module has its own defaults and refuses
  // options it cannot honour, which the defaults of this schema must not trigger.
  const options: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) {
    if (!LIVE_OWN_ARGUMENTS.has(name) && given(value) && wasGiven(info, name)) options[name] = value;
  }

  let created: { liveURL: string; liveURLId: string };
  try {
    created = await live.create(managed, targetId, options, ctx.base);
  } catch (error) {
    if (error instanceof HttpError) throw new StepError(`The live view could not be created: ${error.message}`);
    throw error;
  }

  if (args.detached === true) {
    const limit = ctx.services.config.timeoutMs;
    const requested = typeof args.timeout === 'number' ? args.timeout : limit > 0 ? limit : DETACHED_FALLBACK_MS;
    const ttl = Math.min(Math.max(requested, 1), MAX_RECONNECT_MS);
    const alreadyKept = (managed.keepAliveUntil ?? 0) >= Date.now() + ttl;
    if (!alreadyKept && !ctx.services.browsers.keepAlive(managed, ttl)) {
      await live.close(created.liveURLId).catch(() => false);
      throw new StepError(
        'The browser cannot outlive this request: too many browsers are already being kept. The live view was closed again.',
      );
    }
    rememberPage(managed, ctx.driver.targetId);
  }

  return {
    browserId: managed.id,
    browserExpiresAt: managed.keepAliveUntil,
    targetId,
    liveURLId: created.liveURLId,
    liveURL: created.liveURL,
    timeout: typeof args.timeout === 'number' ? args.timeout : null,
  };
});

const closeLiveURL = step<{ liveURLId: string }>(async (args, ctx) => {
  const live = ctx.services.live;
  if (!live) {
    throw new StepError('Live views are not available: this server is running without its live-view module.');
  }
  if (!(await live.close(args.liveURLId))) throw new StepError('No live view has that liveURLId.');
  return { liveURLId: args.liveURLId };
});

async function openPages(ctx: RunContext): Promise<Page[]> {
  return (await ctx.browser.pages()).filter((page) => !page.isClosed());
}

async function findWindow(ctx: RunContext, args: SwitchArgs): Promise<Page | null> {
  const pages = await openPages(ctx);
  if (given(args.targetId)) return pageByTargetId(ctx.browser, args.targetId);
  if (given(args.url)) {
    const matches = compileGlob(args.url);
    return pages.find((page) => matches(page.url())) ?? null;
  }
  if (given(args.title)) {
    const matches = compileGlob(args.title);
    for (const page of pages) {
      const title = await page.title().catch(() => null);
      if (title !== null && matches(title)) return page;
    }
    return null;
  }
  // Pages are listed in the order they were opened.
  return pages[pages.length - 1] ?? null;
}

const switchToWindow = step<SwitchArgs>(async (args, ctx) => {
  const startedAt = now();
  if (!given(args.targetId) && !given(args.url) && !given(args.title) && args.newest !== true) {
    throw new StepError('switchToWindow needs a targetId, a url or title pattern, or newest: true.');
  }
  const timeoutMs = ctx.timeout(args.timeout ?? 5000);
  const deadline = new Deadline(timeoutMs);
  const tracked = given(args.waitUntil) ? stateEvents(args.waitUntil) : [];

  let found = await findWindow(ctx, args);
  while (!found && !deadline.expired) {
    await sleep(Math.min(WINDOW_POLL_MS, Math.max(1, deadline.remaining)), ctx.signal);
    found = await findWindow(ctx, args);
  }
  if (!found) {
    return {
      success: false,
      error: `No matching window was open within ${Math.round(timeoutMs)} ms.`,
      title: null,
      url: null,
      navigation: null,
    };
  }

  // A window from before the run, or one that loaded before the request policy reached it.
  const refused = await ctx.refusedAddress(found);
  if (refused !== null) {
    return {
      success: false,
      error: `That window is on an address this server does not allow: ${refused}`,
      title: null,
      url: null,
      navigation: null,
    };
  }

  const driver = await ctx.use(found);
  await found.bringToFront().catch(() => undefined);
  let navigation = null;
  if (given(args.waitUntil)) {
    await driver.lifecycle.waitFor(tracked, Math.max(1, deadline.remaining), ctx.signal);
    navigation = httpResponse(null, found, startedAt);
  }
  return { success: true, error: null, title: await found.title(), url: found.url(), navigation };
});

const windows = step(async (_args, ctx) => {
  const current = ctx.page;
  const listed: Array<Record<string, unknown>> = [];
  for (const page of await openPages(ctx)) {
    try {
      // Nothing is told about a window that sits on an address the server refuses.
      const readable = (await ctx.refusedAddress(page)) === null;
      listed.push({
        targetId: await targetIdOf(page),
        url: readable ? page.url() : null,
        title: readable ? await page.title() : null,
        active: page === current,
        browserContextId: page.browserContext().id ?? null,
      });
    } catch {
      // The window closed while it was being described; it is no longer part of the answer.
    }
  }
  return listed;
});

export const sessionSteps: Record<string, StepResolver> = { reconnect, liveURL, closeLiveURL, switchToWindow, windows };
