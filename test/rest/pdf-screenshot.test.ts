import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectStatus, expectTextError, post, restPaths, type Reply } from './helpers.ts';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

function assertPdf(reply: Reply): void {
  expectStatus(reply, 200);
  assert.equal(reply.type, 'application/pdf');
  assert.equal(reply.bytes.subarray(0, 5).toString('latin1'), '%PDF-');
}

/** Width and height from the header chunk of a PNG. */
function pngSize(bytes: Buffer): { width: number; height: number } {
  assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE, 'not a PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('POST /pdf and /screenshot', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    site.route('/broken-style', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><link rel="stylesheet" href="/status/404"></head><body><img src="/status/500"><p>broken</p></body></html>',
      );
    });
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('pdf is served at all four paths', async () => {
    for (const path of restPaths('pdf')) {
      const reply = await post(server, path, { url: site.url('/article') });
      assertPdf(reply);
      assert.equal(reply.headers.get('x-response-code'), '200');
    }
  });

  test('pdf applies print options and inline HTML', async () => {
    const portrait = await post(server, '/pdf', { html: '<h1>Report</h1><p>body</p>', options: { format: 'A4' } });
    assertPdf(portrait);
    const landscape = await post(server, '/pdf', {
      html: '<h1>Report</h1><p>body</p>',
      options: { format: 'A4', landscape: true, printBackground: true, margin: { top: '1cm', bottom: '1cm' } },
      emulateMediaType: 'screen',
    });
    assertPdf(landscape);
    assert.notDeepEqual(landscape.bytes, portrait.bytes);
  });

  test('pdf refuses options it cannot honour', async () => {
    expectTextError(await post(server, '/pdf', { html: '<p>x</p>', options: { fullPage: true } }), 400, /fullPage/);
    expectTextError(await post(server, '/pdf', { html: '<p>x</p>', options: { path: 'out.pdf' } }), 400, /path/);
  });

  test('screenshot is served at all four paths as PNG by default', async () => {
    for (const path of restPaths('screenshot')) {
      const reply = await post(server, path, { url: site.url('/'), viewport: { width: 800, height: 600 } });
      expectStatus(reply, 200);
      assert.equal(reply.type, 'image/png');
      assert.deepEqual(pngSize(reply.bytes), { width: 800, height: 600 });
      assert.equal(reply.headers.get('x-response-code'), '200');
      assert.equal(reply.headers.get('x-failed-resource-count'), '0');
    }
  });

  test('screenshot produces JPEG and base64 output', async () => {
    const jpeg = await post(server, '/screenshot', {
      url: site.url('/'),
      options: { type: 'jpeg', quality: 60 },
    });
    expectStatus(jpeg, 200);
    assert.equal(jpeg.type, 'image/jpeg');
    assert.deepEqual(jpeg.bytes.subarray(0, 3), JPEG_SIGNATURE);

    const encoded = await post(server, '/screenshot', { url: site.url('/'), options: { encoding: 'base64' } });
    expectStatus(encoded, 200);
    assert.equal(encoded.type, 'text/plain');
    assert.match(encoded.text, /^[A-Za-z0-9+/]+=*$/);
    pngSize(Buffer.from(encoded.text, 'base64'));
  });

  test('screenshot captures the full page, with and without scrolling through it first', async () => {
    const viewport = { width: 800, height: 600 };
    const visible = await post(server, '/screenshot', { url: site.url('/tall'), viewport });
    expectStatus(visible, 200);
    assert.equal(pngSize(visible.bytes).height, 600);

    const full = await post(server, '/screenshot', { url: site.url('/tall'), viewport, options: { fullPage: true } });
    expectStatus(full, 200);
    assert.ok(pngSize(full.bytes).height >= 3000, `height ${pngSize(full.bytes).height}`);

    const scrolled = await post(server, '/screenshot', {
      url: site.url('/tall'),
      viewport,
      scrollPage: true,
      options: { fullPage: true },
    });
    expectStatus(scrolled, 200);
    assert.ok(pngSize(scrolled.bytes).height >= 3000);
  });

  test('screenshot captures one element by selector and a clip rectangle', async () => {
    const element = await post(server, '/screenshot', {
      url: site.url('/'),
      viewport: { width: 800, height: 600 },
      selector: '#title',
    });
    expectStatus(element, 200);
    const size = pngSize(element.bytes);
    assert.ok(size.height > 0 && size.height < 200, `height ${size.height}`);

    const clipped = await post(server, '/screenshot', {
      url: site.url('/'),
      options: { clip: { x: 0, y: 0, width: 120, height: 80 } },
    });
    expectStatus(clipped, 200);
    assert.deepEqual(pngSize(clipped.bytes), { width: 120, height: 80 });
  });

  test('screenshot counts resources that failed to load', async () => {
    const reply = await post(server, '/screenshot', { url: site.url('/broken-style') });
    expectStatus(reply, 200);
    assert.equal(reply.headers.get('x-failed-stylesheet-count'), '1');
    assert.equal(reply.headers.get('x-failed-resource-count'), '2');
  });

  test('blockConsentModals hides a consent banner', async () => {
    const html =
      '<body style="margin:0"><div id="onetrust-banner-sdk" style="background:#c00;height:300px">We use cookies</div><p>page</p></body>';
    const shown = await post(server, '/screenshot', { html });
    const hidden = await post(server, '/screenshot', { html, blockConsentModals: true });
    const absent = await post(server, '/screenshot', { html: '<body style="margin:0"><p>page</p></body>' });
    expectStatus(shown, 200);
    expectStatus(hidden, 200);
    expectStatus(absent, 200);
    assert.notDeepEqual(hidden.bytes, shown.bytes);
    assert.deepEqual(hidden.bytes, absent.bytes);

    assertPdf(await post(server, '/pdf', { html, blockConsentModals: true }));
  });

  test('screenshot refuses contradictory options', async () => {
    const html = '<p>x</p>';
    expectTextError(
      await post(server, '/screenshot', {
        html,
        options: { fullPage: true, clip: { x: 0, y: 0, width: 10, height: 10 } },
      }),
      400,
      /clip/,
    );
    expectTextError(await post(server, '/screenshot', { html, selector: 'p', options: { fullPage: true } }), 400);
    expectTextError(await post(server, '/screenshot', { html, options: { quality: 50 } }), 400, /quality/);
    expectTextError(await post(server, '/screenshot', { html, options: { path: 'shot.png' } }), 400, /path/);
    expectTextError(await post(server, '/screenshot', { html, selector: 'p[' }), 400, /selector/);
  });
});
