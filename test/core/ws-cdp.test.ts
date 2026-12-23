import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import { WebSocket } from 'ws';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'test-token';

/** Resolves with the HTTP status of a WebSocket handshake that the server refused. */
function handshakeStatus(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    socket.on('open', () => {
      socket.close();
      reject(new Error('handshake unexpectedly succeeded'));
    });
    socket.on('error', () => undefined);
  });
}

describe('DevTools-protocol WebSocket routes', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ TOKEN });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  // A failed assertion must not leave its browser behind for the next test to trip over.
  afterEach(async () => {
    await server.services.browsers.closeAll();
  });

  const endpoint = (path: string, query = ''): string =>
    `${server.ws}${path}?token=${TOKEN}${query ? `&${query}` : ''}`;

  test('rejects a missing or wrong token with 401', async () => {
    assert.equal((await handshakeStatus(`${server.ws}/chromium`)).status, 401);
    assert.equal((await handshakeStatus(`${server.ws}/chromium?token=nope`)).status, 401);
  });

  test('rejects unknown and unsupported query parameters with 400', async () => {
    const unknown = await handshakeStatus(endpoint('/chromium', 'bogus=1'));
    assert.equal(unknown.status, 400);
    assert.match(unknown.body, /bogus/);
    const proprietary = await handshakeStatus(endpoint('/chromium', 'proxyCountry=us'));
    assert.equal(proprietary.status, 400);
    assert.match(proprietary.body, /externalProxyServer/);
    const reserved = await handshakeStatus(endpoint('/chromium', '--remote-debugging-port=9222'));
    assert.equal(reserved.status, 400);
  });

  test('Puppeteer drives a page through the root path and the browser is cleaned up', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint('/') });
    const page = await browser.newPage();
    await page.goto(site.url('/'));
    assert.equal(await page.title(), 'Fixture Home');
    await page.waitForSelector('#late');
    const shot = await page.screenshot();
    assert.ok(shot.byteLength > 500);
    assert.equal(server.services.browsers.list().length, 1);
    await browser.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('Playwright connects over CDP', async () => {
    const browser = await chromium.connectOverCDP(endpoint('/chromium'));
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = await context.newPage();
    await page.goto(site.url('/plain'));
    assert.match(await page.content(), /plain text body/);
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('launch flags, headless and the launch JSON are applied', async () => {
    // Branded Chrome when the machine has it, so that route is exercised too.
    const kind = server.services.browsers.registry.resolve('chrome') ? 'chrome' : 'chromium';
    const launch = encodeURIComponent(JSON.stringify({ args: ['--window-size=1234,777'] }));
    const browser = await puppeteer.connect({
      browserWSEndpoint: endpoint(`/${kind}`, `launch=${launch}&--user-agent=FlagProbe/1.0`),
      defaultViewport: null,
    });
    const page = await browser.newPage();
    await page.goto(site.url('/'));
    const size = await page.evaluate(() => ({
      width: window.outerWidth,
      height: window.outerHeight,
      userAgent: navigator.userAgent,
    }));
    assert.equal(size.width, 1234);
    assert.equal(size.userAgent, 'FlagProbe/1.0');
    const managed = server.services.browsers.list()[0];
    assert.equal(managed?.kind, kind);
    assert.equal(managed?.options.headless, true);
    await browser.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('a download nobody handles stays inside the browser’s own data directory', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium') });
    const page = await browser.newPage();
    await page.goto(site.url('/download-page'));
    const managed = server.services.browsers.list()[0];
    assert.ok(managed?.userDataDir);
    const downloads = join(managed.userDataDir, 'Downloads');
    await page.click('#dl');
    await waitFor(
      () => existsSync(downloads) && readdirSync(downloads).some((name) => !name.endsWith('.crdownload')),
      20_000,
    );
    await browser.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
    await waitFor(() => !existsSync(managed.userDataDir ?? ''));
  });

  test('a data directory the client names brings back what was stored, and nothing else', async () => {
    const named = endpoint('/chromium', '--user-data-dir=kept-profile');
    const first = await puppeteer.connect({ browserWSEndpoint: named });
    const firstPage = await first.newPage();
    // The fixture's cookie has no expiry date, which is the kind a browser drops when it starts.
    await firstPage.goto(site.url('/cookies'));
    await firstPage.evaluate(() => localStorage.setItem('kept', 'yes'));
    const directory = server.services.browsers.list()[0]?.userDataDir;
    assert.ok(directory);
    await first.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
    assert.ok(existsSync(directory), 'a named data directory outlives its browser');

    const requestsBefore = site.requests.length;
    const second = await puppeteer.connect({ browserWSEndpoint: named });
    assert.deepEqual(
      (await second.pages()).map((page) => page.url()),
      ['about:blank'],
      'the tabs of the last run are not opened again',
    );
    assert.deepEqual(
      site.requests.slice(requestsBefore).map((request) => request.path),
      [],
      'nothing is loaded before the client asks',
    );
    const page = await second.newPage();
    await page.goto(site.url('/cookies'));
    assert.match(await page.$eval('#cookies', (node) => node.textContent ?? ''), /fixture=1/);
    assert.equal(await page.evaluate(() => localStorage.getItem('kept')), 'yes');
    await second.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('stealth hides the automation flag and the headless marker', async () => {
    const plain = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium') });
    const plainPage = await plain.newPage();
    await plainPage.goto(site.url('/'));
    assert.equal(await plainPage.evaluate(() => navigator.webdriver), true);
    await plain.disconnect();

    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium/stealth') });
    const page = await browser.newPage();
    await page.goto(site.url('/headers'));
    const seen = await page.evaluate(() => ({ webdriver: navigator.webdriver, userAgent: navigator.userAgent }));
    assert.equal(seen.webdriver, false);
    assert.doesNotMatch(seen.userAgent, /Headless/);
    const sent = JSON.parse(await page.evaluate(() => document.body.innerText)) as Record<string, string>;
    assert.doesNotMatch(sent['user-agent'] ?? '', /Headless/);
    await browser.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('timezone and blockAds are applied to pages', async () => {
    const browser = await puppeteer.connect({
      browserWSEndpoint: endpoint('/chromium', 'timezone=Asia/Tokyo&blockAds=true'),
    });
    const page = await browser.newPage();
    await page.goto(site.url('/timezone'));
    await waitFor(
      async () => (await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)) === 'Asia/Tokyo',
    );
    await assert.rejects(page.goto('http://stats.doubleclick.net/', { timeout: 10_000 }), /ERR_NAME_NOT_RESOLVED/);
    await browser.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('a second client can attach to a running browser and to one of its pages', async () => {
    const first = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium', 'trackingId=job-42') });
    const page = await first.newPage();
    await page.goto(site.url('/form'));
    const managed = server.services.browsers.list()[0];
    assert.ok(managed);
    assert.equal(managed.options.trackingId, 'job-42');

    const second = await puppeteer.connect({ browserWSEndpoint: endpoint(`/devtools/browser/${managed.id}`) });
    const titles = await Promise.all((await second.pages()).map((candidate) => candidate.title()));
    assert.ok(titles.includes('Form'));
    assert.equal(managed.connections, 2);
    await second.disconnect();

    const pages = await server.services.browsers.pages(managed);
    const target = pages.find((candidate) => candidate.title === 'Form');
    assert.ok(target);
    const raw = new WebSocket(endpoint(`/devtools/page/${target.id}`));
    await new Promise((resolve, reject) => raw.once('open', resolve).once('error', reject));
    const reply = await new Promise<string>((resolve) => {
      raw.once('message', (data) => resolve(data.toString()));
      raw.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.title' } }));
    });
    assert.match(reply, /"value":"Form"/);
    raw.close();

    assert.equal((await handshakeStatus(endpoint('/devtools/browser/does-not-exist'))).status, 404);
    await first.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('extension commands: unknown names fail, reconnect keeps the browser for a later client', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium') });
    const page = await browser.newPage();
    await page.goto(site.url('/form'));
    await page.type('#name', 'kept');
    const session = await page.createCDPSession();

    await assert.rejects(
      (session as unknown as { send(method: string): Promise<unknown> }).send('Tabdock.noSuchCommand'),
      /wasn't found/,
    );

    const send = (
      session as unknown as { send(method: string, params?: object): Promise<Record<string, unknown>> }
    ).send.bind(session);
    const result = await send('Browserless.reconnect', { timeout: 20_000 });
    assert.equal(result.error, null);
    const reconnectUrl = String(result.browserWSEndpoint);
    assert.match(reconnectUrl, new RegExp(`^${server.ws}/reconnect/[0-9a-f-]+$`));
    await browser.disconnect();

    // The browser survives its last client and still holds the page state.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(server.services.browsers.list().length, 1);
    const again = await puppeteer.connect({ browserWSEndpoint: `${reconnectUrl}?token=${TOKEN}` });
    const restored = (await again.pages()).find((candidate) => candidate.url().endsWith('/form'));
    assert.ok(restored);
    assert.equal(await restored.$eval('#name', (input) => (input as HTMLInputElement).value), 'kept');
    await again.close();
    await waitFor(() => server.services.browsers.list().length === 0);

    assert.equal((await handshakeStatus(`${reconnectUrl}?token=${TOKEN}`)).status, 404);
  });

  test('a session the client ends normally counts as successful', async () => {
    const before = server.services.metrics.total();
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium') });
    const page = await browser.newPage();
    await page.goto(site.url('/'));
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0);
    await waitFor(() => server.services.limiter.running === 0);
    const closed = server.services.metrics.total();
    assert.equal(closed.successful - before.successful, 1);
    assert.equal(closed.error - before.error, 0);

    const second = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium') });
    await second.newPage();
    await second.disconnect();
    await waitFor(() => server.services.browsers.list().length === 0);
    await waitFor(() => server.services.limiter.running === 0);
    const disconnected = server.services.metrics.total();
    assert.equal(disconnected.successful - closed.successful, 1);
    assert.equal(disconnected.error - closed.error, 0);
  });

  test('the per-request timeout ends the session and closes the browser', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: endpoint('/chromium', 'timeout=1500') });
    const disconnected = new Promise<void>((resolve) => browser.once('disconnected', () => resolve()));
    const started = Date.now();
    await disconnected;
    assert.ok(Date.now() - started < 8000);
    await waitFor(() => server.services.browsers.list().length === 0);
    const total = server.services.metrics.total();
    assert.ok(total.timedout >= 1);
  });
});

describe('server addresses', () => {
  test('localBase points at the listening socket and solveCaptcha reports that it is unavailable', async () => {
    const server = await startTestServer({});
    try {
      assert.deepEqual(server.services.localBase(), { http: server.http, ws: server.ws });
      const browser = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium` });
      const page = await browser.newPage();
      const session = await page.createCDPSession();
      const result = await (session as unknown as { send(method: string): Promise<Record<string, unknown>> }).send(
        'Browserless.solveCaptcha',
      );
      assert.equal(result.solved, false);
      assert.equal(result.ok, false);
      await browser.disconnect();
      await waitFor(() => server.services.browsers.list().length === 0);
    } finally {
      await server.close();
    }
  });
});
