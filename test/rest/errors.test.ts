import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectBrowsersGone, expectStatus, expectTextError, get, post } from './helpers.ts';

const CODE = 'export default async () => "ran";';

/** A body every operation accepts, so each test can break exactly one thing. */
function validBodies(pageUrl: string): Record<string, Record<string, unknown>> {
  return {
    content: { url: pageUrl },
    pdf: { url: pageUrl },
    screenshot: { url: pageUrl },
    scrape: { url: pageUrl, elements: [{ selector: 'h1' }] },
    function: { code: CODE },
    download: { code: CODE },
    export: { url: pageUrl },
    performance: { url: pageUrl },
    unblock: { url: pageUrl },
  };
}

describe('REST request checks', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('every operation refuses a body field it does not know', async () => {
    for (const [name, body] of Object.entries(validBodies(site.url('/')))) {
      const reply = await post(server, `/${name}`, { ...body, surprise: true });
      expectTextError(reply, 400, /surprise/);
    }
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('every operation refuses a query parameter it does not know', async () => {
    for (const [name, body] of Object.entries(validBodies(site.url('/')))) {
      expectTextError(await post(server, `/chrome/${name}?surprise=1`, body), 400, /surprise/);
    }
    // A hosted-service feature this server does not have is named as such instead of being ignored.
    expectTextError(await post(server, '/content?proxy=residential', { url: site.url('/') }), 400, /proxy/);
    expectTextError(await post(server, '/content?body=%7B%7D', { url: site.url('/') }), 400, /body/);
  });

  test('refuses malformed and contradictory page bodies', async () => {
    const pageUrl = site.url('/');
    expectTextError(await post(server, '/content', '{"url": ', 'application/json'), 400);
    expectTextError(await post(server, '/content', {}), 400, /url.*html|html.*url/);
    expectTextError(await post(server, '/content', { url: pageUrl, html: '<p>both</p>' }), 400, /url.*html|html.*url/);
    expectTextError(await post(server, '/content', { url: 12 }), 400, /url/);
    expectTextError(await post(server, '/content', { url: 'not a url' }), 400);
    expectTextError(await post(server, '/content', { url: 'file:///etc/passwd' }), 403, /file/);
    expectTextError(await post(server, '/content', { url: pageUrl, gotoOptions: { waitUntil: 'whenever' } }), 400);
    expectTextError(await post(server, '/content', { url: pageUrl, gotoOptions: { signal: {} } }), 400, /signal/);
    expectTextError(await post(server, '/content', { url: pageUrl, rejectRequestPattern: ['('] }), 400, /pattern/i);

    // An expression that needs exponential time on a URL the page requests is stopped and named,
    // instead of freezing the server for every other client.
    const trap = `${site.url('/')}${'a'.repeat(48)}!`;
    const started = Date.now();
    const runaway = await post(server, '/content', {
      html: `<img src="${trap}"><p>still rendered</p>`,
      rejectRequestPattern: ['(a+)+$'],
    });
    expectTextError(runaway, 400, /rejectRequestPattern\[0\] took too long/);
    assert.ok(Date.now() - started < 20_000, 'the request ended long before the expression would have');
    const intercepted = await post(server, '/content', {
      html: `<img src="${trap}"><p>still rendered</p>`,
      requestInterceptors: [{ pattern: '(a+)+$', response: { body: 'x' } }],
    });
    expectTextError(intercepted, 400, /requestInterceptors\[0\]\.pattern took too long/);
    expectTextError(await post(server, '/content', { url: pageUrl, rejectResourceTypes: ['pictures'] }), 400);
    expectTextError(
      await post(server, '/content', { url: pageUrl, waitForFunction: { fn: 'this is not javascript' } }),
      400,
      /waitForFunction/,
    );
    expectTextError(await post(server, '/content', { html: '<p>x</p>', cookies: [{ name: 'a', value: 'b' }] }), 400);
  });

  test('the session time limit ends a request with 408', async () => {
    const started = Date.now();
    const reply = await post(server, '/content?timeout=1500', { url: site.url('/slow?ms=30000') });
    expectTextError(reply, 408);
    assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
    // The answer does not wait for the browser to be gone, but the browser must not outlive it for long.
    await expectBrowsersGone(server);
  });

  test('a URL that turns out to be a download is refused and saves nothing on the server', async () => {
    // A browser left to itself would save this into the downloads folder of whoever runs the server.
    const stem = `tabdock-rest-test-${randomBytes(6).toString('hex')}`;
    const name = `${stem}.bin`;
    const folder = join(homedir(), 'Downloads');
    const strays = async (): Promise<string[]> =>
      (await readdir(folder).catch(() => [])).filter((entry) => entry.startsWith(stem));
    site.route('/stray-download', (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${name}"`,
      });
      res.end(Buffer.from('stray download body'));
    });
    try {
      expectTextError(await post(server, '/content', { url: site.url('/stray-download') }), 400, /download/);
      expectTextError(await post(server, '/screenshot', { url: site.url('/stray-download') }), 400, /download/);
      const exported = await post(server, '/export', { url: site.url('/stray-download') });
      expectStatus(exported, 200);
      assert.equal(exported.text, 'stray download body');
      await delay(1000);
      assert.deepEqual(await strays(), []);
    } finally {
      for (const entry of await strays()) await rm(join(folder, entry), { force: true });
    }
  });

  test('GET is refused unless the operator allowed it', async () => {
    const reply = await get(server, '/content?body=%7B%22html%22%3A%22x%22%7D');
    expectStatus(reply, 405);
  });
});

describe('REST with the destination blocklist on', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ DISABLE_BLOCKLIST: 'false' });
  });

  after(() => closeAll(server, site));

  test('every navigating operation answers 403 for a private address', async () => {
    const bodies = validBodies(site.url('/'));
    for (const name of ['content', 'pdf', 'screenshot', 'scrape', 'export', 'unblock']) {
      expectTextError(await post(server, `/${name}`, bodies[name]), 403);
    }
    assert.equal(site.requests.length, 0);
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('inline HTML loads, but its requests to private addresses do not', async () => {
    const reply = await post(server, '/content', {
      html: `<p>inline survives</p><img src="${site.url('/pixel.png')}"><script src="${site.url('/script.js')}"></script>`,
    });
    expectStatus(reply, 200);
    assert.match(reply.text, /inline survives/);
    assert.equal(site.requests.length, 0);
  });

  test('code still runs, and the page it is given cannot reach private addresses', async () => {
    const plain = await post(server, '/function', { code: CODE });
    expectStatus(plain, 200);
    assert.equal(plain.text, 'ran');

    const reaching = await post(server, '/function', {
      code: 'export default async ({ page, context }) => { await page.goto(context.url); return page.content(); }',
      context: { url: site.url('/') },
    });
    expectTextError(reaching, 500, /ERR_BLOCKED_BY_CLIENT|ERR_FAILED|ERR_ACCESS_DENIED/);
    assert.equal(site.requests.length, 0);
  });
});

describe('REST over GET when the operator allows it', { timeout: 120_000 }, () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer({ ALLOW_GET: 'true' });
  });

  after(() => closeAll(server));

  test('reads the request body from the body parameter', async () => {
    const page = await get(
      server,
      `/content?body=${encodeURIComponent(JSON.stringify({ html: '<p>sent by GET</p>' }))}`,
    );
    expectStatus(page, 200);
    assert.match(page.text, /sent by GET/);

    const code = await get(server, `/function?body=${encodeURIComponent(JSON.stringify({ code: CODE }))}`);
    expectStatus(code, 200);
    assert.equal(code.text, 'ran');

    expectTextError(
      await get(server, `/content?body=${encodeURIComponent('{"html":"x","surprise":1}')}`),
      400,
      /surprise/,
    );
  });
});
