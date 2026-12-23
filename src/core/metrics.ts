import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Logger } from '../logger.ts';

export interface MetricsBucket {
  date: number;
  successful: number;
  error: number;
  queued: number;
  rejected: number;
  unhealthy: number;
  unauthorized: number;
  timedout: number;
  running: number;
  maxConcurrent: number;
  sessionTimes: number[];
  minTime: number;
  maxTime: number;
  meanTime: number;
  totalTime: number;
  units: number;
  cpu: number | null;
  memory: number | null;
}

export interface MetricsOptions {
  periodMs?: number;
  retentionMs?: number;
  jsonPath: string | null;
  logger: Logger;
  now?: () => number;
}

const DEFAULT_PERIOD_MS = 5 * 60_000;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MAX_SESSION_TIMES = 10_000;
const UNIT_MS = 30_000;

interface Live extends MetricsBucket {
  sessions: number;
}

function emptyBucket(date: number): Live {
  return {
    date,
    successful: 0,
    error: 0,
    queued: 0,
    rejected: 0,
    unhealthy: 0,
    unauthorized: 0,
    timedout: 0,
    running: 0,
    maxConcurrent: 0,
    sessionTimes: [],
    minTime: 0,
    maxTime: 0,
    meanTime: 0,
    totalTime: 0,
    units: 0,
    cpu: null,
    memory: null,
    sessions: 0,
  };
}

function publish(bucket: Live): MetricsBucket {
  const { sessions, ...rest } = bucket;
  return { ...rest, meanTime: sessions > 0 ? Math.round(bucket.totalTime / sessions) : 0 };
}

function isBucket(value: unknown): value is MetricsBucket {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.date === 'number' && Array.isArray(candidate.sessionTimes);
}

export class Metrics {
  readonly #periodMs: number;
  readonly #retentionMs: number;
  readonly #jsonPath: string | null;
  readonly #logger: Logger;
  readonly #now: () => number;
  #history: MetricsBucket[] = [];
  #current: Live;
  #writing: Promise<void> = Promise.resolve();

  constructor(options: MetricsOptions) {
    this.#periodMs = options.periodMs ?? DEFAULT_PERIOD_MS;
    this.#retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.#jsonPath = options.jsonPath;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#current = emptyBucket(this.#now());
  }

  async load(): Promise<void> {
    if (!this.#jsonPath) return;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#jsonPath, 'utf8'));
      if (Array.isArray(parsed)) {
        const cutoff = this.#now() - this.#retentionMs;
        this.#history = parsed.filter(isBucket).filter((bucket) => bucket.date >= cutoff);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#logger.warn('Could not read the metrics file; starting empty', { error });
      }
    }
  }

  recordQueued(): void {
    this.#roll().queued += 1;
  }

  recordRejected(): void {
    this.#roll().rejected += 1;
  }

  recordUnauthorized(): void {
    this.#roll().unauthorized += 1;
  }

  recordUnhealthy(): void {
    this.#roll().unhealthy += 1;
  }

  recordSession(outcome: 'successful' | 'error' | 'timedout', durationMs: number): void {
    const bucket = this.#roll();
    bucket[outcome] += 1;
    bucket.sessions += 1;
    bucket.totalTime += durationMs;
    bucket.minTime = bucket.sessions === 1 ? durationMs : Math.min(bucket.minTime, durationMs);
    bucket.maxTime = Math.max(bucket.maxTime, durationMs);
    bucket.units += Math.max(1, Math.ceil(durationMs / UNIT_MS));
    if (bucket.sessionTimes.length < MAX_SESSION_TIMES) bucket.sessionTimes.push(durationMs);
  }

  setGauges(gauges: { running: number; cpu: number | null; memory: number | null }): void {
    const bucket = this.#roll();
    bucket.running = gauges.running;
    bucket.maxConcurrent = Math.max(bucket.maxConcurrent, gauges.running);
    bucket.cpu = gauges.cpu;
    bucket.memory = gauges.memory;
  }

  snapshot(): MetricsBucket[] {
    this.#roll();
    return [...this.#history, publish(this.#current)];
  }

  total(): MetricsBucket {
    const buckets = this.snapshot();
    const sum = emptyBucket(buckets[0]?.date ?? this.#now());
    let timed = 0;
    for (const bucket of buckets) {
      sum.successful += bucket.successful;
      sum.error += bucket.error;
      sum.queued += bucket.queued;
      sum.rejected += bucket.rejected;
      sum.unhealthy += bucket.unhealthy;
      sum.unauthorized += bucket.unauthorized;
      sum.timedout += bucket.timedout;
      sum.totalTime += bucket.totalTime;
      sum.units += bucket.units;
      sum.maxConcurrent = Math.max(sum.maxConcurrent, bucket.maxConcurrent);
      const sessions = bucket.successful + bucket.error + bucket.timedout;
      if (sessions > 0) {
        sum.minTime = timed === 0 ? bucket.minTime : Math.min(sum.minTime, bucket.minTime);
        sum.maxTime = Math.max(sum.maxTime, bucket.maxTime);
        timed += sessions;
      }
    }
    const latest = buckets[buckets.length - 1];
    sum.running = latest?.running ?? 0;
    sum.cpu = latest?.cpu ?? null;
    sum.memory = latest?.memory ?? null;
    sum.sessions = timed;
    return publish(sum);
  }

  async flush(): Promise<void> {
    this.#persist();
    await this.#writing;
  }

  #roll(): Live {
    const now = this.#now();
    if (now - this.#current.date >= this.#periodMs) {
      this.#history.push(publish(this.#current));
      const cutoff = now - this.#retentionMs;
      this.#history = this.#history.filter((bucket) => bucket.date >= cutoff);
      const carriedRunning = this.#current.running;
      this.#current = emptyBucket(now);
      this.#current.running = carriedRunning;
      this.#current.maxConcurrent = carriedRunning;
      this.#persist();
    }
    return this.#current;
  }

  #persist(): void {
    const path = this.#jsonPath;
    if (!path) return;
    const payload = JSON.stringify([...this.#history, publish(this.#current)]);
    this.#writing = this.#writing
      .then(async () => {
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${process.pid}.tmp`;
        await writeFile(temporary, payload);
        await rename(temporary, path);
      })
      .catch((error: unknown) => {
        this.#logger.warn('Could not write the metrics file', { error });
      });
  }
}
