import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../../logger.ts';
import { LIMITS } from '../limits.ts';
import {
  JOB_STATUSES,
  jobKindOf,
  summarize,
  type JobKind,
  type JobRecord,
  type JobStatus,
  type JobSummary,
} from './types.ts';

const SAVE_DELAY_MS = 500;
const RECORD_FILE = 'job.json';

/** Ends a job: pages that never finished become `cancelled`, and the retention clock starts. */
export function closeRecord(record: JobRecord, status: Exclude<JobStatus, 'in-progress'>, error: string | null): void {
  for (const page of record.pages) {
    if (page.status === 'queued' || page.status === 'in-progress') page.status = 'cancelled';
  }
  const now = Date.now();
  record.status = status;
  record.error = error;
  record.completedAt = new Date(now).toISOString();
  record.expiresAt = new Date(now + LIMITS.retentionMs).toISOString();
}

export function isExpired(job: Pick<JobSummary, 'expiresAt'>, now: number = Date.now()): boolean {
  return job.expiresAt !== null && Date.parse(job.expiresAt) <= now;
}

/**
 * The order of job listings: by creation time, then id, both descending. Plain code-unit
 * comparison, so a listing cursor can repeat it exactly.
 */
export function newestFirst(a: Pick<JobSummary, 'createdAt' | 'id'>, b: Pick<JobSummary, 'createdAt' | 'id'>): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

/** Renames over the target. On Windows a scanner can hold the old file open for a moment, hence the retries. */
async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function parseRecord(text: string, id: string): JobRecord {
  const value: unknown = JSON.parse(text);
  const record = value as Partial<JobRecord> | null;
  const valid =
    typeof record === 'object' &&
    record !== null &&
    record.version === 1 &&
    record.id === id &&
    record.kind === jobKindOf(id) &&
    JOB_STATUSES.includes(record.status as JobStatus) &&
    typeof record.createdAt === 'string' &&
    typeof record.contentKey === 'string' &&
    Array.isArray(record.pages);
  if (!valid) throw new Error('The stored job record has an unexpected shape.');
  return record as JobRecord;
}

/**
 * Owns the job files under `<DATA_DIR>/scrape/`: one directory per job, holding `job.json` and one
 * result file per collected page. Running jobs are kept in memory in full; of finished jobs only a
 * summary is, and their records are read back from disk when asked for.
 */
export class JobStore {
  readonly #root: string;
  readonly #logger: Logger;
  readonly #finished = new Map<string, JobSummary>();
  readonly #running = new Map<string, JobRecord>();
  readonly #writes = new Map<string, Promise<void>>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  #loading: Promise<void> | null = null;

  constructor(root: string, logger: Logger) {
    this.#root = root;
    this.#logger = logger;
  }

  /** Reads the jobs left by an earlier run. Safe to call often; the work happens once. */
  ready(): Promise<void> {
    this.#loading ??= this.#load().catch((error: unknown) => {
      // A failed read is not remembered, so the next request tries again.
      this.#loading = null;
      throw error;
    });
    return this.#loading;
  }

  get storedCount(): number {
    return this.#finished.size + this.#running.size;
  }

  get runningCount(): number {
    return this.#running.size;
  }

  /** Summaries of every job of a kind, newest first. */
  list(kind: JobKind): JobSummary[] {
    const all = [...this.#finished.values(), ...[...this.#running.values()].map(summarize)];
    return all.filter((job) => job.kind === kind).sort(newestFirst);
  }

  summary(id: string): JobSummary | null {
    const running = this.#running.get(id);
    return running ? summarize(running) : (this.#finished.get(id) ?? null);
  }

  /** The full record: the live object for a running job, a fresh copy from disk otherwise. */
  async record(id: string): Promise<JobRecord | null> {
    const running = this.#running.get(id);
    if (running) return running;
    if (!this.#finished.has(id)) return null;
    try {
      return parseRecord(await readFile(join(this.#directory(id), RECORD_FILE), 'utf8'), id);
    } catch (error) {
      this.#logger.warn('A stored job could not be read', { id, error });
      return null;
    }
  }

  async create(record: JobRecord): Promise<void> {
    this.#running.set(record.id, record);
    try {
      await mkdir(join(this.#directory(record.id), 'pages'), { recursive: true });
      await this.save(record);
    } catch (error) {
      this.#running.delete(record.id);
      throw error;
    }
  }

  /** Writes the record soon. Page updates arrive in bursts, and the file holds every page. */
  schedule(record: JobRecord): void {
    if (this.#timers.has(record.id)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(record.id);
      this.save(record).catch((error: unknown) => {
        this.#logger.warn('A job record could not be saved', { id: record.id, error });
      });
    }, SAVE_DELAY_MS);
    timer.unref();
    this.#timers.set(record.id, timer);
  }

  /** Writes the record now. Writes of one job never overlap. */
  save(record: JobRecord): Promise<void> {
    const directory = this.#directory(record.id);
    const previous = this.#writes.get(record.id) ?? Promise.resolve();
    const write = previous
      .catch(() => undefined)
      .then(async () => {
        // Written beside the target and renamed, so a reader never sees half a file.
        const temporary = join(directory, `${RECORD_FILE}.tmp`);
        await writeFile(temporary, JSON.stringify(record));
        await replaceFile(temporary, join(directory, RECORD_FILE));
      });
    this.#writes.set(record.id, write);
    void write
      .catch(() => undefined)
      .then(() => {
        if (this.#writes.get(record.id) === write) this.#writes.delete(record.id);
      });
    return write;
  }

  /** Saves a job that has ended and keeps only its summary in memory. */
  async finish(record: JobRecord): Promise<void> {
    this.#cancelTimer(record.id);
    try {
      await this.save(record);
    } finally {
      this.#running.delete(record.id);
      this.#finished.set(record.id, summarize(record));
    }
  }

  async writePage(id: string, index: number, document: string): Promise<void> {
    await writeFile(this.#pageFile(id, index), document);
  }

  async readPage(id: string, index: number): Promise<Buffer | null> {
    try {
      return await readFile(this.#pageFile(id, index));
    } catch {
      return null;
    }
  }

  /** Removes jobs whose results expired long enough ago that nobody needs the "expired" answer. */
  async sweep(now: number = Date.now()): Promise<void> {
    for (const [id, job] of this.#finished) {
      if (job.expiresAt === null || Date.parse(job.expiresAt) + LIMITS.expiredGraceMs > now) continue;
      this.#finished.delete(id);
      try {
        await rm(this.#directory(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (error) {
        this.#logger.warn('An expired job could not be removed', { id, error });
      }
    }
  }

  /** Writes everything that is still pending. */
  async flush(): Promise<void> {
    const pending: Array<Promise<void>> = [];
    for (const id of [...this.#timers.keys()]) {
      this.#cancelTimer(id);
      const record = this.#running.get(id);
      if (record) pending.push(this.save(record));
    }
    await Promise.allSettled([...pending, ...this.#writes.values()]);
  }

  #cancelTimer(id: string): void {
    const timer = this.#timers.get(id);
    if (timer) clearTimeout(timer);
    this.#timers.delete(id);
  }

  #directory(id: string): string {
    if (jobKindOf(id) === null) throw new Error('Not a job id.');
    return join(this.#root, id);
  }

  #pageFile(id: string, index: number): string {
    if (!Number.isInteger(index) || index < 0 || index >= LIMITS.maxPagesPerJob) throw new Error('Not a page index.');
    return join(this.#directory(id), 'pages', `${index}.json`);
  }

  async #load(): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    for (const entry of await readdir(this.#root, { withFileTypes: true })) {
      const id = entry.name;
      if (!entry.isDirectory() || jobKindOf(id) === null) continue;
      try {
        const record = parseRecord(await readFile(join(this.#root, id, RECORD_FILE), 'utf8'), id);
        if (record.status === 'in-progress') {
          // The process ended without a shutdown; the job cannot be picked up again.
          closeRecord(record, 'failed', 'The server stopped before this job finished.');
          await this.save(record);
        }
        this.#finished.set(id, summarize(record));
      } catch (error) {
        this.#logger.warn('A stored job could not be read and is ignored', { id, error });
        await this.#discardIfStale(id);
      }
    }
    await this.sweep();
  }

  /**
   * Removes an unreadable job directory once it is older than any readable job could be. Until
   * then it is left alone, in case the failure to read it was a passing one.
   */
  async #discardIfStale(id: string): Promise<void> {
    const directory = this.#directory(id);
    try {
      const { mtimeMs } = await stat(directory);
      if (mtimeMs + LIMITS.retentionMs + LIMITS.expiredGraceMs > Date.now()) return;
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      this.#logger.warn('An unreadable job directory could not be removed', { id, error });
    }
  }
}
