import { parseJson, sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest, isAbortError, NotImplemented } from '../errors.ts';
import { createInlineRunner, throwIfAborted, type BrowserRunner } from './browser-slots.ts';
import { LIMITS } from './limits.ts';
import {
  contentOptions,
  PROXY_SCHEMA,
  refuseProxy,
  screenshotSettings,
  SELECTOR_LIST_SCHEMA,
  type ContentInput,
} from './options.ts';
import { scrapePage, type PageFormat, type PageOptions } from './page-scraper.ts';
import { assertQuery, errorDocument, jsonErrors, sessionBudgetMs } from './respond.ts';
import { parseHttpUrl } from './urls.ts';

type Source = 'web' | 'news' | 'images';
type UpstreamErrorCode = 'upstream_unavailable' | 'upstream_timeout';

interface SearchBody {
  query: string;
  limit?: number;
  lang?: string;
  location?: string;
  country?: string;
  proxy?: string;
  tbs?: string;
  categories?: string[];
  sources?: Source[];
  timeout?: number;
  scrapeOptions?: ContentInput & {
    formats: PageFormat[];
    stripNonContentTags?: boolean;
    removeBase64Images?: boolean;
  };
}

interface ProviderAnswer {
  results: Array<Record<string, unknown>>;
  unresponsive: Array<{ engine: string; reason: string }>;
  failure: { code: UpstreamErrorCode; message: string } | null;
}

/** A result as returned to the caller; the optional fields depend on the source and on scraping. */
type SearchResult = Record<string, unknown> & { url: string; position: number };

/** Category names of the SearXNG-compatible provider interface for each result source. */
const PROVIDER_CATEGORY: Record<Source, string> = { web: 'general', news: 'news', images: 'images' };
const TIME_RANGE: Record<string, string> = {
  day: 'day',
  week: 'week',
  month: 'month',
  year: 'year',
  'qdr:d': 'day',
  'qdr:w': 'week',
  'qdr:m': 'month',
  'qdr:y': 'year',
};
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{2})?$/;
/** Time allowed when neither the request nor the server sets a limit. */
const DEFAULT_SEARCH_MS = 60_000;
const MIN_PAGE_MS = 2000;

const BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: { type: 'string', description: `Up to ${LIMITS.searchMaxQueryLength} characters.` },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: LIMITS.searchMaxResults,
      description: `Results per source. Default ${LIMITS.searchDefaultResults}.`,
    },
    lang: { type: 'string', maxLength: 16, description: 'Language code such as "en" or "en-GB", or "auto".' },
    location: { type: 'string', maxLength: 200, description: 'A place name added to the search words.' },
    country: { type: 'string', pattern: '^[A-Za-z]{2}$' },
    proxy: PROXY_SCHEMA,
    tbs: { enum: Object.keys(TIME_RANGE) },
    categories: {
      type: 'array',
      items: { enum: ['github', 'research', 'pdf'] },
      description: 'Only an empty list is accepted.',
    },
    sources: {
      type: 'array',
      minItems: 1,
      items: { enum: ['web', 'news', 'images'] },
      description: 'Default ["web"].',
    },
    timeout: { type: 'number', exclusiveMinimum: 0 },
    scrapeOptions: {
      type: 'object',
      additionalProperties: false,
      required: ['formats'],
      description: 'When present, every web and news result is also collected.',
      properties: {
        formats: { type: 'array', minItems: 1, items: { enum: ['markdown', 'html', 'links', 'screenshot'] } },
        stripNonContentTags: { type: 'boolean' },
        onlyMainContent: { type: 'boolean', description: 'Default false.' },
        removeBase64Images: { type: 'boolean' },
        includeTags: SELECTOR_LIST_SCHEMA,
        excludeTags: SELECTOR_LIST_SCHEMA,
      },
    },
  },
};

const validate = compileValidator<SearchBody>(BODY_SCHEMA);

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function unresponsiveReason(detail: string): string {
  const lower = detail.toLowerCase();
  if (lower.includes('captcha')) return 'captcha';
  if (lower.includes('too many') || lower.includes('rate')) return 'rate_limited';
  if (lower.includes('timeout') || lower.includes('timed out')) return 'timeout';
  if (lower.includes('denied') || lower.includes('forbidden') || lower.includes('blocked')) return 'access_denied';
  return 'unknown';
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('The answer is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/**
 * Asks the operator's search provider. The provider address comes from the server configuration,
 * not from the caller, so it is requested directly; result URLs are only ever opened through the
 * page scraper and its URL guard.
 */
async function askProvider(
  base: string,
  params: Record<string, string>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ProviderAnswer> {
  const url = new URL(base);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const timeout = AbortSignal.timeout(timeoutMs);
  const failed = (code: UpstreamErrorCode, message: string): ProviderAnswer => ({
    results: [],
    unresponsive: [],
    failure: { code, message },
  });

  let document: unknown;
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    });
    if (response.status === 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new BadRequest('The search provider rejected this request as invalid. Check "query" and "lang".');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return failed('upstream_unavailable', `The search provider answered with HTTP ${response.status}.`);
    }
    document = JSON.parse((await readCapped(response, LIMITS.searchProviderMaxBytes)).toString('utf8'));
  } catch (error) {
    if (error instanceof BadRequest) throw error;
    throwIfAborted(signal);
    if (timeout.aborted || isAbortError(error))
      return failed('upstream_timeout', 'The search provider did not answer in time.');
    return failed('upstream_unavailable', 'The search provider could not be reached or sent an unreadable answer.');
  }

  const answer = (typeof document === 'object' && document !== null ? document : {}) as Record<string, unknown>;
  const results = Array.isArray(answer.results)
    ? answer.results.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      )
    : [];
  const unresponsive = (Array.isArray(answer.unresponsive_engines) ? answer.unresponsive_engines : [])
    .filter((entry): entry is unknown[] => Array.isArray(entry) && typeof entry[0] === 'string')
    .slice(0, 50)
    .map((entry) => ({ engine: text(entry[0]).slice(0, 100), reason: unresponsiveReason(text(entry[1])) }));
  return { results, unresponsive, failure: null };
}

function dimensions(resolution: unknown): { imageWidth?: number; imageHeight?: number } {
  const match = /^\s*(\d{1,6})\s*[x×]\s*(\d{1,6})\s*$/i.exec(text(resolution));
  return match ? { imageWidth: Number(match[1]), imageHeight: Number(match[2]) } : {};
}

/** Maps provider results onto the documented result shape, dropping entries without a usable URL. */
function shape(source: Source, results: ProviderAnswer['results'], limit: number): SearchResult[] {
  const shaped: SearchResult[] = [];
  for (const entry of results) {
    if (shaped.length >= limit) break;
    const url = parseHttpUrl(entry.url)?.href;
    if (!url) continue;
    const position = shaped.length + 1;
    const title = text(entry.title).slice(0, 500);
    if (source === 'images') {
      const imageUrl = parseHttpUrl(entry.img_src)?.href;
      shaped.push({ title, ...(imageUrl ? { imageUrl } : {}), ...dimensions(entry.resolution), url, position });
      continue;
    }
    const result: SearchResult = {
      title,
      url,
      description: text(entry.content).slice(0, LIMITS.metadataTextMax),
      position,
    };
    if (source === 'news') {
      const date = text(entry.publishedDate);
      const imageUrl = parseHttpUrl(entry.img_src)?.href ?? parseHttpUrl(entry.thumbnail)?.href;
      if (date !== '') result.date = date;
      if (imageUrl) result.imageUrl = imageUrl;
    }
    shaped.push(result);
  }
  return shaped;
}

async function forEachLimited<T>(
  items: readonly T[],
  parallelism: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let item = items[next++]; item !== undefined; item = items[next++]) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(parallelism, items.length) }, lane));
}

export function registerSearch(services: AppServices): void {
  const { config } = services;

  services.routes.addHttp({
    id: 'scrape.search',
    method: 'POST',
    paths: ['/search'],
    summary:
      'Search the web through the search provider the operator configured, optionally collecting each result page.',
    tag: 'Web collection',
    status: 'partial',
    notes:
      'Needs SEARCH_PROVIDER_URL, the base URL of a SearXNG-compatible JSON search API; without it the route ' +
      'answers 501. Not available: categories and proxy. Search failures answer 200 with success: false and an ' +
      'errorCode; errors are JSON.',
    session: true,
    bodySchema: BODY_SCHEMA,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token', 'timeout']);
      const provider = config.providers.searchProviderUrl;
      if (provider === null) {
        throw new NotImplemented(
          'Search is not configured on this server. The operator has to set SEARCH_PROVIDER_URL to the base URL of a SearXNG-compatible JSON search API.',
        );
      }
      const body = validate(parseJson(await ctx.body()));

      const query = body.query.trim();
      if (query === '') throw new BadRequest('"query" must contain something other than white space.');
      if (query.length > LIMITS.searchMaxQueryLength) {
        throw new BadRequest(`"query" must be at most ${LIMITS.searchMaxQueryLength} characters.`);
      }
      const lang = (body.lang ?? 'en').trim();
      if (lang !== '' && lang.toLowerCase() !== 'auto' && !LANGUAGE.test(lang)) {
        throw new BadRequest('"lang" must be a language code such as "en" or "en-GB", "auto", or empty.');
      }
      refuseProxy(body.proxy);
      if ((body.categories ?? []).length > 0) {
        throw new BadRequest('"categories" is not supported: the provider interface has no equivalent filter.');
      }
      const scrape = body.scrapeOptions;
      const content = scrape
        ? contentOptions(
            scrape,
            {
              onlyMainContent: false,
              stripNonContentTags: scrape.stripNonContentTags ?? false,
              removeBase64Images: scrape.removeBase64Images ?? false,
            },
            'scrapeOptions.',
          )
        : null;

      const limit = body.limit ?? LIMITS.searchDefaultResults;
      const sources = [...new Set<Source>(body.sources ?? ['web'])];
      const sessionMs = sessionBudgetMs(ctx);
      const budgetMs = Math.max(
        1000,
        Math.min(body.timeout ?? Infinity, sessionMs === null ? DEFAULT_SEARCH_MS : sessionMs - 1000),
      );
      const deadline = Date.now() + budgetMs;

      const params: Record<string, string> = {
        q: body.location?.trim() ? `${query} ${body.location.trim()}` : query,
        format: 'json',
      };
      if (lang.toLowerCase() === 'auto') params.language = 'auto';
      else if (lang !== '') {
        params.language = body.country && !lang.includes('-') ? `${lang}-${body.country.toUpperCase()}` : lang;
      }
      if (body.tbs) params.time_range = TIME_RANGE[body.tbs] ?? 'day';

      const answers = await Promise.all(
        sources.map((source) =>
          askProvider(
            provider,
            { ...params, categories: PROVIDER_CATEGORY[source] },
            ctx.signal,
            Math.min(LIMITS.searchProviderTimeoutMs, budgetMs),
          ),
        ),
      );
      const data: Partial<Record<Source, SearchResult[]>> = {};
      sources.forEach((source, index) => {
        data[source] = shape(source, answers[index]?.results ?? [], limit);
      });

      if (scrape && content) {
        const options: PageOptions = {
          formats: scrape.formats,
          model: null,
          content,
          headers: {},
          waitForMs: 0,
          timeoutMs: 0,
          screenshot: screenshotSettings(undefined, scrape.formats),
          blockAds: false,
          profile: null,
        };
        await collectPages(services, [...(data.web ?? []), ...(data.news ?? [])], options, {
          runBrowser: createInlineRunner(),
          signal: ctx.signal,
          deadline,
          routePath: ctx.path,
        });
      }

      const totalResults = sources.reduce((sum, source) => sum + (data[source]?.length ?? 0), 0);
      const failure = answers.find((answer) => answer.failure)?.failure ?? null;
      const unresponsiveEngines = answers.flatMap((answer) => answer.unresponsive);
      sendJson(ctx.res, 200, {
        success: totalResults > 0,
        data,
        totalResults,
        ...(failure
          ? { error: failure.message, errorCode: failure.code }
          : totalResults === 0
            ? { error: 'The search returned no results.', errorCode: 'no_results' }
            : {}),
        ...(unresponsiveEngines.length > 0 ? { unresponsiveEngines } : {}),
      });
    }),
  });
}

/** Collects every result page with the shared page scraper and writes the outputs onto the results. */
async function collectPages(
  services: AppServices,
  results: SearchResult[],
  options: PageOptions,
  run: { runBrowser: BrowserRunner; signal: AbortSignal; deadline: number; routePath: string },
): Promise<void> {
  const wants = new Set(options.formats);
  await forEachLimited(results, LIMITS.searchScrapeParallelism, async (result) => {
    const remaining = run.deadline - Date.now();
    if (remaining < MIN_PAGE_MS) {
      result.metadata = { statusCode: null, error: 'The time limit passed before this result was collected.' };
      return;
    }
    const page = await scrapePage(
      { services, runBrowser: run.runBrowser, routePath: run.routePath },
      { ...options, url: result.url, timeoutMs: remaining },
      run.signal,
    );
    if (!page.ok) {
      result.metadata = { statusCode: page.statusCode, error: page.message ?? 'The page could not be collected.' };
      return;
    }
    if (wants.has('markdown')) result.markdown = page.markdown;
    if (wants.has('html')) result.html = page.html;
    if (wants.has('links')) result.links = page.links.map((link) => link.url);
    if (wants.has('screenshot')) result.screenshot = page.screenshot;
    result.metadata = { statusCode: page.statusCode, strategy: page.strategy, title: page.metadata.title };
  });
}
