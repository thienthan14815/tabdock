import { parseJson, sendJson } from '../core/http.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest } from '../errors.ts';
import { admitJob, newJobRecord, registerJobRoutes, statusUrl, type JobContext } from './job-routes.ts';
import { newPage } from './jobs/runner.ts';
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
  WEBHOOK_SCHEMA,
  webhookTarget,
  type ContentInput,
  type ScreenshotInput,
  type WebhookInput,
} from './options.ts';
import type { PageFormat } from './page-scraper.ts';
import { assertQuery, errorDocument, jsonErrors } from './respond.ts';
import { canonicalUrl, parseHttpUrl } from './urls.ts';

interface BatchBody extends ContentInput {
  urls: string[];
  ignoreInvalidURLs?: boolean;
  formats?: string[];
  jsonOptions?: JsonOptionsInput;
  screenshotOptions?: ScreenshotInput;
  waitFor?: number;
  headers?: Record<string, string>;
  timeout?: number;
  proxy?: string;
  webhook?: WebhookInput;
}

const BATCH_FORMATS = ['markdown', 'html', 'rawText', 'links', 'screenshot'] as const satisfies readonly PageFormat[];

const BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['urls'],
  properties: {
    urls: {
      type: 'array',
      minItems: 1,
      maxItems: LIMITS.maxPagesPerJob,
      items: { type: 'string' },
      description: 'The pages to collect. Repeated URLs are collected once.',
    },
    ignoreInvalidURLs: {
      type: 'boolean',
      description:
        'Default true: entries that are not http(s) URLs are reported in invalidURLs. False: they fail the request.',
    },
    formats: {
      type: 'array',
      minItems: 1,
      items: { enum: [...BATCH_FORMATS, ...LANGUAGE_MODEL_FORMATS] },
      description:
        'Default ["markdown"]. "screenshot" always uses the browser; "json" and "summary" need a language model.',
    },
    jsonOptions: JSON_OPTIONS_SCHEMA,
    screenshotOptions: SCREENSHOT_OPTIONS_SCHEMA,
    onlyMainContent: { type: 'boolean', description: 'Default true, unless includeTags is given.' },
    includeTags: SELECTOR_LIST_SCHEMA,
    excludeTags: SELECTOR_LIST_SCHEMA,
    waitFor: { type: 'number', description: 'Milliseconds to wait after load, 0-30000. Any wait uses the browser.' },
    headers: HEADERS_SCHEMA,
    timeout: {
      type: 'number',
      description:
        `Milliseconds allowed per page, the answers of a language model included, ` +
        `${LIMITS.minPageTimeoutMs}-${LIMITS.maxPageTimeoutMs}. Default ${LIMITS.defaultPageTimeoutMs}.`,
    },
    proxy: PROXY_SCHEMA,
    webhook: WEBHOOK_SCHEMA,
  },
};

const validate = compileValidator<BatchBody>(BODY_SCHEMA);

export function registerBatchScrape(jobs: JobContext): void {
  const { services } = jobs;
  const guard = services.urlGuard;

  services.routes.addHttp({
    id: 'scrape.batch-scrape',
    method: 'POST',
    paths: ['/batch-scrape'],
    summary: 'Start a background job that collects a list of pages.',
    tag: 'Web collection',
    status: 'partial',
    notes:
      `Limits: ${LIMITS.maxPagesPerJob} URLs and ${LIMITS.maxJobBytes / (1024 * 1024)} MiB of results per job, ` +
      `${LIMITS.jobParallelism} pages at a time, ${LIMITS.maxActiveJobs} running jobs (429 beyond that). A URL that ` +
      'cannot be collected, or that the server may not request, becomes a failed entry of the job. Formats: ' +
      `markdown, html, rawText, links, screenshot, json and summary. ${MODEL_FORMATS_NOTE} In a job the model is ` +
      'asked once a page has been read and its browser is closed, for one answer at a time per page, and its ' +
      'answers are stored with the page and count toward the size limits like every other format. Not available: ' +
      'proxy. Page options belong at the top level of the body. A job does not survive a server restart: it is ' +
      'then reported as failed.',
    bodySchema: BODY_SCHEMA,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token']);
      const raw = parseJson(await ctx.body());
      if (typeof raw === 'object' && raw !== null && 'scrapeOptions' in raw) {
        throw new BadRequest(
          'Batch scraping takes page options such as "formats" at the top level of the body, not inside "scrapeOptions".',
        );
      }
      const body = validate(raw);
      const formats = [...new Set(body.formats ?? ['markdown'])];
      const model = modelPlan(services, formats, body.jsonOptions);
      refuseProxy(body.proxy);
      const { headers, withheld } = requestHeaders(body.headers);

      const urls = new Set<string>();
      const invalidURLs: string[] = [];
      body.urls.forEach((entry, index) => {
        const url = entry.length <= LIMITS.maxUrlLength ? parseHttpUrl(entry) : null;
        if (url) urls.add(canonicalUrl(url));
        else if (body.ignoreInvalidURLs ?? true) invalidURLs.push(entry);
        else {
          throw new BadRequest(
            `"urls[${index}]" is not an absolute http or https URL without credentials of at most ${LIMITS.maxUrlLength} characters.`,
          );
        }
      });
      if (urls.size === 0) throw new BadRequest('"urls" contains no valid http or https URL.');

      const base = services.publicBase(ctx.req).http;
      const record = newJobRecord('batch', {
        publicBase: base,
        webhook: await webhookTarget(guard, body.webhook),
        page: {
          formats: BATCH_FORMATS.filter((format) => formats.includes(format)),
          model,
          content: contentOptions(body, { onlyMainContent: true, stripNonContentTags: true }),
          headers,
          waitForMs: clamp(body.waitFor ?? 0, 0, LIMITS.maxWaitForMs),
          timeoutMs: clamp(
            body.timeout ?? LIMITS.defaultPageTimeoutMs,
            LIMITS.minPageTimeoutMs,
            LIMITS.maxPageTimeoutMs,
          ),
          screenshot: screenshotSettings(body.screenshotOptions, formats),
          blockAds: false,
          profile: null,
        },
        withheldHeaders: withheld,
        crawl: null,
        maxRetries: 1,
        delayMs: 0,
        pages: [...urls].map((url) => newPage(url, 0)),
      });
      await admitJob(jobs, record);
      sendJson(ctx.res, 200, { success: true, id: record.id, url: statusUrl(base, record), invalidURLs });
    }),
  });

  registerJobRoutes(jobs, 'batch');
}
