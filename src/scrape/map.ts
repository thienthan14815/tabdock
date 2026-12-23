import { parseJson, sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest, Forbidden, HttpError, RequestTimeout } from '../errors.ts';
import { guardedFetch } from '../net/guarded-fetch.ts';
import { linksOf, parseDocument } from './html.ts';
import { LIMITS } from './limits.ts';
import { PROXY_SCHEMA, refuseProxy } from './options.ts';
import { fetchHeaders } from './page-scraper.ts';
import { assertQuery, errorDocument, jsonErrors, sessionBudgetMs } from './respond.ts';
import { fetchRobots } from './robots.ts';
import { sitemapCandidates, surveySitemaps } from './sitemap.ts';
import { canonicalUrl, parseHttpUrl, siteScope } from './urls.ts';

interface MapBody {
  url: string;
  search?: string;
  limit?: number;
  timeout?: number;
  sitemap?: 'include' | 'only' | 'skip';
  includeSubdomains?: boolean;
  ignoreQueryParameters?: boolean;
  location?: { country?: string; languages?: string[] };
  proxy?: string;
}

interface MapLink {
  url: string;
  title?: string;
  description?: string;
}

/** Time allowed when neither the request nor the server sets a limit. */
const DEFAULT_MAP_MS = 60_000;
const START_PAGE_TIMEOUT_MS = 30_000;

const BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: { type: 'string', maxLength: LIMITS.maxUrlLength, description: 'The http(s) address of the site to map.' },
    search: {
      type: 'string',
      maxLength: 500,
      description: 'Keep URLs whose path contains at least one of these space-separated words.',
    },
    limit: { type: 'integer', minimum: 1, maximum: LIMITS.mapMaxLinks, description: 'Default 5000.' },
    timeout: { type: 'number', exclusiveMinimum: 0, description: 'Milliseconds; never beyond the session limit.' },
    sitemap: { enum: ['include', 'only', 'skip'], description: 'Default "include": sitemap plus page links.' },
    includeSubdomains: { type: 'boolean', description: 'Default true.' },
    ignoreQueryParameters: { type: 'boolean', description: 'Default true.' },
    location: {
      type: 'object',
      additionalProperties: false,
      properties: {
        country: { type: 'string', description: 'Always refused: geo-targeting needs a proxy network.' },
        languages: {
          type: 'array',
          maxItems: 10,
          items: { type: 'string', pattern: '^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8}){0,3}$' },
          description: 'Sent as Accept-Language.',
        },
      },
    },
    proxy: PROXY_SCHEMA,
  },
};

const validate = compileValidator<MapBody>(BODY_SCHEMA);

class DeadlineReached extends Error {}

function searchWords(search: string | undefined): string[] {
  return (search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
}

/** How many of the words the URL path contains; every URL scores 1 when there is no search. */
function scoreOf(url: URL, words: readonly string[]): number {
  if (words.length === 0) return 1;
  const path = url.pathname.toLowerCase();
  return words.filter((word) => path.includes(word)).length;
}

export function registerMap(services: AppServices): void {
  const guard = services.urlGuard;

  services.routes.addHttp({
    id: 'scrape.map',
    method: 'POST',
    paths: ['/map'],
    summary: "List a site's URLs from its sitemaps, the sitemaps named in robots.txt and the links on the start page.",
    tag: 'Web collection',
    status: 'partial',
    notes:
      'Discovery uses plain HTTP requests, so links added by scripts are not seen. Not available: proxy and ' +
      'location.country (no proxy network). A failed discovery answers 200 with success: false; errors are JSON.',
    session: true,
    bodySchema: BODY_SCHEMA,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token', 'timeout']);
      const body = validate(parseJson(await ctx.body()));
      refuseProxy(body.proxy);
      if (body.location?.country !== undefined) {
        throw new BadRequest('"location.country" is not supported: geo-targeting needs a proxy network.');
      }
      const start = parseHttpUrl(body.url);
      if (!start) throw new BadRequest('"url" must be an absolute http or https URL without credentials.');
      await guard.assertNavigable(start.href);

      const limit = body.limit ?? LIMITS.mapMaxLinks;
      const mode = body.sitemap ?? 'include';
      const dropQuery = body.ignoreQueryParameters ?? true;
      const words = searchWords(body.search);
      const scope = siteScope(start);
      const inScope = (url: URL): boolean =>
        scope.isSameSite(url) || ((body.includeSubdomains ?? true) && scope.isUnderParent(url));
      const languages = body.location?.languages ?? [];
      const headers = fetchHeaders(services, languages.length > 0 ? { 'accept-language': languages.join(', ') } : {});

      // The work stops a little before the session limit so that what was found can still be returned.
      const sessionMs = sessionBudgetMs(ctx);
      const budgetMs = Math.max(
        250,
        Math.min(body.timeout ?? Infinity, sessionMs === null ? DEFAULT_MAP_MS : sessionMs - 1000),
      );
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new DeadlineReached()), budgetMs);
      const signal = AbortSignal.any([ctx.signal, deadline.signal]);

      const sitemapLinks: URL[] = [];
      const pageLinks: Array<{ url: URL; title: string | null; description: string | null }> = [];
      let sitemapCount: number | null = null;
      let pagesScanned: string[] = [];
      let pageProblem: { message: string; statusCode: number | null } | null = null;
      let timedOut = false;

      try {
        if (mode !== 'skip') {
          sitemapCount = 0;
          const robots = await fetchRobots(guard, start.origin, { signal, headers });
          const survey = await surveySitemaps(guard, sitemapCandidates(start.origin, robots.sitemaps), {
            signal,
            headers,
            maxUrls: words.length > 0 ? LIMITS.mapMaxLinks : limit,
            accept: (url) => inScope(url) && scoreOf(url, words) > 0,
          });
          sitemapCount = survey.urls.length;
          for (const url of survey.urls) sitemapLinks.push(new URL(url));
        }

        if (mode !== 'only') {
          try {
            const response = await guardedFetch(guard, start.href, {
              headers,
              signal,
              timeoutMs: START_PAGE_TIMEOUT_MS,
              maxBytes: LIMITS.maxDocumentBytes,
            });
            const type = response.headers.get('content-type') ?? '';
            if (response.status < 200 || response.status > 299) {
              pageProblem = {
                message: `The start page answered with HTTP ${response.status}.`,
                statusCode: response.status,
              };
            } else if (response.truncated) {
              pageProblem = { message: 'The start page is too large to read.', statusCode: null };
            } else if (type !== '' && !/html/i.test(type)) {
              pageProblem = { message: `The start page is not HTML (${type}).`, statusCode: response.status };
            } else {
              const final = new URL(response.url);
              pagesScanned = [`${final.origin}${final.pathname}`];
              for (const link of linksOf(parseDocument(response.body.toString('utf8')), response.url)) {
                const url = new URL(link.url);
                if (inScope(url) && scoreOf(url, words) > 0) {
                  pageLinks.push({ url, title: link.text, description: link.hint });
                }
              }
            }
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            if (error instanceof Forbidden) throw error;
            if (!(error instanceof HttpError)) throw error;
            pageProblem = { message: error.message, statusCode: null };
          }
        }
      } catch (error) {
        if (!(error instanceof DeadlineReached)) throw error;
        timedOut = true;
      } finally {
        clearTimeout(timer);
      }

      // Sitemap entries come first; with a search, each group is ordered by how many words matched.
      const byScore = <T extends { url: URL }>(items: T[]): T[] =>
        words.length === 0 ? items : [...items].sort((a, b) => scoreOf(b.url, words) - scoreOf(a.url, words));
      const links = new Map<string, MapLink>();
      for (const { url } of byScore(sitemapLinks.map((url) => ({ url })))) {
        const key = canonicalUrl(url, { dropQuery });
        if (!links.has(key)) links.set(key, { url: key });
      }
      for (const { url, title, description } of byScore(pageLinks)) {
        const key = canonicalUrl(url, { dropQuery });
        const entry = links.get(key) ?? { url: key };
        if (title && !entry.title) entry.title = title;
        if (description && !entry.description) entry.description = description;
        links.set(key, entry);
      }
      const found = [...links.values()].slice(0, limit);

      if (found.length === 0 && timedOut) {
        throw new RequestTimeout('The time limit passed before any link was found.');
      }
      if (found.length === 0 && pageProblem) {
        sendJson(ctx.res, 200, {
          success: false,
          links: [],
          error: pageProblem.message,
          ...(pageProblem.statusCode === null ? {} : { statusCode: pageProblem.statusCode }),
        });
        return;
      }
      sendJson(ctx.res, 200, {
        success: true,
        links: found,
        coverage: { sitemapUrls: sitemapCount, pagesScanned, timedOut },
        ...(pageProblem ? { warning: `The start page could not be read: ${pageProblem.message}` } : {}),
      });
    }),
  });
}
