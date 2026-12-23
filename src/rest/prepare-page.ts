import { randomBytes } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import {
  TimeoutError,
  type Browser,
  type CookieParam,
  type ElementHandle,
  type HTTPRequest,
  type HTTPResponse,
  type Page,
} from 'puppeteer-core';
import type { ManagedBrowser } from '../browsers/manager.ts';
import type { Headers } from '../core/http.ts';
import { BadRequest, Forbidden, HttpError, RequestTimeout, ServerError } from '../errors.ts';
import { RequestPolicy } from '../net/request-policy.ts';
import type { PageBody, WaitForEventBody, WaitForFunctionBody, WaitForSelectorBody } from './body-schema.ts';
import { allHandled, attempt, errorDetail, isBrowserError, NotAPage, sleep, within } from './browser-errors.ts';
import { CONSENT_BANNER_CSS } from './consent.ts';
import { withRestBrowser, type RestRequest } from './endpoint.ts';
import { buildRequestRules } from './request-rules.ts';

const DEFAULT_EVENT_WAIT_MS = 30_000;
const MAX_HEADER_VALUE_LENGTH = 2048;

export interface PrepareOptions {
  /** Hides well-known consent banners once the page has loaded. */
  hideConsentBanners?: boolean;
  /** Runs on the new page before anything loads, for listeners that must not miss early events. */
  onPage?: (page: Page) => void | Promise<void>;
}

/** Sub-resources of the main frame that did not load, not counting those the request itself blocked. */
export interface FailedResources {
  stylesheets: number;
  total: number;
}

export interface PreparedPage {
  page: Page;
  browser: Browser;
  managed: ManagedBrowser;
  /** The document response; null for inline HTML and for a failed load that `bestAttempt` let pass. */
  response: HTTPResponse | null;
  /** The `X-Response-*` headers describing that response, ready to add to the answer. */
  responseHeaders: Headers;
  /** Null when the count would be misleading because ad blocking fails requests on purpose. */
  failedResources: FailedResources | null;
}

export interface ResponseFacts {
  status: number;
  statusText?: string;
  url: string;
  ip?: string;
  port?: number;
}

function headerText(value: string): string {
  return value.replace(/[^\x20-\x7e]/g, '').slice(0, MAX_HEADER_VALUE_LENGTH);
}

/** The response headers that tell a caller how the target site answered. */
export function describeResponse(facts: ResponseFacts): Headers {
  const headers: Headers = {
    'X-Response-Code': facts.status,
    'X-Response-Status': headerText(facts.statusText || (STATUS_CODES[facts.status] ?? '')),
    'X-Response-URL': headerText(facts.url),
  };
  if (facts.ip) headers['X-Response-IP'] = headerText(facts.ip);
  if (facts.port) headers['X-Response-Port'] = facts.port;
  return headers;
}

type PageSource = { url: string; html?: undefined } | { url?: undefined; html: string };

function pageSource(body: PageBody): PageSource {
  if (body.url !== undefined && body.html !== undefined) throw new BadRequest('Send either "url" or "html", not both.');
  if (body.url !== undefined) return { url: body.url };
  if (body.html === undefined) throw new BadRequest('One of "url" or "html" is required.');
  if (body.gotoOptions?.referer !== undefined || body.gotoOptions?.referrerPolicy !== undefined) {
    throw new BadRequest('gotoOptions.referer and gotoOptions.referrerPolicy only apply to "url", not to "html".');
  }
  return { html: body.html };
}

/** A cookie needs a site; one given without any belongs to the page being opened. */
function cookiesFor(body: PageBody, source: PageSource): CookieParam[] {
  return (body.cookies ?? []).map((cookie, index) => {
    if (cookie.url !== undefined || cookie.domain !== undefined) return cookie;
    if (source.url === undefined) {
      throw new BadRequest(`cookies[${index}] needs a "url" or a "domain" when the page comes from "html".`);
    }
    return { ...cookie, url: source.url };
  });
}

/** The browser looks for a site icon on its own; a site without one has not failed to load anything. */
function isIconProbe(request: HTTPRequest): boolean {
  return request.resourceType() === 'other' && URL.parse(request.url())?.pathname === '/favicon.ico';
}

function countFailedResources(page: Page, settled: WeakSet<HTTPRequest>): FailedResources {
  const counts: FailedResources = { stylesheets: 0, total: 0 };
  const record = (request: HTTPRequest): void => {
    if (settled.has(request) || request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
    if (isIconProbe(request)) return;
    counts.total += 1;
    if (request.resourceType() === 'stylesheet') counts.stylesheets += 1;
  };
  page.on('requestfailed', (request) => {
    // The browser cancels requests it no longer needs; that says nothing about the resource.
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') record(request);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) record(response.request());
  });
  return counts;
}

async function applySettings(page: Page, body: PageBody, cookies: CookieParam[], signal: AbortSignal): Promise<void> {
  const set = (what: string, action: () => Promise<unknown>): Promise<unknown> =>
    attempt(signal, what, action, 'request');
  const { authenticate, setExtraHTTPHeaders, userAgent, viewport, emulateMediaType, setJavaScriptEnabled } = body;

  if (authenticate) await set('Setting the credentials', () => page.authenticate(authenticate));
  if (setExtraHTTPHeaders) await set('Setting the extra headers', () => page.setExtraHTTPHeaders(setExtraHTTPHeaders));
  if (userAgent !== undefined) {
    const options = typeof userAgent === 'string' ? { userAgent } : userAgent;
    await set('Setting the user agent', () => page.setUserAgent(options));
  }
  if (viewport !== undefined) await set('Setting the viewport', () => page.setViewport(viewport));
  if (emulateMediaType !== undefined) {
    await set('Setting the media type', () => page.emulateMediaType(emulateMediaType));
  }
  if (setJavaScriptEnabled !== undefined) {
    await set('Switching JavaScript', () => page.setJavaScriptEnabled(setJavaScriptEnabled));
  }
  if (cookies.length > 0) await set('Setting the cookies', () => page.setCookie(...cookies));
}

/** Runs in the page: remembers that an event fired, however early. */
function recordEvent(key: string, name: string): void {
  addEventListener(
    name,
    () => {
      (globalThis as unknown as Record<string, unknown>)[key] = true;
    },
    { once: true, capture: true },
  );
}

/** Runs in the page: settles once the event has fired, including before this was called. */
function eventSeen(key: string, name: string): Promise<true> {
  return new Promise<true>((resolve) => {
    if ((globalThis as unknown as Record<string, unknown>)[key] === true) resolve(true);
    else addEventListener(name, () => resolve(true), { once: true, capture: true });
  });
}

async function navigate(
  page: Page,
  source: PageSource,
  body: PageBody,
  policy: RequestPolicy,
  signal: AbortSignal,
): Promise<HTTPResponse | null> {
  const { timeout, waitUntil, referer, referrerPolicy } = body.gotoOptions ?? {};
  try {
    if (source.html !== undefined) {
      // Assigned content only reports document events; a quiet network has to be waited for apart from it.
      const events = [waitUntil ?? []].flat();
      const documentEvents = events.filter((event) => event === 'load' || event === 'domcontentloaded');
      await page.setContent(source.html, {
        timeout,
        signal,
        ...(documentEvents.length > 0 ? { waitUntil: documentEvents } : {}),
      });
      const openRequests = events.includes('networkidle0') ? 0 : events.includes('networkidle2') ? 2 : null;
      if (openRequests !== null) await page.waitForNetworkIdle({ concurrency: openRequests, timeout, signal });
      return null;
    }
    return await page.goto(source.url, { timeout, waitUntil, referer, referrerPolicy, signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (!isBrowserError(error)) throw error;
    const detail = errorDetail(error);
    if (detail.includes('net::ERR_ABORTED')) throw new NotAPage();
    if (detail.includes('net::ERR_BLOCKED_BY_CLIENT') && policy.blockedUrls.length > 0) {
      throw new Forbidden('The page led to a destination that is not allowed.');
    }
    if (body.bestAttempt) {
      if (error instanceof TimeoutError) await abandonPendingNavigation(page);
      return null;
    }
    if (error instanceof TimeoutError) throw new RequestTimeout(`The page did not finish loading in time: ${detail}`);
    if (detail.includes('net::ERR_INVALID_AUTH_CREDENTIALS')) {
      throw new BadRequest('The site asked for HTTP authentication; send the credentials in "authenticate".');
    }
    throw new ServerError(`The page could not be loaded: ${detail}`);
  }
}

/**
 * Cancels a navigation that timed out before any document arrived. Left pending, it would hold up
 * every later step on the page and then discard the page those steps ran in.
 */
async function abandonPendingNavigation(page: Page): Promise<void> {
  if (page.url() !== 'about:blank') return;
  const session = await page.createCDPSession();
  try {
    await session.send('Page.stopLoading');
  } finally {
    await session.detach().catch(() => undefined);
  }
}

function waitFailure(error: unknown, what: string): unknown {
  if (error instanceof HttpError || !isBrowserError(error)) return error;
  if (error instanceof TimeoutError) return new RequestTimeout(`Timed out waiting for ${what}.`);
  return new ServerError(`Waiting for ${what} failed: ${errorDetail(error)}`);
}

/** Waits for an element the way every operation does, and reports a bad selector as a 400. */
export async function waitForSelector(
  page: Page,
  wait: WaitForSelectorBody,
  signal: AbortSignal,
): Promise<ElementHandle | null> {
  const { selector, hidden, visible, timeout } = wait;
  try {
    await assertValidSelector(page, selector);
    return await page.waitForSelector(selector, { hidden, visible, timeout, signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw waitFailure(error, `the selector "${selector}"`);
  }
}

/**
 * The driver's wait treats a selector that cannot be parsed like one that matches nothing yet and
 * keeps waiting until its timeout. A plain query fails at once, which tells the two apart.
 */
async function assertValidSelector(page: Page, selector: string): Promise<void> {
  try {
    await (await page.$(selector))?.dispose();
  } catch (error) {
    if (isBrowserError(error) && /not a valid selector|SyntaxError/i.test(error.message)) {
      throw new BadRequest(`"${selector}" is not a valid selector.`);
    }
    // Anything else, such as a page that is still navigating, is for the wait itself to deal with.
  }
}

async function waitForFunction(page: Page, wait: WaitForFunctionBody, signal: AbortSignal): Promise<void> {
  // The text is the caller's own script and runs in the page. It may be an expression or a
  // function; a function is called, so both forms wait for a truthy result.
  const expression = `(async () => { const candidate = (${wait.fn}\n); return typeof candidate === 'function' ? candidate() : candidate; })()`;
  try {
    await page.waitForFunction(expression, { polling: wait.polling, timeout: wait.timeout, signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (error instanceof TimeoutError) throw new RequestTimeout('Timed out waiting for waitForFunction.fn.');
    if (isBrowserError(error)) throw new BadRequest(`waitForFunction.fn failed in the page: ${errorDetail(error)}`);
    throw error;
  }
}

async function waitForEvent(page: Page, key: string, wait: WaitForEventBody, signal: AbortSignal): Promise<void> {
  const timeout = wait.timeout ?? DEFAULT_EVENT_WAIT_MS;
  const what = `the "${wait.event}" event`;
  try {
    const seen = page.evaluate(eventSeen, key, wait.event);
    // A timeout of 0 means no limit of its own; the session time limit still applies.
    const fired = timeout === 0 ? await seen : await within(seen, timeout);
    if (!fired) {
      seen.catch(() => undefined);
      throw new RequestTimeout(`Timed out after ${timeout} ms waiting for ${what}.`);
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw waitFailure(error, what);
  }
}

/** A failed wait that `bestAttempt` may overlook: anything but a mistake in the request itself. */
function isTolerable(error: unknown): boolean {
  return error instanceof HttpError && error.status !== 400;
}

async function runWaits(page: Page, body: PageBody, eventKey: string, signal: AbortSignal): Promise<void> {
  const {
    waitForTimeout,
    waitForSelector: selectorWait,
    waitForFunction: functionWait,
    waitForEvent: eventWait,
  } = body;
  const waits: Array<() => Promise<unknown>> = [];
  if (waitForTimeout !== undefined) waits.push(() => sleep(waitForTimeout, signal));
  if (selectorWait) waits.push(() => waitForSelector(page, selectorWait, signal));
  if (functionWait) waits.push(() => waitForFunction(page, functionWait, signal));
  if (eventWait) waits.push(() => waitForEvent(page, eventKey, eventWait, signal));

  // The conditions are independent, so they are awaited together and the slowest one sets the pace.
  await allHandled(
    waits.map(async (wait) => {
      try {
        await wait();
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!(body.bestAttempt && isTolerable(error))) throw error;
      }
    }),
  );
}

/**
 * The one way a REST operation gets a page: checks the destination, launches the browser, opens a
 * page behind a request policy, applies every shared body field, loads the URL or HTML, waits as
 * asked, and hands the result to `work`. The browser is closed when `work` settles.
 */
export async function withPreparedPage<T>(
  request: RestRequest<unknown>,
  body: PageBody,
  options: PrepareOptions,
  work: (prepared: PreparedPage) => Promise<T>,
): Promise<T> {
  const { ctx, launch } = request;
  const { services, signal } = ctx;

  const source = pageSource(body);
  if (source.url !== undefined) await services.urlGuard.assertNavigable(source.url);
  const requestRules = buildRequestRules(body);
  const cookies = cookiesFor(body, source);

  return withRestBrowser(request, ({ browser, managed }) =>
    attempt(signal, 'Driving the browser', async () => {
      const page = await browser.newPage();
      const policy = new RequestPolicy(services.urlGuard);
      for (const rule of requestRules.rules) policy.add(rule);
      await policy.attach(page);
      const failedResources = launch.blockAds ? null : countFailedResources(page, requestRules.settled);
      await options.onPage?.(page);
      await applySettings(page, body, cookies, signal);

      const eventKey = `__event_${randomBytes(8).toString('hex')}`;
      const eventName = body.waitForEvent?.event;
      // Registered before the load so an event the page fires while loading is not missed.
      if (eventName !== undefined) await page.evaluateOnNewDocument(recordEvent, eventKey, eventName);

      const response = await navigate(page, source, body, policy, signal);
      // Inline HTML is written into the existing document, which the registration above never sees.
      if (eventName !== undefined && source.html !== undefined) await page.evaluate(recordEvent, eventKey, eventName);

      for (const tag of body.addScriptTag ?? []) await attempt(signal, 'Adding a script', () => page.addScriptTag(tag));
      for (const tag of body.addStyleTag ?? []) await attempt(signal, 'Adding a style', () => page.addStyleTag(tag));
      if (options.hideConsentBanners) {
        await attempt(signal, 'Hiding consent banners', () => page.addStyleTag({ content: CONSENT_BANNER_CSS }));
      }
      await runWaits(page, body, eventKey, signal);
      requestRules.assertUsable();

      const remote = response?.remoteAddress();
      const responseHeaders = response
        ? describeResponse({
            status: response.status(),
            statusText: response.statusText(),
            url: response.url(),
            ...(remote?.ip ? { ip: remote.ip } : {}),
            ...(remote?.port ? { port: remote.port } : {}),
          })
        : {};
      const result = await work({ page, browser, managed, response, responseHeaders, failedResources });
      requestRules.assertUsable();
      return result;
    }),
  );
}
