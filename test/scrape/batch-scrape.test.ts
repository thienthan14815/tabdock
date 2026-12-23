import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import {
  addStallingPage,
  assertJsonError,
  call,
  closeAll,
  hits,
  pathOf,
  pathsOf,
  scriptRenderedPage,
  waitForJob,
  type JobStarted,
  type JobState,
} from './support.ts';

interface StoredPage {
  url: string;
  statusCode: number;
  metadata: { title: string | null; contentType: string | null };
  markdown?: string;
  links?: string[];
  screenshot?: string;
  html?: string;
  warning: string | null;
}

interface Notification {
  type: string;
  id: string;
  data: Record<string, unknown>;
}

const CONCURRENT = 2;

describe('batch scrape jobs', () => {
  let server: TestServer;
  let site: FixtureSite;
  const notifications: Notification[] = [];

  before(async () => {
    site = await startFixtureSite();
    for (const n of [1, 2, 3, 4, 5, 6]) {
      site.route(`/render/${n}`, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(scriptRenderedPage(`Rendered ${n}`, `Script text ${n}.`));
      });
    }
    addStallingPage(site, '/stall');
    site.route('/hook', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      notifications.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Notification);
      res.writeHead(200);
      res.end('ok');
    });
    server = await startTestServer({ CONCURRENT: String(CONCURRENT) });
  });

  after(async () => {
    await closeAll(server, site);
  });

  const start = async (body: Record<string, unknown>): Promise<JobStarted> => {
    const answer = await call<JobStarted>(server, 'POST', '/batch-scrape', body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.success, true);
    assert.match(answer.body.id, /^batch_[0-9a-f-]{36}$/);
    assert.equal(answer.body.url, `${server.http}/batch-scrape/${answer.body.id}`);
    return answer.body;
  };
  const finish = (id: string): Promise<JobState> => waitForJob(server, `/batch-scrape/${id}`);
  const stored = async (state: JobState, index: number): Promise<StoredPage> => {
    const answer = await call<StoredPage>(server, 'GET', pathOf(state.data[index]?.contentUrl ?? ''));
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };

  test('collects good pages and records failing and blocked ones as entries', async () => {
    const before = hits(site, '/status/500');
    const started = await start({
      urls: [
        site.url('/article'),
        'not a url',
        site.url('/plain'),
        site.url('/status/404'),
        site.url('/status/500'),
        site.url('/redirect?to=file:///etc/passwd'),
        'ftp://example.com/file',
        site.url('/article'),
        site.url('/article#tides'),
      ],
      formats: ['markdown', 'links'],
      webhook: { url: site.url('/hook') },
    });
    assert.deepEqual(started.invalidURLs, ['not a url', 'ftp://example.com/file']);

    const state = await finish(started.id);
    assert.equal(state.status, 'completed');
    assert.deepEqual([state.total, state.completed, state.failed], [5, 2, 3]);
    assert.deepEqual(pathsOf(state), ['/article', '/plain', '/status/404', '/status/500', '/redirect']);
    assert.deepEqual(
      state.data.map((entry) => entry.status),
      ['completed', 'completed', 'failed', 'failed', 'failed'],
    );
    const [, , gone, broken, blocked] = state.data;
    assert.deepEqual([gone?.metadata.statusCode, broken?.metadata.statusCode], [404, 500]);
    assert.match(gone?.metadata.error ?? '', /HTTP 404/);
    assert.equal(blocked?.metadata.statusCode, null);
    assert.match(blocked?.metadata.error ?? '', /^The URL is not allowed: Only http and https URLs can be fetched\./);
    assert.equal(blocked?.contentUrl, null);
    // One retry for the page that might recover, none for the others.
    assert.equal(hits(site, '/status/500') - before, 2);

    const article = await stored(state, 0);
    assert.match(article.markdown ?? '', /^# An Article About Harbours/);
    assert.deepEqual(article.links, [site.url('/'), site.url('/page/2')]);
    assert.equal(article.html, undefined);
    assert.equal(article.screenshot, undefined);
    assert.equal((await stored(state, 1)).markdown, 'plain text body');

    await waitFor(() => notifications.length > 0, 20_000);
    assert.deepEqual(notifications, [
      {
        type: 'batch_scrape.completed',
        id: started.id,
        data: { url: site.url('/article'), status: 'completed', total: 5, completed: 2, failed: 3 },
      },
    ]);
  });

  test('keeps browser work within the concurrency limit while interactive requests go on', async () => {
    let mostRunning = 0;
    let mostBrowsers = 0;
    const sampler = setInterval(() => {
      mostRunning = Math.max(mostRunning, server.services.limiter.running);
      mostBrowsers = Math.max(mostBrowsers, server.services.browsers.list().length);
    }, 10);
    try {
      const started = await start({
        urls: [1, 2, 3, 4, 5, 6].map((n) => site.url(`/render/${n}`)),
        formats: ['markdown', 'screenshot'],
        screenshotOptions: { type: 'jpeg', quality: 30, fullPage: false },
      });
      await waitFor(() => server.services.browsers.list().length > 0, 30_000, 5);
      // Interactive sessions arrive while the job is busy; they must be served, not starved.
      const interactive = await Promise.all(
        [1, 2].map(() =>
          call<{ ok: boolean; screenshot: string | null }>(server, 'POST', '/smart-scrape', {
            url: site.url('/article'),
            formats: ['screenshot'],
          }),
        ),
      );
      for (const answer of interactive) {
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        assert.equal(answer.body.ok, true);
      }

      const state = await finish(started.id);
      assert.equal(state.status, 'completed');
      assert.deepEqual([state.total, state.completed, state.failed], [6, 6, 0]);
      const third = await stored(state, 2);
      assert.match(third.markdown ?? '', /# Rendered 3\n\nScript text 3\./);
      assert.deepEqual([...Buffer.from(third.screenshot ?? '', 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff]);
    } finally {
      clearInterval(sampler);
    }
    assert.ok(mostRunning >= 1, 'the job used a session slot');
    assert.ok(mostRunning <= CONCURRENT, `at most ${CONCURRENT} sessions ran at once, saw ${mostRunning}`);
    assert.ok(mostBrowsers <= CONCURRENT, `at most ${CONCURRENT} browsers were open at once, saw ${mostBrowsers}`);
    assert.equal(server.services.limiter.running, 0);
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('cancels a batch and announces it to a webhook that listens for failures', async () => {
    notifications.length = 0;
    const started = await start({
      urls: [1, 2, 3, 4, 5, 6].map((n) => site.url(`/stall?batch=${n}`)),
      webhook: { url: site.url('/hook'), events: ['failed'] },
    });
    await waitFor(() => hits(site, '/stall') >= 4, 30_000);
    const cancelled = await call<{ status: string }>(server, 'DELETE', `/batch-scrape/${started.id}`);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.body, { status: 'cancelled' });

    const state = (await call<JobState>(server, 'GET', `/batch-scrape/${started.id}`)).body;
    assert.equal(state.status, 'cancelled');
    assert.ok(state.data.every((entry) => entry.status === 'cancelled'));
    assert.equal(hits(site, '/stall'), 4);
    assertJsonError(await call(server, 'DELETE', `/batch-scrape/${started.id}`), 409);

    await waitFor(() => notifications.length > 0, 20_000);
    assert.equal(notifications[0]?.type, 'batch_scrape.failed');
    assert.deepEqual([notifications[0]?.data.status, notifications[0]?.data.success], ['cancelled', false]);
    assert.match(String(notifications[0]?.data.error), /cancelled/);
  });

  test('runs a bounded number of jobs at a time', async () => {
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) ids.push((await start({ urls: [site.url(`/stall?job=${n}`)] })).id);
    const refused = await call(server, 'POST', '/batch-scrape', { urls: [site.url('/article')] });
    assertJsonError(refused, 429, /at most 5 crawl and batch scrape jobs at a time/);
    const crawlRefused = await call(server, 'POST', '/crawl', { url: site.url('/article') });
    assertJsonError(crawlRefused, 429);

    for (const id of ids) assert.equal((await call(server, 'DELETE', `/batch-scrape/${id}`)).status, 200);
    const accepted = await start({ urls: [site.url('/plain')] });
    assert.equal((await finish(accepted.id)).status, 'completed');
  });

  test('refuses invalid requests with a JSON 400', async () => {
    const url = site.url('/article');
    const cases: Array<[unknown, RegExp]> = [
      [
        { urls: [url], scrapeOptions: { formats: ['markdown'] } },
        /at the top level of the body, not inside "scrapeOptions"/,
      ],
      [{ urls: [url], retries: 2 }, /unknown property "retries"/],
      [{}, /missing "urls"/],
      [{ urls: [] }, /urls/],
      [{ urls: [url, 7] }, /urls/],
      [{ urls: Array.from({ length: 1001 }, (_, n) => `${url}?n=${n}`) }, /urls/],
      [{ urls: [url, 'nope'], ignoreInvalidURLs: false }, /"urls\[1\]" is not an absolute http or https URL/],
      [{ urls: ['nope', 'mailto:a@example.com'] }, /contains no valid http or https URL/],
      [{ urls: [url], jsonOptions: { prompt: 'x' } }, /only valid when "formats" contains "json"/],
      [{ urls: [url], formats: ['pdf'] }, /must be one of/],
      [{ urls: [url], proxy: 'residential' }, /"proxy" is not supported/],
      [
        { urls: [url], screenshotOptions: { type: 'png', quality: 50 }, formats: ['screenshot'] },
        /only applies to the "jpeg" type/,
      ],
      [{ urls: [url], webhook: { url: 'javascript:alert(1)' } }, /"webhook.url" must be an absolute http\(s\) URL/],
    ];
    for (const [body, message] of cases)
      assertJsonError(await call(server, 'POST', '/batch-scrape', body), 400, message);
    assertJsonError(
      await call(server, 'POST', '/batch-scrape?proxyCountry=us', { urls: [url] }),
      400,
      /"proxyCountry" is not supported/,
    );

    const crawlId = 'crawl_00000000-0000-4000-8000-000000000000';
    assertJsonError(await call(server, 'GET', `/batch-scrape/${crawlId}`), 400, /belongs to a crawl job/);
    assertJsonError(
      await call(server, 'GET', '/batch-scrape/batch_00000000-0000-4000-8000-000000000000'),
      404,
      /no batch scrape job with this id/,
    );
    // There is no listing of batch jobs.
    assert.equal((await call(server, 'GET', '/batch-scrape')).status, 405);
  });
});
