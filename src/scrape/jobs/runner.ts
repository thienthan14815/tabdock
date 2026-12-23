import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { AppServices } from '../../core/services.ts';
import { ServiceUnavailable } from '../../errors.ts';
import { sleep, throwIfAborted, type BrowserRunner } from '../browser-slots.ts';
import { LIMITS } from '../limits.ts';
import { withheldHeadersWarning } from '../options.ts';
import { fetchHeaders, scrapePage, type PageResult } from '../page-scraper.ts';
import { compilePathPattern } from '../path-pattern.ts';
import { fetchRobots, type RobotsRules } from '../robots.ts';
import { sitemapCandidates, surveySitemaps } from '../sitemap.ts';
import { canonicalUrl, looksLikeAsset, parseHttpUrl, pathForMatching, siteScope } from '../urls.ts';
import { closeRecord, type JobStore } from './store.ts';
import { countPages, type CrawlPlan, type JobRecord, type JobStatus, type PageEntry } from './types.ts';
import type { WebhookSender } from './webhooks.ts';

export interface JobRunnerDeps {
  services: AppServices;
  store: JobStore;
  /** Slot policy for the browser work of background jobs. */
  runBrowser: BrowserRunner;
  webhooks: WebhookSender;
  /** Builds the link under which a finished page can be downloaded. */
  contentUrl(record: JobRecord, index: number): string;
}

type StopReason = 'cancelled' | 'shutdown' | 'storage';

interface ActiveJob {
  record: JobRecord;
  controller: AbortController;
  stop: StopReason | null;
  /** A specific reason to report when no page could be collected. */
  failure: string | null;
  /** Links found on finished pages that have not been looked at yet, by page index. */
  links: Map<number, string[]>;
  /** How many links `links` holds in total. */
  pendingLinks: number;
  done: Promise<void>;
}

/** Hosts whose robots.txt one crawl will read; links to further hosts are not followed. */
const MAX_CRAWL_ORIGINS = 100;
const CANCEL_WAIT_MS = 15_000;
/** Longest stretch of link filtering before other work gets a turn. */
const FILTER_SLICE_MS = 10;

const EVENT_PREFIX = { crawl: 'crawl', batch: 'batch_scrape' } as const;
const ROUTE_PATH = { crawl: '/crawl', batch: '/batch-scrape' } as const;

export function newPage(url: string, depth: number): PageEntry {
  return {
    url,
    depth,
    status: 'queued',
    bytes: 0,
    metadata: {
      title: null,
      description: null,
      language: null,
      scrapedAt: null,
      sourceURL: url,
      statusCode: null,
      error: null,
    },
  };
}

function stopSignalReason(): DOMException {
  return new DOMException('The job was stopped.', 'AbortError');
}

function isSettled(page: PageEntry): boolean {
  return page.status !== 'queued' && page.status !== 'in-progress';
}

/**
 * Runs crawl and batch jobs in the background. A job is a list of pages worked through with bounded
 * parallelism; a crawl grows its list from the links of the pages it has finished. Every page goes
 * through the shared page scraper, so a URL the guard refuses simply becomes a failed entry.
 */
export class JobRunner {
  readonly #deps: JobRunnerDeps;
  readonly #active = new Map<string, ActiveJob>();
  #closed = false;

  constructor(deps: JobRunnerDeps) {
    this.#deps = deps;
  }

  /** Starts working on a record that the store already holds. */
  start(record: JobRecord): void {
    if (this.#closed) throw new ServiceUnavailable('The server is shutting down.');
    const job: ActiveJob = {
      record,
      controller: new AbortController(),
      stop: null,
      failure: null,
      links: new Map(),
      pendingLinks: 0,
      done: Promise.resolve(),
    };
    this.#active.set(record.id, job);
    job.done = this.#run(job);
  }

  /** Stops a running job. Returns false when the job is not running. */
  async cancel(id: string): Promise<boolean> {
    const job = this.#active.get(id);
    if (!job) return false;
    this.#stop(job, 'cancelled');
    // Outstanding pages unwind quickly; the answer does not wait for a browser that is slow to close.
    await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, CANCEL_WAIT_MS).unref())]);
    return true;
  }

  /** Stops every job and waits until each has recorded where it stopped. */
  async shutdown(): Promise<void> {
    this.#closed = true;
    const jobs = [...this.#active.values()];
    for (const job of jobs) this.#stop(job, 'shutdown');
    await Promise.allSettled(jobs.map((job) => job.done));
  }

  #stop(job: ActiveJob, reason: StopReason): void {
    job.stop ??= reason;
    job.controller.abort(stopSignalReason());
  }

  async #run(job: ActiveJob): Promise<void> {
    const { logger } = this.#deps.services;
    let fatal: string | null = null;
    try {
      if (job.record.crawl) await this.#crawl(job, job.record.crawl);
      else await this.#drain(job, async () => undefined);
    } catch (error) {
      if (!job.controller.signal.aborted) {
        logger.error('A job stopped on an unexpected error', { id: job.record.id, error });
        fatal = 'The job stopped because of an internal error.';
      }
    }
    try {
      await this.#finish(job, fatal);
    } catch (error) {
      logger.error('The final state of a job could not be saved', { id: job.record.id, error });
    } finally {
      this.#active.delete(job.record.id);
    }
  }

  async #finish(job: ActiveJob, fatal: string | null): Promise<void> {
    const { record } = job;
    let status: Exclude<JobStatus, 'in-progress'> = 'completed';
    let error: string | null = null;
    if (job.stop === 'cancelled') {
      status = 'cancelled';
      error = 'The job was cancelled.';
    } else if (job.stop === 'shutdown') {
      status = 'failed';
      error = 'The server stopped before this job finished.';
    } else if (job.stop === 'storage') {
      status = 'failed';
      error = `The job reached its storage limit of ${LIMITS.maxJobBytes} bytes.`;
    } else if (fatal !== null) {
      status = 'failed';
      error = fatal;
    } else if (countPages(record.pages, 'completed') === 0) {
      status = 'failed';
      error = job.failure ?? 'No page could be collected.';
    }
    closeRecord(record, status, error);
    await this.#deps.store.finish(record);

    const hook = record.webhook;
    if (!hook || job.stop === 'shutdown') return;
    const data = {
      url: record.url,
      status: record.status,
      total: record.pages.length,
      completed: countPages(record.pages, 'completed'),
      failed: countPages(record.pages, 'failed'),
    };
    const prefix = EVENT_PREFIX[record.kind];
    if (status === 'completed') {
      if (hook.events.includes('completed')) {
        this.#deps.webhooks.enqueue(record.id, hook.url, { type: `${prefix}.completed`, id: record.id, data });
      }
    } else if (hook.events.includes('failed')) {
      this.#deps.webhooks.enqueue(record.id, hook.url, {
        type: `${prefix}.failed`,
        id: record.id,
        data: { ...data, success: false, error },
      });
    }
  }

  /**
   * Works through the page list. Pages start in list order, at most `jobParallelism` at a time and
   * no closer together than the job's delay. `expand` is called once per finished page, strictly in
   * list order, so what a crawl discovers does not depend on which request happened to finish first.
   */
  async #drain(job: ActiveJob, expand: (index: number) => Promise<void>): Promise<void> {
    const { record } = job;
    const signal = job.controller.signal;
    const running = new Set<Promise<void>>();
    let nextToStart = 0;
    let nextToExpand = 0;
    let lastStart = 0;
    try {
      for (;;) {
        throwIfAborted(signal);
        for (let page = record.pages[nextToExpand]; page && isSettled(page); page = record.pages[nextToExpand]) {
          await expand(nextToExpand);
          nextToExpand += 1;
        }
        while (nextToStart < record.pages.length && record.pages[nextToStart]?.status !== 'queued') nextToStart += 1;

        if (nextToStart >= record.pages.length) {
          if (running.size === 0) return;
          await Promise.race(running);
          continue;
        }
        if (running.size >= LIMITS.jobParallelism) {
          await Promise.race(running);
          continue;
        }
        const pause = lastStart + record.delayMs - Date.now();
        if (pause > 0) await sleep(pause, signal);
        lastStart = Date.now();
        const task: Promise<void> = this.#collect(job, nextToStart).finally(() => running.delete(task));
        running.add(task);
        nextToStart += 1;
      }
    } finally {
      // Pages in flight notice the abort themselves; the job must not be closed before they have.
      await Promise.allSettled([...running]);
    }
  }

  /** Collects one page and records the outcome. Never rejects. */
  async #collect(job: ActiveJob, index: number): Promise<void> {
    const { record } = job;
    const { store, services } = this.#deps;
    const page = record.pages[index];
    if (!page) return;
    page.status = 'in-progress';
    store.schedule(record);
    try {
      const result = await this.#scrape(job, page.url);
      await this.#keep(job, index, page, result);
    } catch (error) {
      // After a stop the page stays unfinished; closing the record marks it cancelled.
      if (job.controller.signal.aborted) return;
      services.logger.error('A page of a job failed unexpectedly', { id: record.id, error });
      page.status = 'failed';
      page.metadata.scrapedAt = new Date().toISOString();
      page.metadata.error = 'An internal error stopped this page.';
    }
    store.schedule(record);
  }

  async #scrape(job: ActiveJob, url: string): Promise<PageResult> {
    const { record } = job;
    const signal = job.controller.signal;
    const deps = {
      services: this.#deps.services,
      runBrowser: this.#deps.runBrowser,
      routePath: ROUTE_PATH[record.kind],
    };
    for (let attempt = 0; ; attempt += 1) {
      const result = await scrapePage(deps, { ...record.page, url }, signal);
      if (result.ok || result.retryable !== true || attempt >= record.maxRetries) return result;
      await sleep(Math.min(5000, 500 * 2 ** attempt), signal);
    }
  }

  async #keep(job: ActiveJob, index: number, page: PageEntry, result: PageResult): Promise<void> {
    const { record } = job;
    page.metadata = {
      title: result.metadata.title,
      description: result.metadata.description,
      language: result.metadata.language,
      scrapedAt: new Date().toISOString(),
      sourceURL: page.url,
      statusCode: result.statusCode,
      error: result.ok ? null : (result.message ?? 'The page could not be collected.'),
    };
    if (!result.ok) {
      page.status = 'failed';
      return;
    }

    const wants = new Set(record.page.formats);
    const { model } = record.page;
    const warnings = [result.warning, withheldHeadersWarning(record.withheldHeaders)].filter((text) => text !== null);
    const document = JSON.stringify({
      url: page.url,
      statusCode: result.statusCode,
      metadata: { ...page.metadata, contentType: result.contentType },
      ...(wants.has('markdown') ? { markdown: result.markdown } : {}),
      ...(wants.has('html') ? { html: result.html } : {}),
      ...(wants.has('rawText') ? { rawText: result.rawText } : {}),
      ...(wants.has('links') ? { links: result.links.map((link) => link.url) } : {}),
      ...(wants.has('screenshot') ? { screenshot: result.screenshot } : {}),
      ...(model?.json ? { json: result.json } : {}),
      ...(model?.summary ? { summary: result.summary } : {}),
      warning: warnings.length > 0 ? warnings.join(' ') : null,
    });
    const bytes = Buffer.byteLength(document);
    if (bytes > LIMITS.maxPageResultBytes) {
      page.status = 'failed';
      page.metadata.error = `The result is larger than ${LIMITS.maxPageResultBytes} bytes and was not stored.`;
      return;
    }
    if (record.bytes + bytes > LIMITS.maxJobBytes) {
      this.#stop(job, 'storage');
      return;
    }
    // Counted before the write so that pages finishing together cannot overshoot the limit.
    record.bytes += bytes;
    try {
      await this.#deps.store.writePage(record.id, index, document);
    } catch (error) {
      record.bytes -= bytes;
      throw error;
    }
    page.bytes = bytes;
    page.status = 'completed';
    const plan = record.crawl;
    if (plan && page.depth < plan.maxDepth && record.pages.length < plan.limit) {
      // A slow early page holds back the pages after it, so what they found is kept within a budget.
      const room = Math.max(0, LIMITS.maxPendingLinks - job.pendingLinks);
      const links = result.links.slice(0, room).map((link) => link.url);
      job.pendingLinks += links.length;
      job.links.set(index, links);
    }

    const hook = record.webhook;
    if (hook?.events.includes('page')) {
      this.#deps.webhooks.enqueue(
        record.id,
        hook.url,
        {
          type: `${EVENT_PREFIX[record.kind]}.page`,
          id: record.id,
          data: {
            pageId: String(index),
            url: page.url,
            statusCode: result.statusCode,
            contentUrl: this.#deps.contentUrl(record, index),
          },
        },
        true,
      );
    }
  }

  async #crawl(job: ActiveJob, plan: CrawlPlan): Promise<void> {
    const { record } = job;
    const { services } = this.#deps;
    const signal = job.controller.signal;
    const guard = services.urlGuard;
    const headers = fetchHeaders(services);
    const start = new URL(record.url);
    const scope = siteScope(start);
    const include = plan.includePaths.map((source, index) => compilePathPattern(source, `includePaths[${index}]`));
    const exclude = plan.excludePaths.map((source, index) => compilePathPattern(source, `excludePaths[${index}]`));
    const filtersPaths = include.length > 0 || exclude.length > 0;
    const seen = new Set<string>(record.pages.map((page) => page.url));

    const robotsByOrigin = new Map<string, Promise<RobotsRules>>();
    const robotsFor = (origin: string): Promise<RobotsRules> | null => {
      let rules = robotsByOrigin.get(origin);
      if (!rules && robotsByOrigin.size < MAX_CRAWL_ORIGINS) {
        rules = fetchRobots(guard, origin, { signal, headers });
        // Awaited where it is used; this only keeps a stop from surfacing as an unhandled rejection.
        rules.catch(() => undefined);
        robotsByOrigin.set(origin, rules);
      }
      return rules ?? null;
    };

    const admits = async (url: URL): Promise<boolean> => {
      const inScope =
        scope.isSameSite(url) || (plan.allowSubdomains && scope.isUnderParent(url)) || plan.allowExternalLinks;
      if (!inScope || looksLikeAsset(url)) return false;
      const path = pathForMatching(url);
      if (filtersPaths && path.length > LIMITS.pathPatternMaxInput) return false;
      if (include.length > 0 && !include.some((pattern) => pattern.test(path))) return false;
      if (exclude.some((pattern) => pattern.test(path))) return false;
      const robots = robotsFor(url.origin);
      return robots !== null && (await robots).isAllowed(`${url.pathname}${url.search}`);
    };

    /** Adds candidates to the page list until it is full, sharing the processor while it filters. */
    const register = async (candidates: readonly string[], depth: number): Promise<void> => {
      let sliceStart = performance.now();
      for (const candidate of candidates) {
        if (record.pages.length >= plan.limit) return;
        const url = candidate.length <= LIMITS.maxUrlLength ? parseHttpUrl(candidate) : null;
        if (!url) continue;
        const key = canonicalUrl(url);
        if (seen.has(key)) continue;
        const admitted = await admits(url);
        // Refused URLs are remembered only while there is room; a page in the list always is.
        if (admitted || seen.size < LIMITS.maxSeenUrls) seen.add(key);
        if (admitted) record.pages.push(newPage(key, depth));
        if (performance.now() - sliceStart > FILTER_SLICE_MS) {
          await yieldToEventLoop();
          throwIfAborted(signal);
          sliceStart = performance.now();
        }
      }
    };

    // The start origin's robots.txt is read in every mode: its rules apply to the links that follow.
    const startRobots = await (robotsFor(start.origin) ?? Promise.resolve(null));
    if (plan.sitemap !== 'skip') {
      const survey = await surveySitemaps(guard, sitemapCandidates(start.origin, startRobots?.sitemaps ?? []), {
        signal,
        headers,
        maxUrls: LIMITS.sitemapMaxLocations,
      });
      if (plan.sitemap === 'force' && !survey.found) {
        const first = record.pages[0];
        job.failure = 'No sitemap was found, and "sitemap": "force" allows no other source of URLs.';
        if (first) {
          first.status = 'failed';
          first.metadata.scrapedAt = new Date().toISOString();
          first.metadata.error = job.failure;
        }
        return;
      }
      // Sitemap entries count as one link away from the start page.
      if (plan.maxDepth >= 1) await register(survey.urls, 1);
    }

    const followsLinks = plan.sitemap !== 'force';
    await this.#drain(job, async (index) => {
      const links = job.links.get(index);
      const page = record.pages[index];
      job.links.delete(index);
      job.pendingLinks -= links?.length ?? 0;
      if (links && page && followsLinks) await register(links, page.depth + 1);
    });
  }
}
