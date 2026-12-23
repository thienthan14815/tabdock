import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'docs-token';

describe('generated API reference', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer({ TOKEN });
  });

  after(async () => {
    await server.close();
  });

  test('/openapi.json needs the token and describes registered routes', async () => {
    assert.equal((await fetch(`${server.http}/openapi.json`)).status, 401);
    const spec = (await (await fetch(`${server.http}/openapi.json?token=${TOKEN}`)).json()) as {
      openapi: string;
      info: { version: string };
      paths: Record<string, Record<string, { operationId: string; security: unknown[]; 'x-status': string }>>;
      'x-websocket-routes': Array<{ paths: string[] }>;
      'x-protocol-extensions': string[];
    };
    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.info.version, server.services.version);
    assert.equal(spec.paths['/metrics']?.get?.operationId, 'management.metrics');
    assert.ok(spec.paths['/kill/{id}']?.get);
    assert.deepEqual(spec.paths['/active']?.get?.security, []);
    assert.equal(spec.paths['/proxy/cities']?.get?.['x-status'], 'unsupported');
    assert.ok(spec['x-websocket-routes'].some((route) => route.paths.includes('/chromium')));
    assert.ok(spec['x-protocol-extensions'].includes('reconnect'));

    const operationIds = Object.values(spec.paths).flatMap((operations) =>
      Object.values(operations).map((operation) => operation.operationId),
    );
    assert.equal(new Set(operationIds).size, operationIds.length, 'operation ids are unique');
    assert.doesNotMatch(JSON.stringify(spec), new RegExp(TOKEN));
  });

  test('the reference page is a static shell with a strict policy', async () => {
    const page = await fetch(`${server.http}/docs`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal((await fetch(`${server.http}/docs/app.js`)).status, 200);
    assert.equal((await fetch(`${server.http}/docs/style.css`)).status, 200);
    assert.equal((await fetch(`${server.http}/docs/index.html`)).status, 404);
    assert.equal((await fetch(`${server.http}/docs/..%2f..%2fpackage.json`)).status, 404);

    const root = await fetch(`${server.http}/?token=${TOKEN}`, { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), `/docs?token=${TOKEN}`);
  });

  test('the page renders the routes in a real browser without script errors', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}` });
    try {
      const page = await browser.newPage();
      const problems: string[] = [];
      page.on('pageerror', (error) => problems.push(String(error)));
      page.on('console', (message) => {
        if (message.type() === 'error') problems.push(message.text());
      });

      await page.goto(`${server.http}/docs?token=${TOKEN}`);
      await page.waitForSelector('.route');
      const total = await page.$$eval('.route:not([hidden])', (routes) => routes.length);
      assert.ok(total > 15);
      assert.match(await page.$eval('#version', (node) => node.textContent ?? ''), /^v\d/);

      await page.type('#filter', 'metrics');
      const filtered = await page.$$eval('.route:not([hidden])', (routes) =>
        routes.map((route) => route.textContent ?? ''),
      );
      assert.equal(filtered.length, 2);
      assert.ok(filtered.every((text) => text.includes('/metrics')));
      assert.deepEqual(problems, []);

      // Without a token the shell still loads and explains what is missing.
      await page.goto(`${server.http}/docs`);
      await page.waitForFunction(() => document.getElementById('state')?.textContent?.includes('token'));
    } finally {
      await browser.disconnect();
      await waitFor(() => server.services.browsers.list().length === 0);
    }
  });
});

describe('root page switch', () => {
  test('ENABLE_DEBUGGER=false removes the redirect at the root', async () => {
    const server = await startTestServer({ ENABLE_DEBUGGER: 'false' });
    try {
      assert.equal((await fetch(`${server.http}/`, { redirect: 'manual' })).status, 404);
      assert.equal((await fetch(`${server.http}/docs`)).status, 200);
    } finally {
      await server.close();
    }
  });
});
