import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium, firefox, webkit } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import { WebSocket } from 'ws';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestProxy } from '../helpers/proxy.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'pw-token';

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

describe('Playwright-protocol WebSocket routes', () => {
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

  for (const kind of ['chrome', 'chromium'] as const) {
    test(`browserType.connect drives ${kind}`, async (t) => {
      if (!server.services.browsers.registry.resolve(kind)) {
        t.skip(`${kind} is not installed on this machine`);
        return;
      }
      const browser = await chromium.connect(`${server.ws}/${kind}/playwright?token=${TOKEN}`);
      const page = await browser.newPage();
      await page.goto(site.url('/'));
      assert.equal(await page.title(), 'Fixture Home');
      await page.locator('#late').waitFor();
      assert.equal(await page.locator('#title').textContent(), 'Hello from the fixture');
      const managed = server.services.browsers.list()[0];
      assert.equal(managed?.protocol, 'playwright');
      assert.equal(managed?.kind, kind);
      await browser.close();
      await waitFor(() => server.services.browsers.list().length === 0);
    });
  }

  for (const [kind, type] of [
    ['firefox', firefox],
    ['webkit', webkit],
  ] as const) {
    test(`browserType.connect drives ${kind}`, { timeout: 180_000 }, async (t) => {
      if (!server.services.browsers.registry.resolve(kind)) {
        t.skip(`${kind} is not installed on this machine`);
        return;
      }
      const browser = await type.connect(`${server.ws}/${kind}/playwright?token=${TOKEN}`, { timeout: 120_000 });
      try {
        const page = await browser.newPage();
        await page.goto(site.url('/'));
        assert.equal(await page.title(), 'Fixture Home');
        await page.locator('#late').waitFor();
        assert.match(
          await page.evaluate(() => navigator.userAgent),
          kind === 'firefox' ? /Firefox\// : /AppleWebKit\//,
        );
        const managed = server.services.browsers.list()[0];
        assert.equal(managed?.protocol, 'playwright');
        assert.equal(managed?.kind, kind);
      } finally {
        await browser.close();
      }
      await waitFor(() => server.services.browsers.list().length === 0, 30_000);
    });
  }

  test('a browser that is not installed answers 404 with a hint', async (t) => {
    const missing = (['firefox', 'webkit'] as const).find((kind) => !server.services.browsers.registry.resolve(kind));
    if (!missing) {
      t.skip('firefox and webkit are both installed');
      return;
    }
    const response = await handshakeStatus(`${server.ws}/${missing}/playwright?token=${TOKEN}`);
    assert.equal(response.status, 404);
    assert.match(response.body, new RegExp(`${missing.toUpperCase()}_PATH`));
  });

  test('refuses options that only exist on DevTools routes', async () => {
    assert.equal((await handshakeStatus(`${server.ws}/chrome/playwright?token=${TOKEN}&stealth=true`)).status, 400);
    assert.equal((await handshakeStatus(`${server.ws}/chrome/playwright?token=${TOKEN}&nope=1`)).status, 400);
  });
});

describe('external proxy with credentials', () => {
  test('page traffic goes through the operator proxy and the helper is cleaned up', async () => {
    const site = await startFixtureSite();
    const proxy = await startTestProxy('user:secret');
    const server = await startTestServer({ TOKEN });
    try {
      const proxyUrl = encodeURIComponent(`http://user:secret@127.0.0.1:${proxy.port}`);
      const browser = await puppeteer.connect({
        browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}&externalProxyServer=${proxyUrl}`,
      });
      const page = await browser.newPage();
      const response = await page.goto(`http://fixture.test:${site.port}/plain`);
      assert.equal(response?.status(), 200);
      assert.equal(response?.headers()['x-via-test-proxy'], '1');
      assert.match(await page.content(), /plain text body/);
      assert.ok(proxy.seen.some((line) => line === `GET http://fixture.test:${site.port}/plain`));
      assert.equal(proxy.refused, 0);

      const listing = (await (await fetch(`${server.http}/sessions?token=${TOKEN}`)).json()) as unknown[];
      assert.doesNotMatch(JSON.stringify(listing), /secret/, 'proxy credentials never appear in listings');
      await browser.disconnect();
      await waitFor(() => server.services.browsers.list().length === 0);
    } finally {
      await server.close();
      await proxy.close();
      await site.close();
    }
  });
});
