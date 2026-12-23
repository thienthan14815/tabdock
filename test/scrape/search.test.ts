import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { assertJsonError, call, closeAll } from './support.ts';

interface SearchResult {
  title: string;
  url: string;
  description?: string;
  position: number;
  markdown?: string;
  html?: string;
  links?: string[];
  date?: string;
  imageUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
  metadata?: { statusCode: number | null; strategy?: string; error?: string; title?: string | null };
}

interface SearchAnswer {
  success: boolean;
  data: { web?: SearchResult[]; news?: SearchResult[]; images?: SearchResult[] };
  totalResults: number;
  error?: string;
  errorCode?: string;
  unresponsiveEngines?: Array<{ engine: string; reason: string }>;
}

describe('POST /search', () => {
  let server: TestServer;
  let site: FixtureSite;
  /** Plays the operator's search provider. */
  let provider: FixtureSite;
  const asked: URLSearchParams[] = [];

  before(async () => {
    site = await startFixtureSite();
    provider = await startFixtureSite();
    provider.route('/search', async (_req, res, url) => {
      const params = url.searchParams;
      asked.push(params);
      const json = (status: number, value: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const query = params.get('q') ?? '';
      if (query === 'outage') return json(500, { error: 'down' });
      if (query === 'gibberish') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>not json</html>');
        return;
      }
      if (query === 'nothing') return json(200, { results: [] });
      if (query === 'sluggish') {
        // Answers only after the caller has given up and closed the connection.
        await new Promise<void>((resolve) => res.on('close', resolve));
        return;
      }
      if (params.get('categories') === 'news') {
        return json(200, {
          results: [
            {
              url: site.url('/page/2'),
              title: 'Harbour news',
              content: 'A ship arrived.',
              publishedDate: '2026-01-02T03:04:05',
              thumbnail: site.url('/pixel.png'),
            },
          ],
        });
      }
      if (params.get('categories') === 'images') {
        return json(200, {
          results: [
            { url: site.url('/article'), title: 'A pixel', img_src: site.url('/pixel.png'), resolution: '640 x 480' },
          ],
        });
      }
      return json(200, {
        results: [
          { url: site.url('/article'), title: 'Harbours', content: 'All about harbours.' },
          { url: 'javascript:alert(1)', title: 'Not a web address', content: '' },
          { url: site.url('/page/1'), title: 'Page 1', content: 'The first page.' },
          { title: 'No address at all' },
          { url: site.url('/status/404'), title: 'Gone', content: 'This one is missing.' },
          { url: site.url('/page/3'), title: 'Page 3', content: 'The third page.' },
        ],
        unresponsive_engines:
          query === 'patchy'
            ? [
                ['alpha', 'timeout'],
                ['beta', 'CAPTCHA required'],
                ['gamma', 'weird'],
              ]
            : [],
      });
    });
    server = await startTestServer({ SEARCH_PROVIDER_URL: provider.url('/search') });
  });

  after(async () => {
    await closeAll(server, site, provider);
  });

  const search = (body: unknown, query = '') => call<SearchAnswer>(server, 'POST', `/search${query}`, body);

  test('asks the configured provider and shapes its results', async () => {
    asked.length = 0;
    const { status, body } = await search({ query: '  harbours  ' });
    assert.equal(status, 200);
    assert.deepEqual(body, {
      success: true,
      data: {
        web: [
          { title: 'Harbours', url: site.url('/article'), description: 'All about harbours.', position: 1 },
          { title: 'Page 1', url: site.url('/page/1'), description: 'The first page.', position: 2 },
          { title: 'Gone', url: site.url('/status/404'), description: 'This one is missing.', position: 3 },
          { title: 'Page 3', url: site.url('/page/3'), description: 'The third page.', position: 4 },
        ],
      },
      totalResults: 4,
    });
    assert.equal(asked.length, 1);
    assert.deepEqual(Object.fromEntries(asked[0] ?? []), {
      q: 'harbours',
      format: 'json',
      language: 'en',
      categories: 'general',
    });
  });

  test('passes on the limit, language, country, period and place', async () => {
    asked.length = 0;
    const { body } = await search({
      query: 'harbours',
      limit: 2,
      lang: 'de',
      country: 'ch',
      tbs: 'qdr:w',
      location: 'Basel',
    });
    assert.deepEqual(
      body.data.web?.map((result) => result.position),
      [1, 2],
    );
    assert.deepEqual(Object.fromEntries(asked[0] ?? []), {
      q: 'harbours Basel',
      format: 'json',
      language: 'de-CH',
      time_range: 'week',
      categories: 'general',
    });
  });

  test('searches several sources', async () => {
    asked.length = 0;
    const { body } = await search({ query: 'harbours', sources: ['news', 'images', 'web', 'news'], limit: 1 });
    assert.deepEqual(asked.map((params) => params.get('categories')).sort(), ['general', 'images', 'news']);
    assert.equal(body.totalResults, 3);
    assert.deepEqual(body.data.news, [
      {
        title: 'Harbour news',
        url: site.url('/page/2'),
        description: 'A ship arrived.',
        position: 1,
        date: '2026-01-02T03:04:05',
        imageUrl: site.url('/pixel.png'),
      },
    ]);
    assert.deepEqual(body.data.images, [
      {
        title: 'A pixel',
        imageUrl: site.url('/pixel.png'),
        imageWidth: 640,
        imageHeight: 480,
        url: site.url('/article'),
        position: 1,
      },
    ]);
    assert.equal(body.data.web?.length, 1);
  });

  test('collects the result pages when scrapeOptions is given', async () => {
    const { status, body } = await search({
      query: 'harbours',
      limit: 3,
      scrapeOptions: { formats: ['markdown', 'links'] },
    });
    assert.equal(status, 200);
    const [article, first, gone] = body.data.web ?? [];
    assert.match(article?.markdown ?? '', /# An Article About Harbours/);
    // Unlike the other routes, search keeps the whole page unless told otherwise.
    assert.match(article?.markdown ?? '', /Footer text/);
    assert.deepEqual(article?.links, [site.url('/'), site.url('/page/2')]);
    assert.deepEqual(article?.metadata, {
      statusCode: 200,
      strategy: 'http-fetch',
      title: 'An Article About Harbours',
    });
    assert.equal(article?.html, undefined);
    assert.match(first?.markdown ?? '', /# Page 1/);
    assert.equal(gone?.markdown, undefined);
    assert.deepEqual(gone?.metadata, { statusCode: 404, error: 'The page answered with HTTP 404.' });

    const main = await search({
      query: 'harbours',
      limit: 1,
      scrapeOptions: { formats: ['html'], onlyMainContent: true },
    });
    assert.doesNotMatch(main.body.data.web?.[0]?.html ?? '', /Footer text/);
    assert.match(main.body.data.web?.[0]?.html ?? '', /<h2>Tides<\/h2>/);
  });

  test('reports an empty or failed search with 200 and an error code', async () => {
    const empty = await search({ query: 'nothing' });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body, {
      success: false,
      data: { web: [] },
      totalResults: 0,
      error: 'The search returned no results.',
      errorCode: 'no_results',
    });

    const down = await search({ query: 'outage' });
    assert.equal(down.status, 200);
    assert.deepEqual([down.body.success, down.body.errorCode], [false, 'upstream_unavailable']);
    assert.match(down.body.error ?? '', /HTTP 500/);

    const unreadable = await search({ query: 'gibberish' });
    assert.deepEqual([unreadable.body.success, unreadable.body.errorCode], [false, 'upstream_unavailable']);

    const slow = await search({ query: 'sluggish', timeout: 400 });
    assert.equal(slow.status, 200);
    assert.deepEqual([slow.body.success, slow.body.errorCode], [false, 'upstream_timeout']);

    const patchy = await search({ query: 'patchy' });
    assert.equal(patchy.body.success, true);
    assert.deepEqual(patchy.body.unresponsiveEngines, [
      { engine: 'alpha', reason: 'timeout' },
      { engine: 'beta', reason: 'captcha' },
      { engine: 'gamma', reason: 'unknown' },
    ]);
  });

  test('refuses invalid requests with a JSON 400', async () => {
    const cases: Array<[unknown, RegExp, string?]> = [
      [{ query: 'harbours', engine: 'fast' }, /unknown property "engine"/],
      [{}, /missing "query"/],
      [{ query: '   ' }, /must contain something other than white space/],
      [{ query: 'x'.repeat(501) }, /at most 500 characters/],
      [{ query: 'harbours', limit: 0 }, /limit/],
      [{ query: 'harbours', limit: 21 }, /limit/],
      [{ query: 'harbours', lang: 'english!' }, /"lang" must be a language code/],
      [{ query: 'harbours', tbs: 'decade' }, /must be one of/],
      [{ query: 'harbours', sources: [] }, /sources/],
      [{ query: 'harbours', sources: ['videos'] }, /must be one of "web", "news", "images"/],
      [{ query: 'harbours', categories: ['github'] }, /"categories" is not supported/],
      [{ query: 'harbours', proxy: 'datacenter' }, /"proxy" is not supported/],
      [{ query: 'harbours', timeout: -5 }, /timeout/],
      [{ query: 'harbours', scrapeOptions: {} }, /missing "formats"/],
      [
        { query: 'harbours', scrapeOptions: { formats: ['pdf'] } },
        /must be one of "markdown", "html", "links", "screenshot"/,
      ],
      // The formats a language model produces are not offered for search results.
      [
        { query: 'harbours', scrapeOptions: { formats: ['markdown', 'summary'] } },
        /must be one of "markdown", "html", "links", "screenshot"/,
      ],
      [
        { query: 'harbours', scrapeOptions: { formats: ['markdown'], jsonOptions: { prompt: 'x' } } },
        /unknown property "jsonOptions"/,
      ],
      [
        { query: 'harbours', scrapeOptions: { formats: ['html'], includeTags: ['p'], excludeTags: ['a'] } },
        /cannot be used together/,
      ],
      [{ query: 'harbours' }, /Unknown query parameter "page"/, '?page=2'],
    ];
    for (const [body, message, query] of cases) assertJsonError(await search(body, query ?? ''), 400, message);
  });
});

describe('POST /search without a provider', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
  });

  after(async () => {
    await closeAll(server);
  });

  test('answers 501 as JSON and says what the operator has to configure', async () => {
    const answer = await call(server, 'POST', '/search', { query: 'harbours' });
    const body = assertJsonError(answer, 501, /Search is not configured on this server/);
    assert.match(body.message, /SEARCH_PROVIDER_URL/);
  });
});
