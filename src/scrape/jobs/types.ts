import type { WebhookTarget } from '../options.ts';
import type { PageOptions } from '../page-scraper.ts';

export type JobKind = 'crawl' | 'batch';
export type JobStatus = 'in-progress' | 'completed' | 'failed' | 'cancelled';
export type PageStatus = 'queued' | 'in-progress' | 'completed' | 'failed' | 'cancelled';

export const JOB_STATUSES: readonly JobStatus[] = ['in-progress', 'completed', 'failed', 'cancelled'];

/** What a status response says about one page. Every field except `sourceURL` can be null. */
export interface PageMetadataRecord {
  title: string | null;
  description: string | null;
  language: string | null;
  scrapedAt: string | null;
  sourceURL: string;
  statusCode: number | null;
  error: string | null;
}

export interface PageEntry {
  url: string;
  /** Links followed from the start URL to reach this page; 0 for batch jobs. */
  depth: number;
  status: PageStatus;
  /** Size of the stored result file, 0 when there is none. */
  bytes: number;
  metadata: PageMetadataRecord;
}

export interface CrawlPlan {
  limit: number;
  maxDepth: number;
  allowExternalLinks: boolean;
  allowSubdomains: boolean;
  sitemap: 'auto' | 'force' | 'skip';
  includePaths: string[];
  excludePaths: string[];
}

/** Everything about a job, as stored in its `job.json`. */
export interface JobRecord {
  version: 1;
  id: string;
  kind: JobKind;
  /** The start URL of a crawl, or the first URL of a batch. */
  url: string;
  status: JobStatus;
  /** Why the job failed or stopped, when it did. */
  error: string | null;
  createdAt: string;
  completedAt: string | null;
  /** Set when the job ends; results are gone after this moment. */
  expiresAt: string | null;
  /** Public address of the server as the creating client saw it, for links in notifications. */
  publicBase: string;
  /** Secret that signs the content links of this job. */
  contentKey: string;
  webhook: WebhookTarget | null;
  page: PageOptions;
  /** Request headers the caller sent that are never forwarded; reported with each result. */
  withheldHeaders: string[];
  crawl: CrawlPlan | null;
  maxRetries: number;
  /** Pause between the starts of two page requests. */
  delayMs: number;
  pages: PageEntry[];
  /** Bytes of result files written so far. */
  bytes: number;
}

export interface JobSummary {
  id: string;
  kind: JobKind;
  url: string;
  status: JobStatus;
  total: number;
  completed: number;
  failed: number;
  createdAt: string;
  completedAt: string | null;
  expiresAt: string | null;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ID_PATTERNS: Record<JobKind, RegExp> = {
  crawl: new RegExp(`^crawl_${UUID}$`),
  batch: new RegExp(`^batch_${UUID}$`),
};
const ID_PREFIX: Record<JobKind, string> = { crawl: 'crawl_', batch: 'batch_' };

/** Job ids are generated here and name a directory, so anything else is refused before use. */
export function isJobId(value: string, kind: JobKind): boolean {
  return ID_PATTERNS[kind].test(value);
}

export function jobKindOf(value: string): JobKind | null {
  if (isJobId(value, 'crawl')) return 'crawl';
  return isJobId(value, 'batch') ? 'batch' : null;
}

export function newJobId(kind: JobKind, uuid: string): string {
  return `${ID_PREFIX[kind]}${uuid}`;
}

export function countPages(pages: readonly PageEntry[], status: PageStatus): number {
  let count = 0;
  for (const page of pages) if (page.status === status) count += 1;
  return count;
}

export function summarize(record: JobRecord): JobSummary {
  return {
    id: record.id,
    kind: record.kind,
    url: record.url,
    status: record.status,
    total: record.pages.length,
    completed: countPages(record.pages, 'completed'),
    failed: countPages(record.pages, 'failed'),
    createdAt: record.createdAt,
    completedAt: record.completedAt,
    expiresAt: record.expiresAt,
  };
}
