import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectBrowsersGone, expectStatus, expectTextError, jsonOf, post, restPaths } from './helpers.ts';

interface UnblockReply {
  browserWSEndpoint: string | null;
  content: string | null;
  cookies: Array<{ name: string; value: string }>;
  screenshot: string | null;
  solved: boolean;
  ttl: number;
}

describe('POST /unblock', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('returns content, cookies and a screenshot at all four paths', async () => {
    for (const path of restPaths('unblock')) {
      const reply = await post(server, path, { url: site.url('/cookies') });
      expectStatus(reply, 200);
      const result = jsonOf<UnblockReply>(reply);
      assert.deepEqual(Object.keys(result).sort(), [
        'browserWSEndpoint',
        'content',
        'cookies',
        'screenshot',
        'solved',
        'ttl',
      ]);
      assert.equal(result.browserWSEndpoint, null);
      assert.equal(result.ttl, 0);
      // The operation is honest about not solving anything.
      assert.equal(result.solved, false);
      assert.match(result.content ?? '', /id="cookies"/);
      assert.ok(result.cookies.some((cookie) => cookie.name === 'fixture' && cookie.value === '1'));
      assert.deepEqual(Buffer.from(result.screenshot ?? '', 'base64').subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
      assert.equal(reply.headers.get('x-response-code'), '200');
    }
    await expectBrowsersGone(server);
  });

  test('launches in stealth mode and leaves out what was switched off', async () => {
    const reply = await post(server, '/unblock', {
      url: site.url('/headers'),
      cookies: false,
      screenshot: false,
      waitForTimeout: 100,
    });
    expectStatus(reply, 200);
    const result = jsonOf<UnblockReply>(reply);
    assert.deepEqual(result.cookies, []);
    assert.equal(result.screenshot, null);
    assert.match(result.content ?? '', /user-agent/);
    const seen = site.requests.findLast((request) => request.path === '/headers');
    assert.doesNotMatch(String(seen?.headers['user-agent']), /Headless/);

    const bare = await post(server, '/unblock', {
      url: site.url('/'),
      content: false,
      cookies: false,
      screenshot: false,
    });
    expectStatus(bare, 200);
    assert.equal(jsonOf<UnblockReply>(bare).content, null);
  });

  test('keeps the browser for a client to take over when asked for an endpoint', async () => {
    const reply = await post(server, '/unblock', {
      url: site.url('/'),
      browserWSEndpoint: true,
      ttl: 20_000,
      content: false,
      screenshot: false,
    });
    expectStatus(reply, 200);
    const result = jsonOf<UnblockReply>(reply);
    assert.equal(result.ttl, 20_000);
    assert.match(result.browserWSEndpoint ?? '', new RegExp(`^ws://127\\.0\\.0\\.1:${server.port}/reconnect/[\\w-]+$`));
    assert.equal(server.services.browsers.list().length, 1);

    const browser = await puppeteer.connect({ browserWSEndpoint: result.browserWSEndpoint ?? '' });
    try {
      const pages = await browser.pages();
      assert.ok(pages.some((page) => page.url() === site.url('/')));
    } finally {
      await browser.close();
    }
    await expectBrowsersGone(server);
  });

  test('refuses bodies outside its documented shape', async () => {
    expectTextError(await post(server, '/unblock', {}), 400, /url/);
    expectTextError(await post(server, '/unblock', { url: site.url('/'), cookies: [] }), 400, /cookies/);
    expectTextError(await post(server, '/unblock', { url: site.url('/'), html: '<p>x</p>' }), 400, /html/);
  });
});
