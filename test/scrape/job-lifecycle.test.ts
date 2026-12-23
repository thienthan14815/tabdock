import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { assertNoLeaks } from '../helpers/leak-check.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { assertJsonError, call, pathOf, waitForJob, type JobStarted, type JobState } from './support.ts';

interface StoredJob {
  id: string;
  status: string;
  error: string | null;
  completedAt: string | null;
  expiresAt: string | null;
  pages: Array<{ status: string }>;
}

interface CrawlList {
  crawls: Array<{ id: string; status: string }>;
}

/**
 * Jobs are kept on disk, so these tests run several servers, one after the other, on one data
 * directory that outlives each of them.
 */
describe('job storage across server runs', () => {
  let site: FixtureSite;
  let dataDir: string;
  let server: TestServer | null = null;
  let batchId = '';
  let crawlId = '';
  let contentPath = '';

  const boot = async (): Promise<TestServer> => {
    server = await startTestServer({ DATA_DIR: dataDir });
    return server;
  };
  /** Stops the server and checks the shared data directory, which the helper's own check does not know. */
  const halt = async (): Promise<void> => {
    const stopping = server;
    server = null;
    if (!stopping) return;
    await stopping.close();
    await assertNoLeaks(stopping.services, dataDir);
  };
  const jobFile = (id: string): string => join(dataDir, 'scrape', id, 'job.json');
  const readJob = async (id: string): Promise<StoredJob> =>
    JSON.parse(await readFile(jobFile(id), 'utf8')) as StoredJob;
  const editJob = async (id: string, change: (job: StoredJob) => void): Promise<void> => {
    const job = await readJob(id);
    change(job);
    await writeFile(jobFile(id), JSON.stringify(job));
  };

  before(async () => {
    site = await startFixtureSite();
    dataDir = await mkdtemp(join(tmpdir(), 'tabdock-jobs-'));
  });

  after(async () => {
    try {
      await halt();
    } finally {
      await site.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    }
  });

  test('server shutdown stops a job, closes its browser and records where it stopped', async () => {
    const running = await boot();
    const finished = await call<JobStarted>(running, 'POST', '/crawl', {
      url: site.url('/plain'),
      sitemap: 'skip',
      maxDepth: 0,
    });
    crawlId = finished.body.id;
    const crawl = await waitForJob(running, `/crawl/${crawlId}`);
    assert.equal(crawl.status, 'completed');
    contentPath = pathOf(crawl.data[0]?.contentUrl ?? '');

    // Four pages that each hold a browser open for a long time, and two more that wait their turn.
    const started = await call<JobStarted>(running, 'POST', '/batch-scrape', {
      urls: [1, 2, 3, 4, 5, 6].map((n) => site.url(`/article?copy=${n}`)),
      waitFor: 25_000,
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    batchId = started.body.id;
    await waitFor(() => running.services.browsers.list().length > 0, 30_000);
    assert.ok(running.services.limiter.running >= 1);

    const stoppingAt = Date.now();
    await running.app.close();
    assert.ok(Date.now() - stoppingAt < 15_000, 'shutdown does not wait for the pages to finish');
    assert.equal(running.services.limiter.running, 0);
    assert.equal(running.services.browsers.list().length, 0);
    await halt();

    const stored = await readJob(batchId);
    assert.equal(stored.status, 'failed');
    assert.equal(stored.error, 'The server stopped before this job finished.');
    assert.notEqual(stored.completedAt, null);
    assert.deepEqual(
      stored.pages.map((page) => page.status),
      Array.from({ length: 6 }, () => 'cancelled'),
    );
  });

  test('a new server still knows the jobs of the previous one', async () => {
    const next = await boot();
    const batch = await call<JobState>(next, 'GET', `/batch-scrape/${batchId}`);
    assert.equal(batch.status, 200);
    assert.deepEqual([batch.body.status, batch.body.total, batch.body.completed], ['failed', 6, 0]);
    assert.match(batch.body.error ?? '', /server stopped/);
    assertJsonError(
      await call(next, 'DELETE', `/batch-scrape/${batchId}`),
      409,
      /already ended with the status "failed"/,
    );

    const list = await call<CrawlList>(next, 'GET', '/crawl');
    assert.deepEqual(
      list.body.crawls.map((job) => [job.id, job.status]),
      [[crawlId, 'completed']],
    );
    // A content link from before the restart keeps working: its secret is stored with the job.
    const stored = await call<{ markdown: string }>(next, 'GET', contentPath);
    assert.equal(stored.status, 200);
    assert.equal(stored.body.markdown, 'plain text body');
    await halt();
  });

  test('a job that was cut off without a shutdown is closed at the next start', async () => {
    await editJob(batchId, (job) => {
      job.status = 'in-progress';
      job.error = null;
      job.completedAt = null;
      job.expiresAt = null;
      for (const page of job.pages) page.status = 'in-progress';
    });
    const next = await boot();
    const batch = await call<JobState>(next, 'GET', `/batch-scrape/${batchId}`);
    assert.equal(batch.body.status, 'failed');
    assert.match(batch.body.error ?? '', /server stopped before this job finished/);
    assert.notEqual(batch.body.expiresAt, null);
    assert.ok(batch.body.data.every((entry) => entry.status === 'cancelled'));
    await halt();
  });

  test('expired results answer 410, leave the listing and are removed later', async () => {
    await editJob(crawlId, (job) => {
      job.expiresAt = new Date(Date.now() - 60_000).toISOString();
    });
    const next = await boot();
    const gone = assertJsonError(await call(next, 'GET', `/crawl/${crawlId}`), 410, /have expired/);
    assert.deepEqual([gone.id, gone.status], [crawlId, 'completed']);
    assertJsonError(await call(next, 'DELETE', `/crawl/${crawlId}`), 410);
    assertJsonError(await call(next, 'GET', contentPath), 410);
    assert.deepEqual((await call<CrawlList>(next, 'GET', '/crawl')).body.crawls, []);
    assert.ok((await readdir(join(dataDir, 'scrape'))).includes(crawlId));
    await halt();

    // Past the grace period the files go, and the job is simply unknown.
    await editJob(crawlId, (job) => {
      job.expiresAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    });
    await writeFile(join(dataDir, 'scrape', 'not-a-job.txt'), 'left alone');
    const last = await boot();
    assertJsonError(await call(last, 'GET', `/crawl/${crawlId}`), 404);
    assert.deepEqual((await readdir(join(dataDir, 'scrape'))).sort(), [batchId, 'not-a-job.txt'].sort());
    assert.equal((await call<JobState>(last, 'GET', `/batch-scrape/${batchId}`)).status, 200);
    await halt();
  });
});
