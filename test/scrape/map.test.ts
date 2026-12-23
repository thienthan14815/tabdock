import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { addStallingPage, assertJsonError, call, closeAll } from './support.ts';

interface MapAnswer {
  success: boolean;
  links: Array<{ url: string; title?: string; description?: string }>;
  coverage?: { sitemapUrls: number | null; pagesScanned: string[]; timedOut: boolean };
  warning?: string;
  error?: string;
  statusCode?: number;
}

function page(body: string): string {
  return `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`;
}

describe('POST /map', () => {
  let server: TestServer;
  let site: FixtureSite;
  /** A second site: no robots.txt, a sitemap index at the conventional address. */
  let indexed: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    indexed = await startFixtureSite();
    addStallingPage(site, '/stall');
    site.route('/hub', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        page(
          `<a href="/list?sort=asc">Ascending</a> <a href="/list?sort=desc">Descending</a>
           <a href="/docs/guide#intro" title="The guide">Guide</a> <a href="${indexed.url('/elsewhere')}">Other site</a>
           <a href="mailto:someone@example.com">Mail</a> <a href="javascript:void(0)">Script</a>`,
        ),
      );
    });

    const xml = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?>${body}`;
    indexed.route('/robots.txt', (_req, res) => {
      res.writeHead(404);
      res.end();
    });
    indexed.route('/sitemap.xml', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        xml(
          `<sitemapindex><sitemap><loc>${indexed.url('/sitemap-a.xml')}</loc></sitemap><sitemap><loc><![CDATA[${indexed.url('/sitemap-b.xml')}]]></loc></sitemap></sitemapindex>`,
        ),
      );
    });
    indexed.route('/sitemap-a.xml', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        xml(
          `<urlset><url><loc>${indexed.url('/docs/a')}</loc></url><url><loc>${indexed.url('/docs/b?x=1&amp;y=2')}</loc></url></urlset>`,
        ),
      );
    });
    indexed.route('/sitemap-b.xml', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        xml(
          `<urlset><url><loc>${indexed.url('/blog/docs-news')}</loc></url><url><loc>${site.url('/foreign')}</loc></url></urlset>`,
        ),
      );
    });
    server = await startTestServer();
  });

  after(async () => {
    await closeAll(server, site, indexed);
  });

  const map = (body: unknown, query = '') => call<MapAnswer>(server, 'POST', `/map${query}`, body);
  const urls = (answer: MapAnswer): string[] => answer.links.map((link) => link.url);

  test('combines the sitemap named in robots.txt with the links of the start page', async () => {
    const { status, body } = await map({ url: site.origin });
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.deepEqual(urls(body), ['/', '/article', '/page/1', '/page/2', '/plain'].map(site.url));
    assert.deepEqual(body.coverage, { sitemapUrls: 4, pagesScanned: [site.url('/')], timedOut: false });
    assert.equal(body.links.find((link) => link.url === site.url('/page/1'))?.title, 'Page one');
    assert.equal(body.links.find((link) => link.url === site.url('/page/2'))?.title, undefined);
  });

  test('uses the sitemap alone, or the page links alone, when asked', async () => {
    const only = await map({ url: site.origin, sitemap: 'only' });
    assert.deepEqual(urls(only.body), ['/', '/article', '/page/1', '/page/2'].map(site.url));
    assert.deepEqual(only.body.coverage, { sitemapUrls: 4, pagesScanned: [], timedOut: false });

    const requestsBefore = site.requests.length;
    const skip = await map({ url: site.origin, sitemap: 'skip' });
    assert.deepEqual(urls(skip.body), ['/plain', '/page/1', '/article'].map(site.url));
    assert.deepEqual(skip.body.coverage, { sitemapUrls: null, pagesScanned: [site.url('/')], timedOut: false });
    assert.deepEqual(
      site.requests.slice(requestsBefore).map((request) => request.path),
      ['/'],
    );
  });

  test('respects the limit', async () => {
    const { body } = await map({ url: site.origin, limit: 2 });
    assert.deepEqual(urls(body), ['/', '/article'].map(site.url));
  });

  test('filters and ranks by search words', async () => {
    const one = await map({ url: site.origin, search: 'PAGE' });
    assert.deepEqual(urls(one.body), ['/page/1', '/page/2'].map(site.url));
    const none = await map({ url: site.origin, search: 'zebra' });
    assert.equal(none.body.success, true);
    assert.deepEqual(none.body.links, []);

    const ranked = await map({ url: indexed.origin, search: 'docs news' });
    assert.deepEqual(urls(ranked.body), ['/blog/docs-news', '/docs/a', '/docs/b'].map(indexed.url));
  });

  test('reads a sitemap index at the conventional address and stays on the site', async () => {
    const { body } = await map({ url: indexed.origin, sitemap: 'only', ignoreQueryParameters: false });
    assert.deepEqual(urls(body), ['/docs/a', '/docs/b?x=1&y=2', '/blog/docs-news'].map(indexed.url));
    assert.equal(body.coverage?.sitemapUrls, 3);
  });

  test('drops query strings unless told to keep them, and ignores other sites and non-web links', async () => {
    const merged = await map({ url: site.url('/hub'), sitemap: 'skip' });
    assert.deepEqual(urls(merged.body), ['/list', '/docs/guide'].map(site.url));
    assert.equal(merged.body.links[1]?.description, 'The guide');

    const kept = await map({ url: site.url('/hub'), sitemap: 'skip', ignoreQueryParameters: false });
    assert.deepEqual(urls(kept.body), ['/list?sort=asc', '/list?sort=desc', '/docs/guide'].map(site.url));
  });

  test('includes subdomains unless told not to', async () => {
    // Only the start page is requested, so the other host names need not exist.
    const named = (host: string, path: string): string => `http://${host}:${site.port}${path}`;
    site.route('/names', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        page(
          `<a href="/a">Same host</a> <a href="${named('www.localhost', '/b')}">With www</a>
           <a href="${named('docs.localhost', '/c')}">Subdomain</a> <a href="http://docs.localhost:1/d">Other port</a>
           <a href="${named('notlocalhost', '/e')}">Other name</a>`,
        ),
      );
    });
    const start = named('localhost', '/names');
    const wide = await map({ url: start, sitemap: 'skip' });
    assert.deepEqual(urls(wide.body), [
      named('localhost', '/a'),
      named('www.localhost', '/b'),
      named('docs.localhost', '/c'),
    ]);
    const narrow = await map({ url: start, sitemap: 'skip', includeSubdomains: false });
    assert.deepEqual(urls(narrow.body), [named('localhost', '/a'), named('www.localhost', '/b')]);
  });

  test('sends the requested languages', async () => {
    const before = site.requests.length;
    await map({ url: site.origin, sitemap: 'skip', location: { languages: ['de-CH', 'en'] } });
    assert.equal(site.requests.slice(before).at(-1)?.headers['accept-language'], 'de-CH, en');
  });

  test('reports a start page that cannot be read', async () => {
    const failed = await map({ url: site.url('/status/500'), sitemap: 'skip' });
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body, {
      success: false,
      links: [],
      error: 'The start page answered with HTTP 500.',
      statusCode: 500,
    });

    const partial = await map({ url: site.url('/status/500') });
    assert.equal(partial.body.success, true);
    assert.equal(partial.body.links.length, 4);
    assert.match(partial.body.warning ?? '', /HTTP 500/);
  });

  test('returns what it has when the time is up, and 408 when it has nothing', async () => {
    const partial = await map({ url: site.url('/stall'), timeout: 1500 });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.success, true);
    assert.equal(partial.body.links.length, 4);
    assert.equal(partial.body.coverage?.timedOut, true);

    const nothing = await map({ url: site.url('/stall'), sitemap: 'skip', timeout: 300 });
    assertJsonError(nothing, 408, /before any link was found/);
  });

  test('refuses invalid requests with a JSON 400', async () => {
    const cases: Array<[unknown, RegExp, string?]> = [
      [{ url: site.origin, depth: 2 }, /unknown property "depth"/],
      [{}, /missing "url"/],
      [{ url: 'file:///etc/passwd' }, /"url" must be an absolute http or https URL/],
      [{ url: site.origin, limit: 0 }, /limit/],
      [{ url: site.origin, limit: 5001 }, /limit/],
      [{ url: site.origin, sitemap: 'always' }, /must be one of "include", "only", "skip"/],
      [{ url: site.origin, proxy: 'datacenter' }, /"proxy" is not supported/],
      [{ url: site.origin, location: { country: 'US' } }, /"location.country" is not supported/],
      [{ url: site.origin, timeout: 0 }, /timeout/],
      [{ url: site.origin }, /Unknown query parameter "profile"/, '?profile=work'],
    ];
    for (const [body, message, query] of cases) assertJsonError(await map(body, query ?? ''), 400, message);
  });
});
