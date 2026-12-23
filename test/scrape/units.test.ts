import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HttpError } from '../../src/errors.ts';
import {
  cleanContent,
  imagesOf,
  linksOf,
  looksUnrendered,
  metadataOf,
  parseDocument,
  textOf,
  toMarkdown,
} from '../../src/scrape/html.ts';
import { contentLink, isValidContentLink } from '../../src/scrape/jobs/content-links.ts';
import { isJobId, jobKindOf, type JobRecord } from '../../src/scrape/jobs/types.ts';
import { LIMITS } from '../../src/scrape/limits.ts';
import { requestHeaders } from '../../src/scrape/options.ts';
import { compilePathPattern } from '../../src/scrape/path-pattern.ts';
import { parseRobots } from '../../src/scrape/robots.ts';
import { parseSitemap } from '../../src/scrape/sitemap.ts';
import { canonicalUrl, looksLikeAsset, parseHttpUrl, pathForMatching, siteScope } from '../../src/scrape/urls.ts';

function assertBadRequest(work: () => unknown, message: RegExp): void {
  assert.throws(work, (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 400);
    assert.match(error.message, message);
    return true;
  });
}

describe('crawl path patterns', () => {
  const INPUTS = [
    '',
    '/',
    '/blog',
    '/blog/',
    '/blog/2024/post-1',
    '/blog/2024/post-1.pdf',
    '/BLOG/x',
    '/docs/a.b/c',
    '/a/b/c/d/e',
    '/files/report.PDF',
    '/x y',
    '/caf\u00e9',
    '/aaa',
    '/ab',
    '/abab',
    '/2024-01-02',
    '/user_42/profile',
  ];
  const PATTERNS = [
    '^/blog/',
    '^/blog/?$',
    '\\.pdf$',
    '/(docs|blog)/',
    '^/[a-z]+$',
    '^/[^/]+/[^/]+$',
    '\\d{4}',
    '^/\\d{4}-\\d{2}-\\d{2}$',
    'post-\\d+',
    '^/(?:ab)+$',
    '^/a{2,3}$',
    '^/a*b?$',
    'a|b|c',
    '^$',
    '.',
    '/x\\sy',
    '\\bblog\\b',
    '^/user_\\w+/',
    '[A-Z]{2,}',
    '^/(a+)+$',
    '(?<year>\\d{4})/post',
    '^/docs/a\\.b/',
    '/caf\\u00e9$',
    'x*',
  ];

  test('match exactly like the built-in engine for the supported syntax', () => {
    let compared = 0;
    for (const source of PATTERNS) {
      const pattern = compilePathPattern(source, 'includePaths[0]');
      const native = new RegExp(source);
      for (const input of INPUTS) {
        assert.equal(pattern.test(input), native.test(input), `${source} on ${JSON.stringify(input)}`);
        compared += 1;
      }
    }
    assert.equal(compared, PATTERNS.length * INPUTS.length);
  });

  test('take time proportional to the input for patterns that make a backtracking engine explode', () => {
    const input = `/${'a'.repeat(LIMITS.pathPatternMaxInput - 2)}!`;
    const startedAt = performance.now();
    for (const source of ['^/(a+)+$', '^/(a*)*$', '^/(a|aa)+$', '(.*a){12}$', '^/(a|a?)+b']) {
      assert.equal(compilePathPattern(source, 'p').test(input), false, source);
    }
    assert.ok(performance.now() - startedAt < 2000, 'five adversarial patterns finish well within two seconds');
  });

  test('refuse syntax that is unsafe or unsupported, naming the field', () => {
    const refused = [
      '',
      '*.pdf',
      '(a',
      'a)',
      '[a-',
      '[z-a]',
      '(?=a)b',
      '(?!a)b',
      '(?<=a)b',
      '(a)\\1',
      '\\k<name>',
      'a{2000}',
      'a{3,1}',
      '\\p{L}',
      'a\\',
      '(.{1,90}){1,90}',
      'x'.repeat(LIMITS.pathPatternMaxLength + 1),
    ];
    for (const source of refused) {
      assertBadRequest(() => compilePathPattern(source, 'excludePaths[3]'), /^excludePaths\[3\] /);
    }
  });
});

describe('robots.txt rules', () => {
  test('the longest matching rule decides, and permission wins a tie', () => {
    const rules = parseRobots(
      [
        '# comment',
        'User-agent: *',
        'Disallow: /private',
        'Allow: /private/open',
        'Disallow: /*.json$',
        'Disallow: /search?',
        'Disallow: /tie',
        'Allow: /tie',
        'Disallow:',
        'Sitemap: https://site.example/map.xml',
        '',
        'User-agent: otherbot',
        'Disallow: /',
        'Sitemap: /relative-map.xml',
      ].join('\r\n'),
    );
    assert.deepEqual(rules.sitemaps, ['https://site.example/map.xml', '/relative-map.xml']);
    const verdicts: Array<[string, boolean]> = [
      ['/', true],
      ['/private', false],
      ['/private/diary', false],
      ['/privateer', false],
      ['/private/open/door', true],
      ['/data/list.json', false],
      ['/data/list.json?x=1', true],
      ['/search', true],
      ['/search?q=a', false],
      ['/tie/break', true],
    ];
    for (const [target, allowed] of verdicts) assert.equal(rules.isAllowed(target), allowed, target);
  });

  test('a group addressed to this crawler replaces the general one', () => {
    const text = 'User-agent: *\nDisallow: /\n\nUser-agent: Tabdock\nUser-agent: friend\nDisallow: /only-this\n';
    const own = parseRobots(text);
    assert.equal(own.isAllowed('/anything'), true);
    assert.equal(own.isAllowed('/only-this/x'), false);
    assert.equal(parseRobots(text, 'stranger').isAllowed('/anything'), false);
    assert.equal(parseRobots('').isAllowed('/x'), true);
    assert.equal(parseRobots('<html>not a robots file</html>').isAllowed('/x'), true);
  });
});

describe('sitemap files', () => {
  test('reads URL sets, indexes and plain lists', () => {
    assert.deepEqual(
      parseSitemap(
        '<?xml version="1.0"?><urlset><url><loc> https://a.example/1 </loc><lastmod>2024</lastmod></url>' +
          '<url><LOC><![CDATA[https://a.example/2?x=1&y=2]]></LOC></url><url><loc>https://a.example/3?x=1&amp;y=2</loc></url>' +
          '<url><location>https://a.example/not-a-loc</location></url><url><loc></loc></url></urlset>',
        100,
      ),
      {
        kind: 'urls',
        locations: ['https://a.example/1', 'https://a.example/2?x=1&y=2', 'https://a.example/3?x=1&y=2'],
      },
    );
    assert.deepEqual(
      parseSitemap('<sitemapindex><sitemap><loc>https://a.example/s1.xml</loc></sitemap></sitemapindex>', 100),
      { kind: 'index', locations: ['https://a.example/s1.xml'] },
    );
    assert.deepEqual(parseSitemap('https://a.example/1\r\n\r\n  https://a.example/2\n', 100), {
      kind: 'urls',
      locations: ['https://a.example/1', 'https://a.example/2'],
    });
    const many = `<urlset>${'<url><loc>https://a.example/p</loc></url>'.repeat(50)}</urlset>`;
    assert.equal(parseSitemap(many, 7).locations.length, 7);
    assert.deepEqual(parseSitemap('<urlset><url><loc>https://a.example/unclosed', 10).locations, []);
  });
});

describe('HTML handling', () => {
  const PAGE = `<!doctype html><html lang="en-GB"><head><title> A  Title </title><base href="/docs/">
    <meta name="description" content="About things"></head>
    <body><nav><a href="/">Home</a></nav><main><h1>Heading</h1>
    <p>Text with <a href="guide.html#part" title="Guide hint">a guide</a>, <a href="guide.html">again</a>,
    <a href="mailto:x@example.com">mail</a>, <a href="javascript:void(0)">js</a>,
    <a href="https://other.example/x?y=1">other</a> and <a href="#top">top</a>.</p>
    <img src="img/a.png" alt="A"><img src="data:image/png;base64,AAAA"><img src="/b.jpg"><img src="img/a.png">
    <script>var x = 1;</script><style>p{}</style></main><footer>Foot</footer></body></html>`;
  const URL_OF_PAGE = 'http://site.example/start/page';
  const defaults = {
    onlyMainContent: false,
    includeTags: [],
    excludeTags: [],
    stripNonContentTags: true,
    removeBase64Images: false,
  };

  test('reads metadata, links and images', () => {
    const document = parseDocument(PAGE);
    assert.deepEqual(metadataOf(document), { title: 'A Title', description: 'About things', language: 'en-GB' });
    assert.deepEqual(linksOf(document, URL_OF_PAGE), [
      { url: 'http://site.example/', text: 'Home', hint: null },
      { url: 'http://site.example/docs/guide.html', text: 'a guide', hint: 'Guide hint' },
      { url: 'https://other.example/x?y=1', text: 'other', hint: null },
    ]);
    assert.deepEqual(imagesOf(document, URL_OF_PAGE), [
      'http://site.example/docs/img/a.png',
      'http://site.example/b.jpg',
    ]);
    assert.deepEqual(metadataOf(parseDocument('just text')), { title: null, description: null, language: null });
    assert.deepEqual(linksOf(parseDocument(''), URL_OF_PAGE), []);
  });

  test('cleans a page down to what was asked for', () => {
    const main = cleanContent(parseDocument(PAGE), URL_OF_PAGE, { ...defaults, onlyMainContent: true });
    assert.doesNotMatch(main.html, /<nav>|<footer>|<script>|<style>/);
    assert.match(main.html, /<a href="http:\/\/site\.example\/docs\/guide\.html#part" title="Guide hint">/);
    assert.equal(textOf(main.root), 'Heading\n\nText with a guide, again, mail, js, other and top.');
    const mixed =
      '<p>one\ntwo</p><pre>a\n  b</pre><table><tr><td>x</td><td>y</td></tr></table><!-- no --><p>end<br>line</p>';
    assert.equal(textOf(parseDocument(mixed)), 'one two\n\na\nb\n\nx y\n\nend\nline');
    assert.match(
      toMarkdown(main.html),
      /^# Heading\n\nText with \[a guide\]\(http:\/\/site\.example\/docs\/guide\.html#part "Guide hint"\)/,
    );

    const whole = cleanContent(parseDocument(PAGE), URL_OF_PAGE, defaults);
    assert.match(whole.html, /<nav>.*<footer>Foot<\/footer>/s);
    assert.doesNotMatch(whole.html, /<script>|<style>/);

    const untouched = cleanContent(parseDocument(PAGE), URL_OF_PAGE, { ...defaults, stripNonContentTags: false });
    assert.match(untouched.html, /<script>var x = 1;<\/script><style>p\{\}<\/style>/);

    const included = cleanContent(parseDocument(PAGE), URL_OF_PAGE, { ...defaults, includeTags: ['h1', 'footer'] });
    assert.equal(included.html, '<h1>Heading</h1><footer>Foot</footer>');

    const excluded = cleanContent(parseDocument(PAGE), URL_OF_PAGE, {
      ...defaults,
      excludeTags: ['h1', 'nav'],
      removeBase64Images: true,
    });
    assert.doesNotMatch(excluded.html, /<h1>|<nav>|data:image/);
    assert.match(excluded.html, /<footer>Foot<\/footer>/);
  });

  test('recognises pages that need a browser', () => {
    const verdicts: Array<[string, boolean]> = [
      ['<div id="root"></div><script src="/app.js"></script>', true],
      ['<html><head><meta http-equiv="refresh" content="0;url=/x"></head><body>hi</body></html>', true],
      ['<p>short</p><script>track()</script>', true],
      ['<p>short</p>', false],
      [`<p>${'A long static paragraph. '.repeat(20)}</p><script>track()</script>`, false],
      ['just text', false],
      ['', false],
    ];
    for (const [html, expected] of verdicts)
      assert.equal(looksUnrendered(parseDocument(html)), expected, html.slice(0, 40));
  });
});

describe('URL helpers', () => {
  test('accept only http(s) URLs without credentials', () => {
    assert.equal(parseHttpUrl(' http://x.example ')?.href, 'http://x.example/');
    assert.equal(parseHttpUrl('//x.example/a', 'https://b.example/')?.href, 'https://x.example/a');
    for (const value of [
      'http://u:p@x.example/',
      'ftp://x.example/',
      'file:///etc/passwd',
      'x.example',
      '',
      '   ',
      5,
      null,
    ]) {
      assert.equal(parseHttpUrl(value), null, String(value));
    }
  });

  test('compare, scope and classify URLs', () => {
    assert.equal(canonicalUrl(new URL('HTTP://A.example:80/x/../y?b=1#frag')), 'http://a.example/y?b=1');
    assert.equal(canonicalUrl(new URL('http://a.example/y?b=1#f'), { dropQuery: true }), 'http://a.example/y');
    assert.equal(pathForMatching(new URL('http://a.example/a/b/?x=1')), '/a/b');
    assert.equal(pathForMatching(new URL('http://a.example/')), '/');

    const scope = siteScope(new URL('http://www.a.example:8080/'));
    assert.equal(scope.isSameSite(new URL('https://www.a.example:8080/x')), true);
    assert.equal(scope.isSameSite(new URL('http://A.example:8080/x')), true);
    assert.equal(scope.isSameSite(new URL('http://www.a.example/x')), false);
    assert.equal(scope.isSameSite(new URL('http://blog.a.example:8080/')), false);
    assert.equal(scope.isUnderParent(new URL('http://blog.a.example:8080/')), true);
    assert.equal(scope.isUnderParent(new URL('http://a.example:8080/')), true);
    assert.equal(scope.isUnderParent(new URL('http://nota.example:8080/')), false);
    assert.equal(scope.isUnderParent(new URL('http://blog.a.example/')), false);

    assert.equal(looksLikeAsset(new URL('http://a.example/x.png?x=1')), true);
    assert.equal(looksLikeAsset(new URL('http://a.example/bundle.js')), true);
    assert.equal(looksLikeAsset(new URL('http://a.example/x.html')), false);
    assert.equal(looksLikeAsset(new URL('http://a.example/dir.v2/')), false);
  });
});

describe('request options', () => {
  test('headers are bounded, checked and filtered', () => {
    assert.deepEqual(requestHeaders({ 'X-One': '1', COOKIE: 'a=b', Host: 'evil.example' }), {
      headers: { 'x-one': '1' },
      withheld: ['cookie', 'host'],
    });
    assert.deepEqual(requestHeaders(undefined), { headers: {}, withheld: [] });
    assertBadRequest(() => requestHeaders({ 'x-big': 'v'.repeat(LIMITS.maxHeaderBytes) }), /larger than 65536 bytes/);
    assertBadRequest(
      () => requestHeaders({ 'x y': '1' }, 'scrapeOptions.headers'),
      /"scrapeOptions.headers" contains an invalid header name/,
    );
    assertBadRequest(() => requestHeaders({ 'x-a': 'a\r\nInjected: 1' }), /line break/);
    assertBadRequest(() => requestHeaders({ 'x-a': 'a\0b' }), /NUL/);
  });
});

describe('job identifiers and content links', () => {
  const ID = 'crawl_123e4567-e89b-42d3-a456-426614174000';

  test('only server-shaped ids are job ids', () => {
    assert.equal(isJobId(ID, 'crawl'), true);
    assert.equal(isJobId(ID, 'batch'), false);
    assert.equal(jobKindOf(ID.replace('crawl_', 'batch_')), 'batch');
    for (const value of [
      '',
      'crawl_',
      ID.toUpperCase(),
      `${ID}/..`,
      `../${ID}`,
      `${ID}\n`,
      ID.replace('crawl_', 'job_'),
      'crawl_123e4567e89b42d3a456426614174000',
      '..',
    ]) {
      assert.equal(jobKindOf(value), null, JSON.stringify(value));
    }
  });

  test('a content link is bound to its job, page and expiry time', () => {
    const record = { id: ID, kind: 'crawl', contentKey: 'k'.repeat(64) } as JobRecord;
    const now = 1_800_000_000_000;
    const link = new URL(contentLink('https://dock.example', record, 7, now));
    assert.equal(link.origin + link.pathname, `https://dock.example/crawl/${ID}/content/7`);
    const expires = Number(link.searchParams.get('expires'));
    const signature = link.searchParams.get('sig') ?? '';
    assert.equal(expires, now + LIMITS.contentUrlTtlMs);
    assert.match(signature, /^[0-9a-f]{64}$/);

    assert.equal(isValidContentLink(record, 7, expires, signature, now), true);
    assert.equal(isValidContentLink(record, 7, expires, signature, expires - 1), true);
    assert.equal(isValidContentLink(record, 7, expires, signature, expires), false);
    assert.equal(isValidContentLink(record, 8, expires, signature, now), false);
    assert.equal(isValidContentLink(record, 7, expires + 1, signature, now), false);
    assert.equal(isValidContentLink(record, 7, Number.NaN, signature, now), false);
    assert.equal(isValidContentLink(record, 7, expires, '', now), false);
    assert.equal(isValidContentLink(record, 7, expires, `${signature}00`, now), false);
    assert.equal(isValidContentLink({ ...record, contentKey: 'j'.repeat(64) }, 7, expires, signature, now), false);
  });
});
