import { createHmac, timingSafeEqual } from 'node:crypto';
import { LIMITS } from '../limits.ts';
import type { JobKind, JobRecord } from './types.ts';

export const JOB_PATH: Record<JobKind, string> = { crawl: '/crawl', batch: '/batch-scrape' };

function signature(record: JobRecord, index: number, expires: number): string {
  return createHmac('sha256', record.contentKey).update(`${record.id}\n${index}\n${expires}`).digest('hex');
}

/**
 * The link under which one page result can be downloaded. Clients hand these links to other tools,
 * so they must not carry the API token; a signature made with the job's own secret and an expiry
 * time take its place.
 */
export function contentLink(base: string, record: JobRecord, index: number, now: number = Date.now()): string {
  const expires = now + LIMITS.contentUrlTtlMs;
  return `${base}${JOB_PATH[record.kind]}/${record.id}/content/${index}?expires=${expires}&sig=${signature(record, index, expires)}`;
}

export function isValidContentLink(
  record: JobRecord,
  index: number,
  expires: number,
  given: string,
  now: number = Date.now(),
): boolean {
  if (!Number.isSafeInteger(expires) || expires <= now) return false;
  const expected = Buffer.from(signature(record, index, expires));
  const actual = Buffer.from(given);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
