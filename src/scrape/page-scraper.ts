import type { HTTPResponse } from 'puppeteer-core';
import { parseLaunchQuery, type LaunchOptions } from '../browsers/launch-options.ts';
import { withPuppeteerBrowser } from '../browsers/puppeteer-session.ts';
import type { Config } from '../config.ts';
import type { AppServices } from '../core/services.ts';
import { errorMessage, Forbidden, HttpError, RequestTimeout, TooManyRequests } from '../errors.ts';
import { guardedFetch, type GuardedResponse } from '../net/guarded-fetch.ts';
import { RequestPolicy } from '../net/request-policy.ts';
import { sleep, throwIfAborted, type BrowserRunner } from './browser-slots.ts';
import {
  cleanContent,
  imagesOf,
  linksOf,
  looksUnrendered,
  metadataOf,
  parseDocument,
  textOf,
  toMarkdown,
  type ContentOptions,
  type PageLink,
  type PageMetadata,
} from './html.ts';
import { askLanguageModel, type ModelPlan } from './language-model.ts';
import { LIMITS } from './limits.ts';
import type { ScreenshotSettings } from './options.ts';

export const PAGE_FORMATS = ['markdown', 'html', 'rawHtml', 'rawText', 'links', 'images', 'screenshot', 'pdf'] as const;
export type PageFormat = (typeof PAGE_FORMATS)[number];

export type Strategy = 'http-fetch' | 'browser';

export type FailureReason =
  | 'not_found'
  | 'host_not_found'
  | 'too_large'
  | 'http_error'
  | 'challenge_detected'
  | 'too_many_redirects'
  | 'timeout'
  | 'network_error'
  | 'unknown';

/** How a page is to be collected. Plain data, so a job can store it. */
export interface PageOptions {
  /** The formats that are read from the page itself. */
  formats: PageFormat[];
  /** What to ask a language model about the page's text; null for nothing. */
  model: ModelPlan | null;
  content: ContentOptions;
  /** Extra request headers, lower-cased and already filtered. */
  headers: Record<string, string>;
  /** Pause after the page has loaded. Any pause needs the browser. */
  waitForMs: number;
  /** Time allowed for one page: both attempts, and the language model after them. */
  timeoutMs: number;
  screenshot: ScreenshotSettings;
  blockAds: boolean;
  /** Saved browser profile to load; needs the browser. */
  profile: string | null;
}

export interface PageRequest extends PageOptions {
  url: string;
}

export interface PageResult {
  ok: boolean;
  /** True when the URL guard refused the address, or one it led to. */
  blocked: boolean;
  url: string;
  /** The address the content came from, after redirects. */
  finalUrl: string;
  statusCode: number | null;
  contentType: string | null;
  headers: Record<string, string>;
  strategy: Strategy;
  attempted: Strategy[];
  message: string | null;
  failureReason: FailureReason | null;
  retryable: boolean | null;
  kind: 'html' | 'json' | 'text' | null;
  /** Cleaned HTML for HTML pages; the body text for JSON and plain-text targets. */
  html: string | null;
  markdown: string | null;
  rawText: string | null;
  rawHtml: string | null;
  /** Always filled for HTML pages, whether or not the format was requested: crawling needs them. */
  links: PageLink[];
  images: string[];
  screenshot: string | null;
  pdf: string | null;
  /** Data a language model extracted from the page's text: an object or an array, or null. */
  json: unknown;
  summary: string | null;
  metadata: PageMetadata;
  warning: string | null;
}

export interface ScrapeDeps {
  services: AppServices;
  runBrowser: BrowserRunner;
  /** Shown as the origin of the browser in session listings. */
  routePath: string;
  /**
   * True to ask a language model for both of its formats at the same time, which suits a caller
   * who is waiting. Otherwise one follows the other, so a job never has more model calls open
   * than it has pages in progress.
   */
  modelCallsTogether?: boolean;
}

const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
/** Statuses that sites commonly send to clients they take for robots; a real browser may fare better. */
const POSSIBLY_GATED = new Set([401, 403, 429, 503]);
const CHALLENGE_HINT = /captcha|verify (?:that )?you are (?:a )?human|just a moment|attention required|access denied/i;
const NETWORK_SETTLE_MS = 3000;

/** The one place that turns web-collection settings into browser launch options. */
export function launchOptionsFor(config: Config, options: Pick<PageOptions, 'blockAds' | 'profile'>): LaunchOptions {
  const query = new URLSearchParams();
  if (options.blockAds) query.set('blockAds', 'true');
  if (options.profile !== null) query.set('profile', options.profile);
  return parseLaunchQuery(query, { kind: 'chromium', protocol: 'cdp', dataDir: config.dataDir });
}

function userAgent(services: AppServices): string {
  return `Mozilla/5.0 (compatible; Tabdock/${services.version})`;
}

/** Request headers for the module's own HTTP requests (robots.txt, sitemaps, pages). */
export function fetchHeaders(services: AppServices, extra: Record<string, string> = {}): Record<string, string> {
  return { 'user-agent': userAgent(services), accept: ACCEPT, ...extra };
}

function blank(request: PageRequest, strategy: Strategy): PageResult {
  return {
    ok: false,
    blocked: false,
    url: request.url,
    finalUrl: request.url,
    statusCode: null,
    contentType: null,
    headers: {},
    strategy,
    attempted: [],
    message: null,
    failureReason: null,
    retryable: null,
    kind: null,
    html: null,
    markdown: null,
    rawText: null,
    rawHtml: null,
    links: [],
    images: [],
    screenshot: null,
    pdf: null,
    json: null,
    summary: null,
    metadata: { title: null, description: null, language: null },
    warning: null,
  };
}

function failure(
  request: PageRequest,
  strategy: Strategy,
  reason: FailureReason,
  message: string,
  extra: Partial<PageResult> = {},
): PageResult {
  const status = extra.statusCode ?? null;
  const retryable =
    reason === 'timeout' ||
    reason === 'network_error' ||
    (reason === 'http_error' && status !== null && (status >= 500 || status === 429));
  return { ...blank(request, strategy), failureReason: reason, message, retryable, ...extra };
}

function blockedResult(request: PageRequest, strategy: Strategy, reason: string | undefined): PageResult {
  return failure(request, strategy, 'unknown', `The URL is not allowed: ${reason ?? 'the destination is blocked.'}`, {
    blocked: true,
    retryable: false,
  });
}

function statusFailure(
  request: PageRequest,
  strategy: Strategy,
  status: number,
  extra: Partial<PageResult>,
  looksGated = false,
): PageResult {
  if (status === 404 || status === 410) {
    return failure(request, strategy, 'not_found', `The page answered with HTTP ${status}.`, extra);
  }
  if (looksGated) {
    return failure(request, strategy, 'challenge_detected', `The site answered HTTP ${status} with a challenge page.`, {
      ...extra,
      retryable: false,
    });
  }
  return failure(request, strategy, 'http_error', `The page answered with HTTP ${status}.`, extra);
}

function htmlOutputs(
  request: PageRequest,
  html: string,
  finalUrl: string,
  document: Document = parseDocument(html),
): Partial<PageResult> {
  const wants = new Set<PageFormat>(request.formats);
  const metadata = metadataOf(document);
  const links = linksOf(document, finalUrl);
  const images = wants.has('images') ? imagesOf(document, finalUrl) : [];
  const outputs: Partial<PageResult> = {
    kind: 'html',
    metadata,
    links,
    images,
    rawHtml: wants.has('rawHtml') ? html : null,
  };
  if (!wants.has('html') && !wants.has('markdown') && !wants.has('rawText')) return outputs;

  // Cleaning rewrites the document, which is why links, images and metadata were read first.
  const cleaned = cleanContent(document, finalUrl, request.content);
  if (wants.has('html')) outputs.html = cleaned.html;
  if (wants.has('rawText')) outputs.rawText = textOf(cleaned.root);
  if (wants.has('markdown')) {
    try {
      outputs.markdown = toMarkdown(cleaned.html);
    } catch {
      outputs.markdown = textOf(cleaned.root);
      outputs.warning = 'The page could not be converted to Markdown; its plain text is used instead.';
    }
  }
  return outputs;
}

function textOutputs(request: PageRequest, text: string, kind: 'json' | 'text'): Partial<PageResult> {
  const wants = new Set<PageFormat>(request.formats);
  return {
    kind,
    html: wants.has('html') ? text : null,
    markdown: wants.has('markdown') ? text : null,
    rawText: wants.has('rawText') ? text : null,
    rawHtml: wants.has('rawHtml') ? text : null,
  };
}

function classify(contentType: string | null, body: Buffer): 'html' | 'json' | 'text' | 'binary' {
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (type === 'application/json' || type.endsWith('+json')) return 'json';
  if (type.startsWith('text/') || type === 'application/xml' || type.endsWith('+xml')) return 'text';
  if (type === '' || type === 'application/octet-stream') {
    const head = body.subarray(0, 512).toString('latin1').trimStart().toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html') ? 'html' : 'binary';
  }
  return 'binary';
}

function decode(body: Buffer, contentType: string | null): string {
  const label = /charset\s*=\s*"?([\w-]+)/i.exec(contentType ?? '')?.[1];
  if (label) {
    try {
      return new TextDecoder(label).decode(body);
    } catch {
      // An unknown charset label: fall through to UTF-8.
    }
  }
  return new TextDecoder('utf-8').decode(body);
}

/** `usable` builds the HTTP result for when the browser cannot do better; null when HTTP gave nothing usable. */
type HttpAttempt = { next: 'done'; result: PageResult } | { next: 'browser'; usable: (() => PageResult) | null };

async function fetchOverHttp(deps: ScrapeDeps, request: PageRequest, signal: AbortSignal): Promise<HttpAttempt> {
  const { services } = deps;
  let response: GuardedResponse;
  try {
    response = await guardedFetch(services.urlGuard, request.url, {
      headers: fetchHeaders(services, request.headers),
      timeoutMs: Math.min(LIMITS.httpAttemptMaxMs, Math.max(1000, Math.floor(request.timeoutMs / 2))),
      maxBytes: LIMITS.maxDocumentBytes,
      signal,
    });
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof Forbidden)
      return { next: 'done', result: blockedResult(request, 'http-fetch', error.message) };
    if (error instanceof HttpError) return { next: 'browser', usable: null };
    throw error;
  }

  const contentType = response.headers.get('content-type');
  const base: Partial<PageResult> = {
    finalUrl: response.url,
    statusCode: response.status,
    contentType,
    headers: Object.fromEntries(response.headers.entries()),
  };
  const done = (result: PageResult): HttpAttempt => ({ next: 'done', result });

  if (POSSIBLY_GATED.has(response.status)) return { next: 'browser', usable: null };
  if (response.status < 200 || response.status > 299) {
    return done(statusFailure(request, 'http-fetch', response.status, base));
  }
  if (response.truncated) {
    return done(
      failure(request, 'http-fetch', 'too_large', `The page is larger than ${LIMITS.maxDocumentBytes} bytes.`, base),
    );
  }

  const kind = classify(contentType, response.body);
  if (kind === 'binary') {
    return done(
      failure(
        request,
        'http-fetch',
        'unknown',
        `Content of type "${contentType ?? 'unknown'}" cannot be converted to text by this server.`,
        { ...base, retryable: false },
      ),
    );
  }

  const text = decode(response.body, contentType);
  if (kind !== 'html') {
    return done({ ...blank(request, 'http-fetch'), ...base, ok: true, ...textOutputs(request, text, kind) });
  }

  const document = parseDocument(text);
  // Building the outputs consumes the document, so it happens at most once, and only when needed.
  const build = (): PageResult => ({
    ...blank(request, 'http-fetch'),
    ...base,
    ok: true,
    ...htmlOutputs(request, text, response.url, document),
  });
  return looksUnrendered(document) ? { next: 'browser', usable: build } : done(build());
}

/** Where a page stands against its time limit. Waiting for a free browser slot is not held against it. */
interface PageClock {
  readonly startedAt: number;
  waitedMs: number;
}

interface Capture {
  html: string;
  finalUrl: string;
  status: number | null;
  headers: Record<string, string>;
  screenshot: string | null;
  pdf: string | null;
}

type BrowserOutcome = { captured: Capture } | { failed: PageResult };

function navigationFailure(request: PageRequest, error: unknown, policy: RequestPolicy): PageResult {
  const message = errorMessage(error);
  if (message.includes('ERR_BLOCKED_BY_CLIENT') && policy.blockedUrls.length > 0) {
    return blockedResult(request, 'browser', 'the page leads to a blocked destination.');
  }
  if (message.includes('ERR_NAME_NOT_RESOLVED')) {
    return failure(request, 'browser', 'host_not_found', 'The host name could not be resolved.');
  }
  if (message.includes('ERR_TOO_MANY_REDIRECTS')) {
    return failure(request, 'browser', 'too_many_redirects', 'The page redirects in a loop.');
  }
  if ((error as Error | null)?.name === 'TimeoutError') {
    return failure(request, 'browser', 'timeout', 'The page did not finish loading in time.');
  }
  if (message.includes('ERR_ABORTED')) {
    return failure(request, 'browser', 'unknown', 'The URL did not load as a page; it may be a file download.', {
      retryable: false,
    });
  }
  const code = /net::(ERR_[A-Z_]+)/.exec(message)?.[1];
  if (code) return failure(request, 'browser', 'network_error', `The browser could not load the page (${code}).`);
  return failure(request, 'browser', 'unknown', 'The browser could not load the page.', { retryable: true });
}

async function renderInBrowser(
  deps: ScrapeDeps,
  request: PageRequest,
  signal: AbortSignal,
  budgetMs: number,
  clock: PageClock,
): Promise<PageResult> {
  const { services } = deps;
  const launch = launchOptionsFor(services.config, request);
  const wants = new Set<PageFormat>(request.formats);

  const askedAt = Date.now();
  const unit = (unitSignal: AbortSignal): Promise<BrowserOutcome> => {
    // Counted from the moment the unit may run, so starting the browser uses up part of the time.
    const deadline = Date.now() + budgetMs;
    clock.waitedMs = Date.now() - askedAt;
    return withPuppeteerBrowser(
      services.browsers,
      launch,
      { routePath: deps.routePath, initialConnectUrl: deps.routePath },
      async ({ browser }) => {
        const page = await browser.newPage();
        const policy = new RequestPolicy(services.urlGuard);
        await policy.attach(page);
        if (request.screenshot.viewport) await page.setViewport(request.screenshot.viewport);
        if (Object.keys(request.headers).length > 0) await page.setExtraHTTPHeaders(request.headers);

        let response: HTTPResponse | null;
        try {
          const navigationMs = Math.max(1000, deadline - Date.now() - request.waitForMs - 1000);
          response = await page.goto(request.url, { waitUntil: 'load', timeout: navigationMs });
        } catch (error) {
          throwIfAborted(unitSignal);
          return { failed: navigationFailure(request, error, policy) };
        }
        // Script-built pages keep fetching after `load`; give them a moment, but never insist.
        const settleMs = Math.min(NETWORK_SETTLE_MS, Math.max(0, deadline - Date.now() - request.waitForMs - 500));
        if (settleMs > 0) await page.waitForNetworkIdle({ idleTime: 500, timeout: settleMs }).catch(() => undefined);
        throwIfAborted(unitSignal);
        if (request.waitForMs > 0) await sleep(request.waitForMs, unitSignal);

        const html = await page.content();
        const screenshot = wants.has('screenshot')
          ? await page.screenshot({
              encoding: 'base64',
              fullPage: request.screenshot.fullPage,
              type: request.screenshot.type,
              ...(request.screenshot.quality === null ? {} : { quality: request.screenshot.quality }),
            })
          : null;
        const pdf = wants.has('pdf') ? Buffer.from(await page.pdf({ printBackground: true })).toString('base64') : null;
        return {
          captured: {
            html,
            finalUrl: page.url(),
            status: response?.status() ?? null,
            headers: response?.headers() ?? {},
            screenshot,
            pdf,
          },
        };
      },
      { signal: unitSignal },
    );
  };

  let outcome: BrowserOutcome;
  try {
    outcome = await deps.runBrowser(unit, { signal, timeoutMs: budgetMs });
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof RequestTimeout) {
      return failure(request, 'browser', 'timeout', 'The page did not finish loading in time.');
    }
    if (error instanceof TooManyRequests) {
      return failure(request, 'browser', 'unknown', 'The server had no free browser slot for this page.', {
        retryable: true,
      });
    }
    // Launch refusals (for example an unavailable profile) explain themselves; anything else is logged.
    if (error instanceof HttpError) return failure(request, 'browser', 'unknown', error.message, { retryable: false });
    services.logger.warn('A browser scrape failed unexpectedly', { error });
    return failure(request, 'browser', 'unknown', 'The browser could not process the page.', { retryable: true });
  }
  if ('failed' in outcome) return outcome.failed;

  const { captured } = outcome;
  const base: Partial<PageResult> = {
    finalUrl: captured.finalUrl,
    statusCode: captured.status,
    contentType: captured.headers['content-type'] ?? null,
    headers: captured.headers,
  };
  if (Buffer.byteLength(captured.html) > LIMITS.maxDocumentBytes) {
    return failure(request, 'browser', 'too_large', `The page is larger than ${LIMITS.maxDocumentBytes} bytes.`, base);
  }
  const status = captured.status;
  if (status !== null && (status < 200 || status > 299)) {
    const document = parseDocument(captured.html);
    const gated = POSSIBLY_GATED.has(status) && CHALLENGE_HINT.test(textOf(document.documentElement).slice(0, 2000));
    return statusFailure(request, 'browser', status, { ...base, metadata: metadataOf(document) }, gated);
  }
  return {
    ...blank(request, 'browser'),
    ...base,
    ok: true,
    screenshot: captured.screenshot,
    pdf: captured.pdf,
    ...htmlOutputs(request, captured.html, captured.finalUrl),
  };
}

function needsBrowser(request: PageRequest): boolean {
  return (
    request.formats.includes('screenshot') ||
    request.formats.includes('pdf') ||
    request.waitForMs > 0 ||
    request.profile !== null
  );
}

/**
 * Reads one page. A plain HTTP request is tried first; the browser takes over when the answer looks
 * blocked, empty or script-rendered, or when the request needs a browser anyway.
 */
async function collectPage(
  deps: ScrapeDeps,
  request: PageRequest,
  signal: AbortSignal,
  clock: PageClock,
): Promise<PageResult> {
  const verdict = await deps.services.urlGuard.check(request.url);
  if (!verdict.allowed) return blockedResult(request, 'http-fetch', verdict.reason);

  const attempted: Strategy[] = [];
  let usable: (() => PageResult) | null = null;
  if (!needsBrowser(request)) {
    attempted.push('http-fetch');
    const attempt = await fetchOverHttp(deps, request, signal);
    if (attempt.next === 'done') return { ...attempt.result, attempted };
    usable = attempt.usable;
  }

  attempted.push('browser');
  const budgetMs = Math.max(1000, request.timeoutMs - (Date.now() - clock.startedAt));
  const rendered = await renderInBrowser(deps, request, signal, budgetMs, clock);
  if (rendered.ok || rendered.blocked || !usable) return { ...rendered, attempted };

  const fallback = usable();
  const note = `The page looked script-rendered, but rendering it in a browser failed (${rendered.message ?? 'unknown error'}); this is the unrendered HTML.`;
  return { ...fallback, attempted, warning: joinWarnings([fallback.warning, note]) };
}

function joinWarnings(warnings: ReadonlyArray<string | null>): string | null {
  const given = warnings.filter((warning) => warning !== null);
  return given.length > 0 ? given.join(' ') : null;
}

/**
 * Collects one page: URL in, the requested formats out. The page is read first and its browser, if
 * one was needed, is closed; only then is a language model asked for the formats it produces.
 * Expected failures come back as a result with `ok: false`, and a model-backed format that cannot
 * be produced as a null field with a warning; only an abort of `signal` makes this throw.
 */
export async function scrapePage(deps: ScrapeDeps, request: PageRequest, signal: AbortSignal): Promise<PageResult> {
  throwIfAborted(signal);
  const clock: PageClock = { startedAt: Date.now(), waitedMs: 0 };
  const plan = request.model;
  if (plan === null) return collectPage(deps, request, signal, clock);

  // The model reads what the "markdown" format returns, so that text is made whether or not it was asked for.
  const wantsMarkdown = request.formats.includes('markdown');
  const page = await collectPage(
    deps,
    wantsMarkdown ? request : { ...request, formats: [...request.formats, 'markdown'] },
    signal,
    clock,
  );
  if (!page.ok) return page;

  const answers = await askLanguageModel(
    deps.services.llm,
    plan,
    { text: page.markdown, sourceUrl: page.finalUrl },
    {
      signal,
      deadline: clock.startedAt + clock.waitedMs + request.timeoutMs,
      together: deps.modelCallsTogether ?? false,
      logger: deps.services.logger,
    },
  );
  return {
    ...page,
    markdown: wantsMarkdown ? page.markdown : null,
    json: answers.json,
    summary: answers.summary,
    warning: joinWarnings([page.warning, ...answers.warnings]),
  };
}
