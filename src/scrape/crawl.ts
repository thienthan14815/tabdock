import { parseJson, sendJson } from '../core/http.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest } from '../errors.ts';
import { admitJob, newJobRecord, registerJobRoutes, statusUrl, type JobContext } from './job-routes.ts';
import { newPage } from './jobs/runner.ts';
import { isExpired, newestFirst } from './jobs/store.ts';
import { isJobId, JOB_STATUSES, type JobStatus, type JobSummary } from './jobs/types.ts';
import { LIMITS } from './limits.ts';
import {
  clamp,
  contentOptions,
  HEADERS_SCHEMA,
  PROXY_SCHEMA,
  refuseProxy,
  requestHeaders,
  screenshotSettings,
  SELECTOR_LIST_SCHEMA,
  WEBHOOK_SCHEMA,
  webhookTarget,
  type ContentInput,
  type WebhookInput,
} from './options.ts';
import type { PageFormat } from './page-scraper.ts';
import { compilePathPattern } from './path-pattern.ts';
import { assertQuery, errorDocument, integerParam, jsonErrors } from './respond.ts';
import { canonicalUrl, parseHttpUrl } from './urls.ts';

interface CrawlBody {
  url: string;
  limit?: number;
  maxDepth?: number;
  maxRetries?: number;
  allowExternalLinks?: boolean;
  allowSubdomains?: boolean;
  sitemap?: 'auto' | 'force' | 'skip';
  includePaths?: string[];
  excludePaths?: string[];
  delay?: number;
  scrapeOptions?: ContentInput & {
    formats?: PageFormat[];
    waitFor?: number;
    headers?: Record<string, string>;
    timeout?: number;
    proxy?: string;
  };
  webhook?: WebhookInput;
}

const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_DELAY_MS = 200;
const DEFAULT_LIST_SIZE = 20;
const MAX_LIST_SIZE = 100;

const PATH_LIST_SCHEMA: JsonSchema = {
  type: 'array',
  maxItems: LIMITS.pathPatternMaxCount,
  items: { type: 'string', minLength: 1, maxLength: LIMITS.pathPatternMaxLength },
};

const BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: {
      type: 'string',
      maxLength: LIMITS.maxUrlLength,
      description: 'Where the crawl starts. This page is always visited.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: `Most pages to visit. Default ${DEFAULT_LIMIT}; values above ${LIMITS.maxPagesPerJob} are lowered to it.`,
    },
    maxDepth: {
      type: 'integer',
      minimum: 0,
      maximum: 20,
      description: `Links to follow away from the start page. Default ${DEFAULT_MAX_DEPTH}.`,
    },
    maxRetries: { type: 'integer', minimum: 0, maximum: 5, description: 'Extra attempts for a page. Default 1.' },
    allowExternalLinks: { type: 'boolean', description: 'Follow links to other sites. Default false.' },
    allowSubdomains: { type: 'boolean', description: 'Follow links to subdomains of the start host. Default false.' },
    sitemap: {
      enum: ['auto', 'force', 'skip'],
      description: '"auto" (default) adds sitemap URLs to the links found; "force" uses the sitemap alone.',
    },
    includePaths: {
      ...PATH_LIST_SCHEMA,
      description: 'Regular expressions; only URL paths matching one of them are visited.',
    },
    excludePaths: { ...PATH_LIST_SCHEMA, description: 'Regular expressions; URL paths matching one are skipped.' },
    delay: {
      type: 'integer',
      minimum: 0,
      maximum: 10_000,
      description: `Milliseconds between two page requests. Default ${DEFAULT_DELAY_MS}.`,
    },
    scrapeOptions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        formats: {
          type: 'array',
          minItems: 1,
          items: { enum: ['markdown', 'html', 'rawText'] },
          description: 'Default ["markdown"].',
        },
        onlyMainContent: { type: 'boolean', description: 'Default true, unless includeTags is given.' },
        includeTags: SELECTOR_LIST_SCHEMA,
        excludeTags: SELECTOR_LIST_SCHEMA,
        waitFor: {
          type: 'number',
          description: 'Milliseconds to wait after load, 0-30000. Any wait uses the browser.',
        },
        headers: HEADERS_SCHEMA,
        timeout: {
          type: 'number',
          description: `Milliseconds allowed per page, ${LIMITS.minPageTimeoutMs}-${LIMITS.maxPageTimeoutMs}. Default ${LIMITS.defaultPageTimeoutMs}.`,
        },
        proxy: PROXY_SCHEMA,
      },
    },
    webhook: WEBHOOK_SCHEMA,
  },
};

const validate = compileValidator<CrawlBody>(BODY_SCHEMA);

const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|(.+)$/;

function encodeCursor(job: Pick<JobSummary, 'createdAt' | 'id'>): string {
  return Buffer.from(`${job.createdAt}|${job.id}`).toString('base64url');
}

function decodeCursor(value: string): Pick<JobSummary, 'createdAt' | 'id'> {
  const match = value.length <= 200 ? CURSOR.exec(Buffer.from(value, 'base64url').toString('utf8')) : null;
  const [, createdAt, id] = match ?? [];
  if (!createdAt || !id || !isJobId(id, 'crawl')) {
    throw new BadRequest('Query parameter "cursor" is not a value that this server returned as "nextCursor".');
  }
  return { createdAt, id };
}

export function registerCrawl(jobs: JobContext): void {
  const { services, store } = jobs;
  const guard = services.urlGuard;

  services.routes.addHttp({
    id: 'scrape.crawl',
    method: 'POST',
    paths: ['/crawl'],
    summary: 'Start a background job that follows the links of a site and collects every page it reaches.',
    tag: 'Web collection',
    status: 'partial',
    notes:
      `Limits: ${LIMITS.maxPagesPerJob} pages and ${LIMITS.maxJobBytes / (1024 * 1024)} MiB of results per job, ` +
      `${LIMITS.jobParallelism} pages at a time, ${LIMITS.maxActiveJobs} running jobs (429 beyond that). ` +
      'robots.txt rules are obeyed for every page except the start page. includePaths and excludePaths accept a ' +
      'regular-expression subset without lookaround and backreferences. Not available: scrapeOptions.proxy. ' +
      'Browser work shares the session limit with interactive use, and a job does not survive a server restart: ' +
      'it is then reported as failed. Errors are JSON.',
    bodySchema: BODY_SCHEMA,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token']);
      const body = validate(parseJson(await ctx.body()));
      const start = parseHttpUrl(body.url);
      if (!start) throw new BadRequest('"url" must be an absolute http or https URL without credentials.');
      await guard.assertNavigable(start.href);

      const scrape = body.scrapeOptions ?? {};
      refuseProxy(scrape.proxy, 'scrapeOptions.proxy');
      const formats = [...new Set<PageFormat>(scrape.formats ?? ['markdown'])];
      const { headers, withheld } = requestHeaders(scrape.headers, 'scrapeOptions.headers');
      const includePaths = body.includePaths ?? [];
      const excludePaths = body.excludePaths ?? [];
      // Compiled here only to refuse a bad pattern now; the job compiles its own copies.
      includePaths.forEach((source, index) => compilePathPattern(source, `includePaths[${index}]`));
      excludePaths.forEach((source, index) => compilePathPattern(source, `excludePaths[${index}]`));

      const base = services.publicBase(ctx.req).http;
      const record = newJobRecord('crawl', {
        publicBase: base,
        webhook: await webhookTarget(guard, body.webhook),
        page: {
          formats,
          model: null,
          content: contentOptions(scrape, { onlyMainContent: true, stripNonContentTags: true }, 'scrapeOptions.'),
          headers,
          waitForMs: clamp(scrape.waitFor ?? 0, 0, LIMITS.maxWaitForMs),
          timeoutMs: clamp(
            scrape.timeout ?? LIMITS.defaultPageTimeoutMs,
            LIMITS.minPageTimeoutMs,
            LIMITS.maxPageTimeoutMs,
          ),
          screenshot: screenshotSettings(undefined, formats),
          blockAds: false,
          profile: null,
        },
        withheldHeaders: withheld,
        crawl: {
          limit: clamp(body.limit ?? DEFAULT_LIMIT, 1, LIMITS.maxPagesPerJob),
          maxDepth: body.maxDepth ?? DEFAULT_MAX_DEPTH,
          allowExternalLinks: body.allowExternalLinks ?? false,
          allowSubdomains: body.allowSubdomains ?? false,
          sitemap: body.sitemap ?? 'auto',
          includePaths,
          excludePaths,
        },
        maxRetries: body.maxRetries ?? 1,
        delayMs: body.delay ?? DEFAULT_DELAY_MS,
        pages: [newPage(canonicalUrl(start), 0)],
      });
      await admitJob(jobs, record);
      sendJson(ctx.res, 200, { success: true, id: record.id, url: statusUrl(base, record) });
    }),
  });

  services.routes.addHttp({
    id: 'scrape.crawl.list',
    method: 'GET',
    paths: ['/crawl'],
    summary: 'List crawl jobs, newest first.',
    tag: 'Web collection',
    status: 'stable',
    notes: `Query: limit (1-${MAX_LIST_SIZE}, default ${DEFAULT_LIST_SIZE}), cursor (the nextCursor of the previous answer) and status. Jobs whose results expired are not listed.`,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token', 'limit', 'cursor', 'status']);
      const limit = integerParam(ctx.query, 'limit', { min: 1, max: MAX_LIST_SIZE, fallback: DEFAULT_LIST_SIZE });
      const status = ctx.query.get('status');
      if (status !== null && !JOB_STATUSES.includes(status as JobStatus)) {
        throw new BadRequest(`Query parameter "status" must be one of ${JOB_STATUSES.join(', ')}.`);
      }
      const cursor = ctx.query.get('cursor');
      const after = cursor === null ? null : decodeCursor(cursor);

      await store.ready();
      const now = Date.now();
      const matching = store
        .list('crawl')
        .filter((job) => !isExpired(job, now) && (status === null || job.status === status))
        .filter((job) => after === null || newestFirst(after, job) < 0);
      const shown = matching.slice(0, limit);
      const last = shown.at(-1);
      sendJson(ctx.res, 200, {
        crawls: shown.map((job) => ({
          id: job.id,
          url: job.url,
          status: job.status,
          total: job.total,
          completed: job.completed,
          createdAt: job.createdAt,
          completedAt: job.completedAt,
        })),
        nextCursor: last && matching.length > limit ? encodeCursor(last) : null,
      });
    }),
  });

  registerJobRoutes(jobs, 'crawl');
}
