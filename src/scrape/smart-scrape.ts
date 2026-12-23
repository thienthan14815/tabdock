import { randomUUID } from 'node:crypto';
import { parseJson, sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest, Forbidden } from '../errors.ts';
import { createInlineRunner } from './browser-slots.ts';
import {
  JSON_OPTIONS_SCHEMA,
  LANGUAGE_MODEL_FORMATS,
  MODEL_FORMATS_NOTE,
  modelPlan,
  type JsonOptionsInput,
} from './language-model.ts';
import { LIMITS } from './limits.ts';
import {
  clamp,
  contentOptions,
  HEADERS_SCHEMA,
  PROXY_SCHEMA,
  refuseProxy,
  requestHeaders,
  SCREENSHOT_OPTIONS_SCHEMA,
  screenshotSettings,
  SELECTOR_LIST_SCHEMA,
  withheldHeadersWarning,
  type ContentInput,
  type ScreenshotInput,
} from './options.ts';
import { launchOptionsFor, PAGE_FORMATS, scrapePage, type PageRequest, type PageResult } from './page-scraper.ts';
import { assertQuery, errorDocument, jsonErrors, sessionBudgetMs } from './respond.ts';
import { parseHttpUrl } from './urls.ts';

interface SmartScrapeBody extends ContentInput {
  url: string;
  formats?: string[];
  jsonOptions?: JsonOptionsInput;
  changeTrackingOptions?: Record<string, unknown>;
  actions?: unknown[];
  proxy?: string;
  location?: Record<string, unknown>;
  blockAds?: boolean;
  screenshotOptions?: ScreenshotInput;
  headers?: Record<string, string>;
  waitFor?: number;
  strategyCache?: boolean;
  maxAge?: number;
  storeInCache?: boolean;
}

const MAX_CACHE_AGE_MS = 48 * 60 * 60 * 1000;
/** Time allowed for the page when the server has no session limit. */
const UNLIMITED_SESSION_PAGE_MS = 60_000;

/**
 * The part of a session limit the page may use. The rest is kept for closing the browser and
 * converting the page, so that a slow page is reported as such instead of being cut off.
 */
function pageBudgetMs(sessionMs: number): number {
  const reserve = clamp(sessionMs * 0.15, 500, 3000);
  return Math.max(1000, Math.floor(sessionMs - reserve));
}

const BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: { type: 'string', maxLength: LIMITS.maxUrlLength, description: 'The http(s) page to collect.' },
    formats: {
      type: 'array',
      minItems: 1,
      items: { enum: [...PAGE_FORMATS, ...LANGUAGE_MODEL_FORMATS, 'changeTracking'] },
      description:
        'Defaults to ["html"]. "screenshot" and "pdf" always use the browser; "json" and "summary" need a language model.',
    },
    jsonOptions: JSON_OPTIONS_SCHEMA,
    changeTrackingOptions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        modes: { type: 'array', items: { type: 'string' } },
        tag: { type: ['string', 'null'] },
      },
    },
    actions: { type: 'array', maxItems: 20, items: { type: 'object' }, description: 'Only an empty list is accepted.' },
    proxy: PROXY_SCHEMA,
    location: {
      type: 'object',
      additionalProperties: false,
      properties: { country: { type: 'string' } },
      description: 'Always refused: geo-targeting needs a proxy network.',
    },
    blockAds: { type: 'boolean', description: 'Applies when the browser is used.' },
    screenshotOptions: SCREENSHOT_OPTIONS_SCHEMA,
    onlyMainContent: { type: 'boolean', description: 'Default true, unless includeTags is given.' },
    includeTags: SELECTOR_LIST_SCHEMA,
    excludeTags: SELECTOR_LIST_SCHEMA,
    headers: HEADERS_SCHEMA,
    waitFor: { type: 'number', description: 'Milliseconds to wait after load, 0-30000. Any wait uses the browser.' },
    strategyCache: { type: 'boolean' },
    maxAge: { type: 'integer', minimum: 0, maximum: MAX_CACHE_AGE_MS },
    storeInCache: { type: 'boolean' },
  },
};

const validate = compileValidator<SmartScrapeBody>(BODY_SCHEMA);

function contentOf(result: PageResult, wants: Set<string>): unknown {
  if (!result.ok || !wants.has('html') || result.html === null) return null;
  if (result.kind !== 'json') return result.html;
  try {
    return JSON.parse(result.html) as unknown;
  } catch {
    return result.html;
  }
}

export function registerSmartScrape(services: AppServices): void {
  const { config } = services;

  services.routes.addHttp({
    id: 'scrape.smart-scrape',
    method: 'POST',
    paths: ['/smart-scrape'],
    summary: 'Collect one page, by plain HTTP when that is enough and with a browser when it is not.',
    tag: 'Web collection',
    status: 'partial',
    notes:
      'Formats: html, markdown, rawText, rawHtml, links, images, screenshot, pdf, json and summary. ' +
      `${MODEL_FORMATS_NOTE} Not available: changeTracking, actions, proxy, location, PDF text extraction. There ` +
      'is no result cache: maxAge is accepted and every request is reported as a cache miss. The profile ' +
      'parameter depends on the profile feature of the session module and is untested here. Errors are JSON.',
    session: true,
    bodySchema: BODY_SCHEMA,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token', 'timeout', 'profile']);
      const body = validate(parseJson(await ctx.body()));
      const formats = body.formats ?? ['html'];
      const wants = new Set(formats);

      const model = modelPlan(services, formats, body.jsonOptions);
      if (wants.has('changeTracking') || body.changeTrackingOptions !== undefined) {
        throw new BadRequest('Change tracking is not supported: this server keeps no history of earlier scrapes.');
      }
      if ((body.actions ?? []).length > 0) {
        throw new BadRequest('"actions" are not supported. Use /function or the query language to script a page.');
      }
      refuseProxy(body.proxy);
      if (body.location !== undefined) {
        throw new BadRequest('"location" is not supported: geo-targeting needs a proxy network.');
      }

      const url = parseHttpUrl(body.url);
      if (!url) throw new BadRequest('"url" must be an absolute http or https URL without credentials.');
      await services.urlGuard.assertNavigable(url.href);

      const { headers, withheld } = requestHeaders(body.headers);
      const budget = sessionBudgetMs(ctx);
      const request: PageRequest = {
        url: url.href,
        formats: PAGE_FORMATS.filter((format) => wants.has(format)),
        model,
        content: contentOptions(body, { onlyMainContent: true, stripNonContentTags: true }),
        headers,
        waitForMs: clamp(body.waitFor ?? 0, 0, LIMITS.maxWaitForMs),
        timeoutMs: budget === null ? UNLIMITED_SESSION_PAGE_MS : pageBudgetMs(budget),
        screenshot: screenshotSettings(body.screenshotOptions, formats),
        blockAds: body.blockAds ?? false,
        profile: ctx.query.get('profile'),
      };
      // Checks the profile name now, so a bad one is a 400 and not a failed scrape.
      launchOptionsFor(config, request);

      const result = await scrapePage(
        { services, runBrowser: createInlineRunner(), routePath: ctx.path, modelCallsTogether: true },
        request,
        ctx.signal,
      );
      if (result.blocked) throw new Forbidden(result.message ?? undefined);

      const warnings = [result.warning, withheldHeadersWarning(withheld)].filter((text) => text !== null);
      sendJson(ctx.res, 200, {
        ok: result.ok,
        requestId: randomUUID(),
        units: null,
        statusCode: result.statusCode,
        content: contentOf(result, wants),
        contentType: result.contentType,
        headers: result.headers,
        strategy: result.strategy,
        attempted: result.attempted,
        message: result.message,
        failureReason: result.failureReason,
        retryable: result.retryable,
        actions: null,
        screenshot: result.screenshot,
        pdf: result.pdf,
        markdown: result.markdown,
        rawText: result.rawText,
        rawHtml: result.rawHtml,
        links: result.ok && wants.has('links') ? result.links.map((link) => link.url) : null,
        images: result.ok && wants.has('images') ? result.images : null,
        metadata: {
          title: result.metadata.title,
          description: result.metadata.description,
          language: result.metadata.language,
          sourceURL: request.url,
          statusCode: result.statusCode,
          ...((body.maxAge ?? 0) > 0 ? { cacheState: 'miss' } : {}),
        },
        json: result.json,
        summary: result.summary,
        warning: warnings.length > 0 ? warnings.join(' ') : null,
        changeTracking: null,
      });
    }),
  });
}
