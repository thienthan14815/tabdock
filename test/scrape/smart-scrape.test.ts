import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { addStallingPage, assertJsonError, call, closeAll, scriptRenderedPage } from './support.ts';

interface ScrapeAnswer {
  ok: boolean;
  requestId: string;
  units: null;
  statusCode: number | null;
  content: unknown;
  contentType: string | null;
  headers: Record<string, string>;
  strategy: string;
  attempted: string[];
  message: string | null;
  failureReason: string | null;
  retryable: boolean | null;
  screenshot: string | null;
  pdf: string | null;
  markdown: string | null;
  rawText: string | null;
  rawHtml: string | null;
  links: string[] | null;
  images: string[] | null;
  metadata: { title: string | null; description: string | null; language: string | null; sourceURL: string };
  json: null;
  summary: null;
  warning: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('POST /smart-scrape', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    addStallingPage(site, '/stall');
    site.route('/app', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(scriptRenderedPage('Rendered App', 'This text was written by a script.'));
    });
    server = await startTestServer();
  });

  after(async () => {
    await closeAll(server, site);
  });

  const scrape = (body: unknown, query = '') => call<ScrapeAnswer>(server, 'POST', `/smart-scrape${query}`, body);

  test('collects a static page over plain HTTP in every text format', async () => {
    const { status, contentType, body } = await scrape({
      url: site.url('/article'),
      formats: ['html', 'markdown', 'rawText', 'rawHtml', 'links', 'images'],
    });
    assert.equal(status, 200);
    assert.match(contentType, /^application\/json/);
    assert.equal(body.ok, true);
    assert.match(body.requestId, UUID);
    assert.equal(body.units, null);
    assert.equal(body.statusCode, 200);
    assert.equal(body.strategy, 'http-fetch');
    assert.deepEqual(body.attempted, ['http-fetch']);
    assert.equal(body.failureReason, null);
    assert.match(body.contentType ?? '', /text\/html/);

    assert.equal(typeof body.content, 'string');
    assert.match(body.content as string, /<h2>Tides<\/h2>/);
    assert.match(body.markdown ?? '', /^# An Article About Harbours/);
    assert.match(body.markdown ?? '', /## Tides/);
    assert.match(body.rawText ?? '', /The tide rises and falls twice a day/);
    // The main content is kept; the page furniture is not.
    for (const output of [body.content as string, body.markdown ?? '', body.rawText ?? '']) {
      assert.doesNotMatch(output, /Footer text/);
    }
    assert.match(body.rawHtml ?? '', /<footer>Footer text<\/footer>/);
    assert.deepEqual(body.links, [site.url('/'), site.url('/page/2')]);
    assert.deepEqual(body.images, [site.url('/pixel.png')]);
    assert.deepEqual(body.metadata, {
      title: 'An Article About Harbours',
      description: null,
      language: 'en',
      sourceURL: site.url('/article'),
      statusCode: 200,
    });
    assert.equal(body.screenshot, null);
    assert.equal(body.pdf, null);
    assert.equal(body.json, null);
    assert.equal(body.summary, null);
  });

  test('defaults to the html format and returns only what was asked for', async () => {
    const { body } = await scrape({ url: site.url('/article'), onlyMainContent: false });
    assert.match(body.content as string, /Footer text/);
    assert.equal(body.markdown, null);
    assert.equal(body.rawText, null);
    assert.equal(body.rawHtml, null);
    assert.equal(body.links, null);
    assert.equal(body.images, null);

    // There is no result cache: the cache settings are accepted, and every answer is a fresh one.
    const cached = await scrape({
      url: site.url('/article'),
      maxAge: 60_000,
      storeInCache: true,
      strategyCache: false,
      actions: [],
    });
    assert.equal(cached.status, 200);
    assert.equal(cached.body.ok, true);
    assert.equal((cached.body.metadata as { cacheState?: string }).cacheState, 'miss');
    assertJsonError(await scrape({ url: site.url('/article'), maxAge: -1 }), 400, /maxAge/);
  });

  test('keeps or drops elements by selector', async () => {
    const kept = await scrape({ url: site.url('/article'), formats: ['rawText'], includeTags: ['h2'] });
    assert.equal(kept.body.rawText, 'Tides');
    const dropped = await scrape({ url: site.url('/article'), formats: ['markdown'], excludeTags: ['h2', 'img'] });
    assert.doesNotMatch(dropped.body.markdown ?? '', /Tides\n|pixel/);
    assert.match(dropped.body.markdown ?? '', /Harbours shelter ships/);
  });

  test('returns JSON and plain-text targets without a browser', async () => {
    const json = await scrape({ url: site.url('/json') });
    assert.deepEqual(json.body.content, { ok: true, items: [1, 2, 3] });
    assert.equal(json.body.strategy, 'http-fetch');
    const plain = await scrape({ url: site.url('/plain'), formats: ['html', 'markdown'] });
    assert.equal(plain.body.content, 'plain text body');
    assert.equal(plain.body.markdown, 'plain text body');
  });

  test('falls back to a browser for a script-rendered page', async () => {
    const { status, body } = await scrape({ url: site.url('/app'), formats: ['markdown', 'links', 'rawText'] });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.strategy, 'browser');
    assert.deepEqual(body.attempted, ['http-fetch', 'browser']);
    assert.match(body.markdown ?? '', /# Rendered App/);
    assert.match(body.rawText ?? '', /This text was written by a script\./);
    assert.deepEqual(body.links, [site.url('/page/1')]);
    assert.equal(body.metadata.title, 'Rendered App');
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('takes a screenshot and prints a PDF with the browser', async () => {
    const { body } = await scrape({ url: site.url('/article'), formats: ['screenshot', 'pdf', 'markdown'] });
    assert.equal(body.ok, true);
    assert.equal(body.strategy, 'browser');
    assert.deepEqual(body.attempted, ['browser']);
    assert.equal(
      Buffer.from(body.screenshot ?? '', 'base64')
        .subarray(1, 4)
        .toString('latin1'),
      'PNG',
    );
    assert.equal(
      Buffer.from(body.pdf ?? '', 'base64')
        .subarray(0, 5)
        .toString('latin1'),
      '%PDF-',
    );
    assert.match(body.markdown ?? '', /## Tides/);

    const jpeg = await scrape({
      url: site.url('/tall'),
      formats: ['screenshot'],
      screenshotOptions: { type: 'jpeg', quality: 40, fullPage: false, viewport: { width: 320, height: 240 } },
    });
    const image = Buffer.from(jpeg.body.screenshot ?? '', 'base64');
    assert.deepEqual([...image.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  });

  test('waits in a browser when waitFor is set', async () => {
    const { body } = await scrape({ url: site.url('/'), waitFor: 400, onlyMainContent: false });
    assert.equal(body.strategy, 'browser');
    assert.deepEqual(body.attempted, ['browser']);
    assert.match(body.content as string, /late content/);
  });

  test('forwards request headers except credentials', async () => {
    const { body } = await scrape({
      url: site.url('/headers'),
      headers: { 'X-Trace': 'abc', Authorization: 'Bearer secret', Cookie: 'a=b' },
    });
    const seen = body.content as Record<string, string>;
    assert.equal(seen['x-trace'], 'abc');
    assert.equal(seen.authorization, undefined);
    assert.equal(seen.cookie, undefined);
    assert.match(body.warning ?? '', /authorization, cookie/);
  });

  test('reports a page that cannot be collected with 200 and ok: false', async () => {
    const missing = await scrape({ url: site.url('/status/404') });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.ok, false);
    assert.equal(missing.body.statusCode, 404);
    assert.equal(missing.body.failureReason, 'not_found');
    assert.equal(missing.body.retryable, false);
    assert.equal(missing.body.content, null);

    const broken = await scrape({ url: site.url('/status/500') });
    assert.equal(broken.body.ok, false);
    assert.equal(broken.body.failureReason, 'http_error');
    assert.equal(broken.body.retryable, true);

    const binary = await scrape({ url: site.url('/pixel.png') });
    assert.equal(binary.body.ok, false);
    assert.match(binary.body.message ?? '', /image\/png/);
  });

  test('reports a page that is too slow, and answers 408 as JSON when the session limit passes first', async () => {
    const slow = await scrape({ url: site.url('/stall'), formats: ['screenshot'] }, '?timeout=10000');
    assert.equal(slow.status, 200);
    assert.equal(slow.body.ok, false);
    assert.equal(slow.body.failureReason, 'timeout');
    assert.equal(slow.body.retryable, true);

    const cut = await scrape({ url: site.url('/stall') }, '?timeout=1000');
    assertJsonError(cut, 408);
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('answers every request error as JSON with status 400', async () => {
    const cases: Array<[unknown, RegExp, string?]> = [
      [{ url: site.url('/article'), colour: 'blue' }, /unknown property "colour"/],
      [
        { url: site.url('/article'), screenshotOptions: { depth: 1 }, formats: ['screenshot'] },
        /unknown property "depth"/,
      ],
      [{}, /missing "url"/],
      [{ url: 'not a url' }, /"url" must be an absolute http or https URL/],
      [{ url: 'ftp://example.com/file' }, /"url" must be an absolute http or https URL/],
      [{ url: 'http://user:pass@example.com/' }, /without credentials/],
      [{ url: site.url('/article'), formats: ['audio'] }, /must be one of/],
      [{ url: site.url('/article'), formats: ['changeTracking'] }, /Change tracking is not supported/],
      [{ url: site.url('/article'), actions: [{ type: 'click', selector: 'a' }] }, /"actions" are not supported/],
      [{ url: site.url('/article'), proxy: 'residential' }, /"proxy" is not supported/],
      [{ url: site.url('/article'), location: { country: 'DE' } }, /"location" is not supported/],
      [{ url: site.url('/article'), includeTags: ['p'], excludeTags: ['a'] }, /cannot be used together/],
      [{ url: site.url('/article'), includeTags: ['p'], onlyMainContent: true }, /cannot be combined/],
      [{ url: site.url('/article'), includeTags: ['p['] }, /includeTags/],
      [{ url: site.url('/article'), headers: { 'bad name': 'x' } }, /invalid header name/],
      [{ url: site.url('/article'), headers: { 'x-a': 'line\nbreak' } }, /line break/],
      [
        { url: site.url('/article'), screenshotOptions: { type: 'png' } },
        /only valid when "formats" contains "screenshot"/,
      ],
      [{ url: site.url('/article') }, /Unknown query parameter "colour"/, '?colour=blue'],
      [
        { url: site.url('/article') },
        /"proxy" is not supported\. There is no built-in proxy network/,
        '?proxy=residential',
      ],
      [{ url: site.url('/article') }, /"stealth" is not supported/, '?stealth=true'],
    ];
    for (const [body, message, query] of cases) assertJsonError(await scrape(body, query ?? ''), 400, message);

    const malformed = await fetch(`${server.http}/smart-scrape`, { method: 'POST', body: '{"url":' });
    assert.equal(malformed.status, 400);
    assert.match(malformed.headers.get('content-type') ?? '', /^application\/json/);
    assert.equal(((await malformed.json()) as { success: boolean }).success, false);
  });

  test('declares its routes with an id, a tag and a body schema', () => {
    const routes = server.services.routes.listHttp().filter((route) => route.id.startsWith('scrape.'));
    assert.deepEqual(routes.map((route) => `${route.method} ${route.paths.join(',')}`).sort(), [
      'DELETE /batch-scrape/:id',
      'DELETE /crawl/:id',
      'GET /batch-scrape/:id',
      'GET /batch-scrape/:id/content/:page',
      'GET /crawl',
      'GET /crawl/:id',
      'GET /crawl/:id/content/:page',
      'POST /batch-scrape',
      'POST /crawl',
      'POST /map',
      'POST /search',
      'POST /smart-scrape',
    ]);
    for (const route of routes) {
      assert.equal(route.tag, 'Web collection');
      assert.ok(route.summary.length > 10, route.id);
      assert.ok(['stable', 'partial'].includes(route.status), route.id);
      if (route.method === 'POST') assert.equal(route.bodySchema?.additionalProperties, false, route.id);
    }
  });
});
