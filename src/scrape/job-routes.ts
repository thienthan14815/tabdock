import { randomBytes, randomUUID } from 'node:crypto';
import { sendBytes, sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadRequest, Forbidden, NotFound, TooManyRequests } from '../errors.ts';
import { contentLink, isValidContentLink, JOB_PATH } from './jobs/content-links.ts';
import type { JobRunner } from './jobs/runner.ts';
import { closeRecord, isExpired, type JobStore } from './jobs/store.ts';
import {
  countPages,
  isJobId,
  jobKindOf,
  newJobId,
  type CrawlPlan,
  type JobKind,
  type JobRecord,
  type JobSummary,
  type PageEntry,
} from './jobs/types.ts';
import { LIMITS } from './limits.ts';
import type { WebhookTarget } from './options.ts';
import type { PageOptions } from './page-scraper.ts';
import { assertQuery, errorDocument, integerParam, jsonErrors, JsonHttpError } from './respond.ts';

/** What the job routes share: the files, and the engine that works on them. */
export interface JobContext {
  services: AppServices;
  store: JobStore;
  runner: JobRunner;
}

const KIND_LABEL: Record<JobKind, string> = { crawl: 'crawl', batch: 'batch scrape' };
const ROUTE_NAME: Record<JobKind, string> = { crawl: 'crawl', batch: 'batch-scrape' };
const PAGE_INDEX = /^\d{1,4}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

export function newJobRecord(
  kind: JobKind,
  input: {
    publicBase: string;
    webhook: WebhookTarget | null;
    page: PageOptions;
    withheldHeaders: string[];
    crawl: CrawlPlan | null;
    maxRetries: number;
    delayMs: number;
    pages: PageEntry[];
  },
): JobRecord {
  return {
    version: 1,
    id: newJobId(kind, randomUUID()),
    kind,
    url: input.pages[0]?.url ?? '',
    status: 'in-progress',
    error: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    expiresAt: null,
    publicBase: input.publicBase,
    contentKey: randomBytes(32).toString('hex'),
    webhook: input.webhook,
    page: input.page,
    withheldHeaders: input.withheldHeaders,
    crawl: input.crawl,
    maxRetries: input.maxRetries,
    delayMs: input.delayMs,
    pages: input.pages,
    bytes: 0,
  };
}

/** Stores a new job and starts it, unless the server already holds as many jobs as it may. */
export async function admitJob(jobs: JobContext, record: JobRecord): Promise<void> {
  const { store, runner } = jobs;
  await store.ready();
  if (store.storedCount >= LIMITS.maxStoredJobs) await store.sweep();
  // From here to `create` nothing is awaited, so two requests cannot both take the last place.
  if (store.runningCount >= LIMITS.maxActiveJobs) {
    throw new TooManyRequests(
      `This server runs at most ${LIMITS.maxActiveJobs} crawl and batch scrape jobs at a time. Try again when one has ended.`,
    );
  }
  if (store.storedCount >= LIMITS.maxStoredJobs) {
    throw new TooManyRequests(
      `This server keeps at most ${LIMITS.maxStoredJobs} jobs. Try again when the results of an older job have expired.`,
    );
  }
  await store.create(record);
  try {
    runner.start(record);
  } catch (error) {
    closeRecord(record, 'failed', 'The server stopped before this job started.');
    await store.finish(record);
    throw error;
  }
}

/** The address a client polls for the state of a job. */
export function statusUrl(base: string, record: Pick<JobRecord, 'kind' | 'id'>): string {
  return `${base}${JOB_PATH[record.kind]}/${record.id}`;
}

/** Checks an id from a request before anything is looked up under it. */
function assertJobId(id: string, kind: JobKind): void {
  if (isJobId(id, kind)) return;
  const other = jobKindOf(id);
  if (other !== null) {
    throw new BadRequest(`This id belongs to a ${KIND_LABEL[other]} job. Use ${JOB_PATH[other]}/${id} instead.`);
  }
  throw new BadRequest(`"${id.slice(0, 80)}" is not a ${KIND_LABEL[kind]} job id.`);
}

async function findJob(jobs: JobContext, kind: JobKind, id: string): Promise<JobSummary> {
  assertJobId(id, kind);
  await jobs.store.ready();
  const summary = jobs.store.summary(id);
  if (!summary) throw new NotFound(`There is no ${KIND_LABEL[kind]} job with this id.`);
  if (isExpired(summary)) throw expired(summary);
  return summary;
}

function expired(job: Pick<JobSummary, 'id' | 'status'>): JsonHttpError {
  return new JsonHttpError(410, 'The results of this job have expired and were removed.', {
    id: job.id,
    status: job.status,
  });
}

export function registerJobRoutes(jobs: JobContext, kind: JobKind): void {
  const { services, store, runner } = jobs;
  const path = JOB_PATH[kind];
  const label = KIND_LABEL[kind];

  services.routes.addHttp({
    id: `scrape.${ROUTE_NAME[kind]}.status`,
    method: 'GET',
    paths: [`${path}/:id`],
    summary: `Report the progress of a ${label} job and list its pages.`,
    tag: 'Web collection',
    status: 'stable',
    notes:
      `Query: skip (pages to pass over) and limit (pages per answer, 1-${LIMITS.statusPageSize}; an addition of this ` +
      'server). "next" is the address of the following part, or null. Each finished page has a contentUrl that is ' +
      `valid for ${LIMITS.contentUrlTtlMs / 60_000} minutes and needs no token. Results are kept for ` +
      `${LIMITS.retentionMs / 3_600_000} hours after the job ends; after that the answer is 410.`,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token', 'skip', 'limit']);
      const skip = integerParam(ctx.query, 'skip', { min: 0, max: LIMITS.maxPagesPerJob, fallback: 0 });
      const limit = integerParam(ctx.query, 'limit', {
        min: 1,
        max: LIMITS.statusPageSize,
        fallback: LIMITS.statusPageSize,
      });
      const id = ctx.params.id ?? '';
      await findJob(jobs, kind, id);
      const record = await store.record(id);
      if (!record) throw new NotFound(`There is no ${label} job with this id.`);

      const base = services.publicBase(ctx.req).http;
      const data = record.pages.slice(skip, skip + limit).map((page, offset) => ({
        status: page.status,
        contentUrl: page.status === 'completed' ? contentLink(base, record, skip + offset) : null,
        metadata: page.metadata,
      }));
      const reached = skip + data.length;
      const more = new URLSearchParams({ skip: String(reached) });
      if (ctx.query.has('limit')) more.set('limit', String(limit));
      sendJson(ctx.res, 200, {
        status: record.status,
        total: record.pages.length,
        completed: countPages(record.pages, 'completed'),
        failed: countPages(record.pages, 'failed'),
        expiresAt: record.expiresAt,
        next: reached < record.pages.length ? `${statusUrl(base, record)}?${more.toString()}` : null,
        data,
        ...(record.status === 'failed' && record.error !== null ? { error: record.error } : {}),
      });
    }),
  });

  services.routes.addHttp({
    id: `scrape.${ROUTE_NAME[kind]}.cancel`,
    method: 'DELETE',
    paths: [`${path}/:id`],
    summary: `Cancel a running ${label} job. Pages collected so far stay readable.`,
    tag: 'Web collection',
    status: 'stable',
    notes: 'Answers 409 when the job has already ended.',
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['token']);
      const id = ctx.params.id ?? '';
      const before = await findJob(jobs, kind, id);
      const stopped = before.status === 'in-progress' && (await runner.cancel(id));
      if (!stopped) {
        const status = store.summary(id)?.status ?? before.status;
        throw new JsonHttpError(
          409,
          status === 'in-progress'
            ? 'The job is still starting. Try again in a moment.'
            : `The job has already ended with the status "${status}" and cannot be cancelled.`,
          { id, status },
        );
      }
      sendJson(ctx.res, 200, { status: 'cancelled' });
    }),
  });

  services.routes.addHttp({
    id: `scrape.${ROUTE_NAME[kind]}.content`,
    method: 'GET',
    paths: [`${path}/:id/content/:page`],
    summary: `Download the stored result of one page of a ${label} job.`,
    tag: 'Web collection',
    status: 'stable',
    notes:
      'Reached through the contentUrl of a status answer. The link carries its own expiry time and signature, so ' +
      'this route takes no API token.',
    auth: false,
    errorBody: errorDocument,
    handler: jsonErrors(async (ctx) => {
      assertQuery(ctx, ['expires', 'sig', 'token']);
      const id = ctx.params.id ?? '';
      const page = ctx.params.page ?? '';
      assertJobId(id, kind);
      if (!PAGE_INDEX.test(page)) throw new BadRequest('The page number in the path is not valid.');
      const index = Number(page);
      const signature = ctx.query.get('sig') ?? '';
      const expires = Number(ctx.query.get('expires') ?? '');

      // Whoever calls this route has shown no token, so an unknown job and a wrong signature look the same.
      const refused = new Forbidden(
        'This link is not valid or is no longer valid. Request the job status again to get a fresh one.',
      );
      await store.ready();
      const summary = store.summary(id);
      const record = summary && SIGNATURE.test(signature) ? await store.record(id) : null;
      if (!summary || !record || !isValidContentLink(record, index, expires, signature)) throw refused;
      if (isExpired(summary)) throw expired(summary);

      const stored = record.pages[index]?.status === 'completed' ? await store.readPage(id, index) : null;
      if (!stored) throw new NotFound('There is no stored result for this page.');
      sendBytes(ctx.res, 200, stored, 'application/json; charset=utf-8', { 'Cache-Control': 'private, no-store' });
    }),
  });
}
