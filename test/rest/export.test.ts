import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { unzipSync } from 'fflate';
import { Archive, archiveEntryName } from '../../src/rest/archive.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectStatus, expectTextError, post, restPaths } from './helpers.ts';

/** What an archive entry name must look like to be safe to extract anywhere. */
function assertSafeEntryName(name: string): void {
  assert.match(name, /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/, name);
  assert.ok(!name.includes('..'), name);
  for (const segment of name.split('/')) assert.ok(!segment.startsWith('.') && !segment.endsWith('.'), name);
}

describe('export archive names', () => {
  test('never leave the archive, whatever the URL contains', () => {
    const hostile = [
      'http://example.test/..%2f..%2f..%2fetc/passwd',
      'http://example.test/a/%2e%2e%5c%2e%2e%5cwindows/system.ini',
      'http://example.test/C:/Windows/win.ini',
      'http://example.test/c%3a%5cboot.ini',
      'http://example.test//server/share/file.txt',
      'http://example.test/...',
      'http://example.test/.htaccess',
      'http://example.test/trailing./dots../x',
      'http://example.test/%00null%0d%0aheader',
      'http://example.test/%E0%A4%A',
      'http://[::1]:8080/v6.css',
      'http://example.test/con.txt',
      'http://example.test/AUX',
      `http://example.test/${'deep/'.repeat(40)}leaf.js`,
      `http://example.test/${'x'.repeat(500)}.css`,
      'http://example.test/space and (brackets)/файл.png?q=1#frag',
    ];
    for (const address of hostile) {
      const name = archiveEntryName(new URL(address));
      assertSafeEntryName(name);
      assert.ok(name.startsWith('resources/'), name);
      assert.ok(name.length < 1200, name);
    }
    assert.equal(archiveEntryName(new URL('http://example.test/con.txt')), 'resources/example.test/_con.txt');
    assert.equal(archiveEntryName(new URL('http://example.test/C:/x.dll')), 'resources/example.test/C_/x.dll');
    assert.equal(archiveEntryName(new URL('http://example.test:8443/dir/')), 'resources/example.test_8443/dir/index');
    assert.equal(archiveEntryName(new URL('http://example.test')), 'resources/example.test/index');
  });

  test('tell apart resources that differ only in their query', () => {
    const first = archiveEntryName(new URL('http://example.test/app.js?v=1'));
    const second = archiveEntryName(new URL('http://example.test/app.js?v=2'));
    assert.notEqual(first, second);
    assert.match(first, /^resources\/example\.test\/app_[0-9a-f]{8}\.js$/);
  });

  test('do not collide once extracted, even on a case-insensitive disk', async () => {
    const archive = new Archive();
    const one = Buffer.from('one');
    assert.equal(archive.add('resources/h/Style.css', one), 'resources/h/Style.css');
    assert.equal(archive.add('resources/h/style.css', one), 'resources/h/style_1.css');
    assert.equal(archive.add('resources/h/app', one), 'resources/h/app');
    // "app" is already a file, so nothing can be stored beneath it.
    assert.equal(archive.add('resources/h/app/main.js', one), 'resources/h_app_main.js');
    assert.equal(archive.add('resources/h/lib/util.js', one), 'resources/h/lib/util.js');
    // "lib" is already a folder, so a file cannot take its name.
    assert.equal(archive.add('resources/h/lib', one), 'resources/h/lib_1');
    assert.equal(archive.size, 6);

    const entries = unzipSync(await archive.build());
    assert.deepEqual(Object.keys(entries).sort(), [
      'resources/h/Style.css',
      'resources/h/app',
      'resources/h/lib/util.js',
      'resources/h/lib_1',
      'resources/h/style_1.css',
      'resources/h_app_main.js',
    ]);
    assert.deepEqual(Buffer.from(entries['resources/h/lib/util.js'] ?? []), one);
  });
});

describe('POST /export', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('returns a page as HTML at all four paths', async () => {
    for (const path of restPaths('export')) {
      const reply = await post(server, path, { url: site.url('/article') });
      expectStatus(reply, 200);
      assert.equal(reply.type, 'text/html');
      assert.match(reply.text, /An Article About Harbours/);
      assert.match(reply.headers.get('content-disposition') ?? '', /^attachment; filename="article\.html"/);
      assert.equal(reply.headers.get('x-response-code'), '200');
    }
  });

  test('applies waits before taking the HTML', async () => {
    const reply = await post(server, '/export', {
      url: site.url('/'),
      waitForSelector: { selector: '#late', timeout: 10_000 },
    });
    expectStatus(reply, 200);
    assert.match(reply.text, /late content/);
  });

  test('returns the page and its resources as a zip', async () => {
    const reply = await post(server, '/export', { url: site.url('/'), includeResources: true });
    expectStatus(reply, 200);
    assert.equal(reply.type, 'application/zip');
    assert.match(reply.headers.get('content-disposition') ?? '', /\.zip"/);

    const entries = unzipSync(reply.bytes);
    const names = Object.keys(entries);
    for (const name of names) assertSafeEntryName(name);

    const folder = `resources/127.0.0.1_${site.port}`;
    assert.deepEqual(names.sort(), ['index.html', `${folder}/pixel.png`, `${folder}/script.js`, `${folder}/style.css`]);

    const pixel = Buffer.from(await (await fetch(site.url('/pixel.png'))).arrayBuffer());
    assert.deepEqual(Buffer.from(entries[`${folder}/pixel.png`] ?? []), pixel);
    assert.match(Buffer.from(entries[`${folder}/style.css`] ?? []).toString('utf8'), /font-family/);

    const page = Buffer.from(entries['index.html'] ?? []).toString('utf8');
    assert.match(page, /Hello from the fixture/);
    assert.ok(page.includes(`href="${folder}/style.css"`), page);
    assert.ok(page.includes(`src="${folder}/pixel.png"`) && page.includes(`src="${folder}/script.js"`), page);
    // Links a reader follows keep pointing at the site.
    assert.ok(page.includes(`href="${site.url('/plain')}"`), page);
  });

  test('returns resources that are not pages exactly as the site serves them', async () => {
    const pixel = Buffer.from(await (await fetch(site.url('/pixel.png'))).arrayBuffer());
    const image = await post(server, '/export', { url: site.url('/pixel.png') });
    expectStatus(image, 200);
    assert.equal(image.type, 'image/png');
    assert.deepEqual(image.bytes, pixel);
    assert.match(image.headers.get('content-disposition') ?? '', /filename="pixel\.png"/);
    assert.equal(image.headers.get('x-response-code'), '200');

    const data = await post(server, '/export', { url: site.url('/json') });
    expectStatus(data, 200);
    assert.equal(data.type, 'application/json');
    assert.equal(data.text, '{"ok":true,"items":[1,2,3]}');

    // The browser treats this one as a download; it is still returned as the file it is.
    const attachment = await post(server, '/export', { url: site.url('/download') });
    expectStatus(attachment, 200);
    assert.equal(attachment.type, 'text/csv');
    assert.equal(attachment.text, 'id,name\n1,alpha\n2,beta\n');
  });

  test('sends the requested headers with both ways of fetching', async () => {
    const reply = await post(server, '/export', {
      url: site.url('/headers'),
      headers: { 'X-Export-Probe': 'present' },
    });
    expectStatus(reply, 200);
    assert.equal((JSON.parse(reply.text) as Record<string, string>)['x-export-probe'], 'present');
    const seen = site.requests.filter((request) => request.path === '/headers').slice(-2);
    assert.equal(seen.length, 2);
    for (const request of seen) assert.equal(request.headers['x-export-probe'], 'present');
  });

  test('needs a URL and refuses fields that belong to other operations', async () => {
    expectTextError(await post(server, '/export', {}), 400, /url/);
    expectTextError(await post(server, '/export', { html: '<p>inline</p>' }), 400, /html/);
    expectTextError(
      await post(server, '/export', { url: site.url('/'), viewport: { width: 1, height: 1 } }),
      400,
      /viewport/,
    );
  });
});
