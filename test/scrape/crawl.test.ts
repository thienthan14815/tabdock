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
  waitForJob,
  type Answer,
  type JobStarted,
  type JobState,
} from './support.ts';

const TOKEN = 'crawl-test-token';

interface Notification {
  type: string;
  id: string;
  data: Record<string, unknown>;
}

interface StoredPage {
  url: string;
  statusCode: number;
  metadata: { title: string | null; sourceURL: string; contentType: string | null; error: string | null };
  markdown?: string;
  html?: string;
  rawText?: string;
  warning: string | null;
}

interface CrawlList {
  crawls: Array<{
    id: string;
    url: string;
    status: string;
    total: number;
    completed: number;
    createdAt: string;
    completedAt: string | null;
  }>;
  nextCursor: string | null;
}

function page(body: string): string {
  return `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`;
}

describe('crawl jobs', () => {
  let server: TestServer;
  let site: FixtureSite;
  /** A second site without robots.txt and without a sitemap. */
  let bare: FixtureSite;
  const notifications: Notification[] = [];

  before(async () => {
    site = await startFixtureSite();
    bare = await startFixtureSite();
    for (const path of ['/robots.txt', '/sitemap.xml']) {
      bare.route(path, (_req, res) => {
        res.writeHead(404);
        res.end();
      });
    }
    const html = (path: string, body: string): void =>
      site.route(path, (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page(body));
      });
    html(
      '/garden',
      '<h1>Garden</h1><a href="/private/diary">Diary</a> <a href="/public/notes">Notes</a> <a href="/pixel.png">Image</a>',
    );
    html('/private/diary', '<p>Nobody should read this.</p>');
    html('/public/notes', '<p>Notes for everyone.</p>');
    html('/shaky', '<h1>Shaky</h1><a href="/status/500">Broken</a> <a href="/status/404">Gone</a>');
    html('/border', `<h1>Border</h1><a href="${bare.url('/page/1')}">Abroad</a> <a href="/page/5">Home turf</a>`);
    html(
      '/waiting-room',
      [1, 2, 3, 4, 5, 6].map((n) => `<a href="/stall?n=${n}">Slow ${n}</a>`).join(' ') + '<h1>Waiting room</h1>',
    );
    addStallingPage(site, '/stall');
    site.route('/hook', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      assert.equal(req.headers['content-type'], 'application/json');
      notifications.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Notification);
      res.writeHead(204);
      res.end();
    });
    let flakyCalls = 0;
    site.route('/flaky-hook', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      flakyCalls += 1;
      if (flakyCalls > 1) notifications.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Notification);
      res.writeHead(flakyCalls > 1 ? 204 : 500);
      res.end();
    });
    site.route('/moved-hook', (req, res) => {
      req.resume();
      res.writeHead(307, { Location: '/hook' });
      res.end();
    });
    server = await startTestServer({ TOKEN });
  });

  after(async () => {
    await closeAll(server, site, bare);
  });

  const withToken = (path: string): string => `${path}${path.includes('?') ? '&' : '?'}token=${TOKEN}`;
  const api = <T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<Answer<T>> =>
    call<T>(server, method, withToken(path), body);
  const start = async (body: Record<string, unknown>): Promise<JobStarted> => {
    const answer = await api<JobStarted>('POST', '/crawl', body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.success, true);
    assert.match(answer.body.id, /^crawl_[0-9a-f-]{36}$/);
    assert.equal(answer.body.url, `${server.http}/crawl/${answer.body.id}`);
    return answer.body;
  };
  const finish = (id: string): Promise<JobState> => waitForJob(server, withToken(`/crawl/${id}`));
  const crawl = async (body: Record<string, unknown>): Promise<JobState> => finish((await start(body)).id);

  test('follows links breadth-first and stores every page', async () => {
    const { id } = await start({
      url: site.url('/page/1'),
      sitemap: 'skip',
      delay: 0,
      scrapeOptions: { formats: ['markdown', 'html', 'rawText'] },
    });
    const running = await api<JobState>('GET', `/crawl/${id}`);
    assert.equal(running.status, 200);
    if (running.body.status === 'in-progress') assert.equal(running.body.expiresAt, null);

    const state = await finish(id);
    assert.equal(state.status, 'completed');
    assert.deepEqual(pathsOf(state), [
      '/page/1',
      '/page/2',
      '/page/3',
      '/',
      '/page/4',
      '/page/5',
      '/plain',
      '/article',
    ]);
    assert.deepEqual([state.total, state.completed, state.failed], [8, 8, 0]);
    assert.equal(state.next, null);
    assert.equal(state.error, undefined);
    const lifetime = Date.parse(state.expiresAt ?? '') - Date.now();
    assert.ok(lifetime > 23 * 3_600_000 && lifetime <= 24 * 3_600_000, `expires in ${lifetime} ms`);

    const second = state.data[1];
    assert.ok(second);
    assert.equal(second.status, 'completed');
    assert.equal(second.metadata.title, 'Page 2');
    assert.equal(second.metadata.statusCode, 200);
    assert.equal(second.metadata.error, null);
    assert.ok(Math.abs(Date.parse(second.metadata.scrapedAt ?? '') - Date.now()) < 120_000);

    // Content links work without the API token and never contain it.
    assert.ok(second.contentUrl?.startsWith(`${server.http}/crawl/${id}/content/1?expires=`));
    assert.ok(!JSON.stringify(state).includes(TOKEN));
    const stored = await call<StoredPage>(server, 'GET', pathOf(second.contentUrl ?? ''));
    assert.equal(stored.status, 200);
    assert.equal(stored.body.url, site.url('/page/2'));
    assert.equal(stored.body.statusCode, 200);
    assert.equal(stored.body.metadata.title, 'Page 2');
    assert.match(stored.body.metadata.contentType ?? '', /text\/html/);
    assert.match(stored.body.markdown ?? '', /^# Page 2\n\nContent of page 2\./);
    assert.match(stored.body.html ?? '', /<h1>Page 2<\/h1>/);
    assert.match(stored.body.rawText ?? '', /Content of page 2\./);
    assert.equal(stored.body.warning, null);

    const plain = await call<StoredPage>(server, 'GET', pathOf(state.data[6]?.contentUrl ?? ''));
    assert.equal(plain.body.markdown, 'plain text body');
  });

  test('pages through the results with skip and limit', async () => {
    const { id } = await start({ url: site.url('/page/1'), sitemap: 'skip', delay: 0, maxDepth: 2 });
    const state = await finish(id);
    assert.equal(state.total, 8);

    const seen: string[] = [];
    let next: string | null = `${server.http}/crawl/${id}?limit=3`;
    const sizes: number[] = [];
    while (next !== null) {
      assert.ok(!next.includes('token'));
      const part: Answer<JobState> = await api<JobState>('GET', pathOf(next));
      assert.equal(part.status, 200);
      assert.equal(part.body.total, 8);
      sizes.push(part.body.data.length);
      seen.push(...pathsOf(part.body));
      next = part.body.next;
    }
    assert.deepEqual(sizes, [3, 3, 2]);
    assert.deepEqual(seen, pathsOf(state));

    const tail = await api<JobState>('GET', `/crawl/${id}?skip=6`);
    assert.deepEqual(pathsOf(tail.body), ['/plain', '/article']);
    assert.equal(tail.body.next, null);
    const beyond = await api<JobState>('GET', `/crawl/${id}?skip=50`);
    assert.deepEqual(beyond.body.data, []);

    assertJsonError(await api('GET', `/crawl/${id}?skip=-1`), 400, /"skip" must be a whole number/);
    assertJsonError(await api('GET', `/crawl/${id}?limit=0`), 400, /"limit" must be a whole number/);
    assertJsonError(await api('GET', `/crawl/${id}?page=2`), 400, /Unknown query parameter "page"/);
  });

  test('stops at maxDepth', async () => {
    const one = await crawl({ url: site.url('/page/1'), sitemap: 'skip', delay: 0, maxDepth: 1 });
    assert.deepEqual(pathsOf(one), ['/page/1', '/page/2', '/page/3', '/']);
    const zero = await crawl({ url: site.url('/page/1'), delay: 0, maxDepth: 0 });
    assert.deepEqual(pathsOf(zero), ['/page/1']);
  });

  test('stops at the page limit and paces its requests', async () => {
    const before = site.requests.length;
    const startedAt = Date.now();
    const state = await crawl({ url: site.url('/page/1'), sitemap: 'skip', limit: 3, delay: 300 });
    assert.ok(Date.now() - startedAt >= 600, 'three pages 300 ms apart take at least 600 ms');
    assert.deepEqual(pathsOf(state), ['/page/1', '/page/2', '/page/3']);
    assert.deepEqual([state.total, state.completed], [3, 3]);
    const requested = site.requests.slice(before).map((request) => request.path);
    assert.deepEqual(requested.sort(), ['/page/1', '/page/2', '/page/3', '/robots.txt']);
  });

  test('obeys robots.txt and skips files that are not pages', async () => {
    const before = hits(site, '/robots.txt');
    const state = await crawl({ url: site.url('/garden'), sitemap: 'skip', delay: 0 });
    assert.deepEqual(pathsOf(state), ['/garden', '/public/notes']);
    assert.equal(hits(site, '/private/diary'), 0);
    assert.equal(hits(site, '/robots.txt'), before + 1);

    // The start page is the caller's explicit choice, so it is collected even when robots.txt excludes it.
    const direct = await crawl({ url: site.url('/private/diary'), sitemap: 'skip', delay: 0 });
    assert.deepEqual([direct.status, direct.completed], ['completed', 1]);
  });

  test('adds sitemap URLs, or uses the sitemap alone when forced', async () => {
    const auto = await crawl({ url: site.url('/plain'), delay: 0, maxDepth: 1 });
    assert.deepEqual(pathsOf(auto), ['/plain', '/', '/article', '/page/1', '/page/2']);

    const forced = await crawl({ url: site.url('/plain'), delay: 0, sitemap: 'force' });
    assert.deepEqual(pathsOf(forced), ['/plain', '/', '/article', '/page/1', '/page/2']);
    assert.equal(forced.status, 'completed');

    const missing = await crawl({ url: bare.url('/page/1'), delay: 0, sitemap: 'force' });
    assert.equal(missing.status, 'failed');
    assert.match(missing.error ?? '', /No sitemap was found/);
    assert.deepEqual([missing.total, missing.completed, missing.failed], [1, 0, 1]);
    assert.match(missing.data[0]?.metadata.error ?? '', /No sitemap was found/);
    assert.equal(hits(bare, '/page/1'), 0);
  });

  test('filters URL paths with include and exclude patterns', async () => {
    const state = await crawl({
      url: site.url('/page/1'),
      sitemap: 'skip',
      delay: 0,
      includePaths: ['^/page/\\d+$'],
      excludePaths: ['/page/4$'],
    });
    assert.deepEqual(pathsOf(state), ['/page/1', '/page/2', '/page/3', '/page/5']);

    // The start page is visited even when the patterns would leave it out.
    const outside = await crawl({ url: site.url('/page/1'), sitemap: 'skip', delay: 0, includePaths: ['^/article$'] });
    assert.deepEqual(pathsOf(outside), ['/page/1']);

    for (const pattern of ['*.pdf', '(?=a)b', '(a', 'a{2000}', '(a)\\1']) {
      const refused = await api('POST', '/crawl', { url: site.url('/page/1'), includePaths: [pattern] });
      assertJsonError(refused, 400, /includePaths\[0\]/);
    }
  });

  test('stays on the start site unless external links are allowed', async () => {
    const home = await crawl({ url: site.url('/border'), sitemap: 'skip', delay: 0, maxDepth: 1 });
    assert.deepEqual(pathsOf(home), ['/border', '/page/5']);
    assert.equal(hits(bare, '/page/1'), 0);

    const abroad = await crawl({
      url: site.url('/border'),
      sitemap: 'skip',
      delay: 0,
      maxDepth: 1,
      allowExternalLinks: true,
    });
    assert.deepEqual(
      abroad.data.map((entry) => entry.metadata.sourceURL),
      [site.url('/border'), bare.url('/page/1'), site.url('/page/5')],
    );
    assert.equal(hits(bare, '/page/1'), 1);
  });

  test('records failed pages and retries the ones worth retrying', async () => {
    const before = [hits(site, '/status/500'), hits(site, '/status/404')];
    const state = await crawl({ url: site.url('/shaky'), sitemap: 'skip', delay: 0, maxRetries: 2 });
    assert.equal(state.status, 'completed');
    assert.deepEqual([state.total, state.completed, state.failed], [3, 1, 2]);
    const [, broken, gone] = state.data;
    assert.deepEqual([broken?.status, broken?.metadata.statusCode], ['failed', 500]);
    assert.match(broken?.metadata.error ?? '', /HTTP 500/);
    assert.equal(broken?.contentUrl, null);
    assert.deepEqual([gone?.status, gone?.metadata.statusCode], ['failed', 404]);
    assert.equal(hits(site, '/status/500') - (before[0] ?? 0), 3);
    assert.equal(hits(site, '/status/404') - (before[1] ?? 0), 1);
  });

  test('cancels a running job and stops its outstanding requests', async () => {
    const { id } = await start({ url: site.url('/waiting-room'), sitemap: 'skip', delay: 0 });
    await waitFor(() => hits(site, '/stall') >= 4, 30_000);
    const cancelled = await api<{ status: string }>('DELETE', `/crawl/${id}`);
    assert.equal(cancelled.status, 200);
    assert.deepEqual(cancelled.body, { status: 'cancelled' });

    const state = (await api<JobState>('GET', `/crawl/${id}`)).body;
    assert.equal(state.status, 'cancelled');
    assert.deepEqual([state.total, state.completed, state.failed], [7, 1, 0]);
    assert.deepEqual(
      state.data.map((entry) => entry.status),
      ['completed', 'cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled'],
    );
    assert.notEqual(state.expiresAt, null);
    assert.equal(state.error, undefined);

    // Four pages were in flight; the other two were never requested, and still are not.
    const requested = hits(site, '/stall');
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(hits(site, '/stall'), requested);
    assert.equal(requested, 4);

    const again = assertJsonError(
      await api('DELETE', `/crawl/${id}`),
      409,
      /already ended with the status "cancelled"/,
    );
    assert.deepEqual([again.id, again.status], [id, 'cancelled']);
  });

  test('notifies a webhook about pages and about the end of the job', async () => {
    notifications.length = 0;
    const { id } = await start({
      url: site.url('/page/4'),
      sitemap: 'skip',
      delay: 0,
      maxDepth: 1,
      includePaths: ['^/page/'],
      webhook: { url: site.url('/hook'), events: ['page', 'completed', 'failed'] },
    });
    const state = await finish(id);
    assert.deepEqual(pathsOf(state), ['/page/4', '/page/5']);
    await waitFor(() => notifications.some((entry) => entry.type === 'crawl.completed'), 20_000);

    assert.deepEqual(
      notifications.map((entry) => entry.type),
      ['crawl.page', 'crawl.page', 'crawl.completed'],
    );
    assert.ok(notifications.every((entry) => entry.id === id));
    const first = notifications[0]?.data ?? {};
    assert.deepEqual([first.pageId, first.url, first.statusCode], ['0', site.url('/page/4'), 200]);
    const stored = await call<StoredPage>(server, 'GET', pathOf(String(first.contentUrl)));
    assert.match(stored.body.markdown ?? '', /# Page 4/);
    assert.deepEqual(notifications[2]?.data, {
      url: site.url('/page/4'),
      status: 'completed',
      total: 2,
      completed: 2,
      failed: 0,
    });
    assert.ok(!JSON.stringify(notifications).includes(TOKEN));

    // By default only the end of a successful job is announced; a failure needs the "failed" event.
    notifications.length = 0;
    await crawl({ url: bare.url('/page/1'), sitemap: 'force', webhook: { url: site.url('/hook') } });
    await crawl({
      url: bare.url('/page/1'),
      sitemap: 'force',
      webhook: { url: site.url('/hook'), events: ['failed'] },
    });
    await waitFor(() => notifications.length > 0, 20_000);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.type, 'crawl.failed');
    assert.equal(notifications[0]?.data.success, false);
    assert.equal(notifications[0]?.data.status, 'failed');
    assert.match(String(notifications[0]?.data.error), /No sitemap was found/);
  });

  test('retries a webhook that fails and does not follow its redirects', async () => {
    const job = { url: site.url('/page/5'), sitemap: 'skip', delay: 0, maxDepth: 0 };
    notifications.length = 0;
    await crawl({ ...job, webhook: { url: site.url('/flaky-hook') } });
    await waitFor(() => notifications.length > 0, 20_000);
    assert.equal(hits(site, '/flaky-hook'), 2);
    assert.equal(notifications[0]?.type, 'crawl.completed');

    notifications.length = 0;
    const hooked = hits(site, '/hook');
    await crawl({ ...job, webhook: { url: site.url('/moved-hook') } });
    await waitFor(() => hits(site, '/moved-hook') === 3, 30_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(hits(site, '/moved-hook'), 3);
    assert.equal(hits(site, '/hook'), hooked);
    assert.deepEqual(notifications, []);
  });

  test('lists crawl jobs newest first, by status and in parts', async () => {
    const all = await api<CrawlList>('GET', '/crawl?limit=100');
    assert.equal(all.status, 200);
    assert.equal(all.body.nextCursor, null);
    const ids = all.body.crawls.map((job) => job.id);
    assert.ok(ids.length >= 10);
    const created = all.body.crawls.map((job) => job.createdAt);
    assert.deepEqual(created, [...created].sort().reverse());
    const newest = all.body.crawls[0];
    assert.deepEqual(Object.keys(newest ?? {}).sort(), [
      'completed',
      'completedAt',
      'createdAt',
      'id',
      'status',
      'total',
      'url',
    ]);

    const collected: string[] = [];
    let cursor: string | null = null;
    do {
      const part: Answer<CrawlList> = await api<CrawlList>(
        'GET',
        `/crawl?limit=4${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      assert.ok(part.body.crawls.length <= 4);
      collected.push(...part.body.crawls.map((job) => job.id));
      cursor = part.body.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(collected, ids);

    const cancelled = await api<CrawlList>('GET', '/crawl?status=cancelled');
    assert.deepEqual(
      cancelled.body.crawls.map((job) => [job.status, new URL(job.url).pathname]),
      [['cancelled', '/waiting-room']],
    );
    assert.deepEqual((await api<CrawlList>('GET', '/crawl?status=in-progress')).body.crawls, []);

    assertJsonError(await api('GET', '/crawl?status=done'), 400, /"status" must be one of/);
    assertJsonError(await api('GET', '/crawl?cursor=abc'), 400, /"cursor" is not a value/);
    assertJsonError(await api('GET', '/crawl?limit=101'), 400, /"limit" must be a whole number from 1 to 100/);
    assertJsonError(await api('GET', '/crawl?order=asc'), 400, /Unknown query parameter "order"/);
  });

  test('refuses invalid requests, unknown jobs and forged content links', async () => {
    const url = site.url('/page/1');
    const cases: Array<[unknown, RegExp]> = [
      [{ url, depth: 3 }, /unknown property "depth"/],
      [{ url, scrapeOptions: { format: 'markdown' } }, /unknown property "format"/],
      [{}, /missing "url"/],
      [{ url: '/page/1' }, /"url" must be an absolute http or https URL/],
      [{ url, limit: 0 }, /limit/],
      [{ url, maxDepth: 21 }, /maxDepth/],
      [{ url, maxRetries: 6 }, /maxRetries/],
      [{ url, delay: 10_001 }, /delay/],
      [{ url, sitemap: 'only' }, /must be one of "auto", "force", "skip"/],
      [{ url, scrapeOptions: { formats: ['screenshot'] } }, /must be one of "markdown", "html", "rawText"/],
      [{ url, scrapeOptions: { proxy: 'datacenter' } }, /"scrapeOptions.proxy" is not supported/],
      [{ url, scrapeOptions: { includeTags: ['p'], excludeTags: ['a'] } }, /cannot be used together/],
      [{ url, webhook: { url: 'ftp://example.com/hook' } }, /"webhook.url" must be an absolute http\(s\) URL/],
      [
        { url, webhook: { url: site.url('/hook'), events: ['started'] } },
        /must be one of "page", "completed", "failed"/,
      ],
      [{ url, webhook: { url: site.url('/hook'), events: [] } }, /at least one event/],
    ];
    for (const [body, message] of cases) assertJsonError(await api('POST', '/crawl', body), 400, message);
    assertJsonError(await api('POST', '/crawl?verbose=1', { url }), 400, /Unknown query parameter "verbose"/);

    const unknown = 'crawl_00000000-0000-4000-8000-000000000000';
    assertJsonError(await api('GET', `/crawl/${unknown}`), 404, /no crawl job with this id/);
    assertJsonError(await api('DELETE', `/crawl/${unknown}`), 404);
    assertJsonError(await api('GET', '/crawl/..%2F..%2Fsecrets'), 400, /is not a crawl job id/);
    assertJsonError(await api('GET', '/crawl/crawl_123'), 400, /is not a crawl job id/);
    const batchId = 'batch_00000000-0000-4000-8000-000000000000';
    assertJsonError(await api('GET', `/crawl/${batchId}`), 400, /belongs to a batch scrape job/);
    assertJsonError(await api('DELETE', `/crawl/${batchId}`), 400, /belongs to a batch scrape job/);

    const state = await crawl({ url, sitemap: 'skip', delay: 0, maxDepth: 0 });
    const link = new URL(state.data[0]?.contentUrl ?? '');
    const forged = new URL(link.href);
    forged.searchParams.set(
      'sig',
      (link.searchParams.get('sig') ?? '').replace(/^./, (c) => (c === '0' ? '1' : '0')),
    );
    assertJsonError(await call(server, 'GET', pathOf(forged.href)), 403, /not valid/);
    const extended = new URL(link.href);
    extended.searchParams.set('expires', String(Number(link.searchParams.get('expires')) + 60_000));
    assertJsonError(await call(server, 'GET', pathOf(extended.href)), 403);
    const otherPage = link.pathname.replace(/\/content\/0$/, '/content/1');
    assertJsonError(await call(server, 'GET', `${otherPage}${link.search}`), 403);
    assertJsonError(await call(server, 'GET', `/crawl/${unknown}/content/0${link.search}`), 403);
    assertJsonError(await call(server, 'GET', link.pathname), 403);
    assertJsonError(await call(server, 'GET', `${link.pathname.replace(/0$/, 'x')}${link.search}`), 400);

    // Everything else needs the token; that refusal comes from the server core, as plain text.
    const anonymous = await call<string>(server, 'GET', `/crawl/${unknown}`);
    assert.equal(anonymous.status, 401);
  });
});
