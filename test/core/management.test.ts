import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { WebSocket } from 'ws';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'mgmt-token';

describe('management endpoints', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ TOKEN, QUEUE_ALERT_URL: 'https://hooks.example/alert?key=hidden' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const get = (path: string, init: RequestInit = {}) =>
    fetch(`${server.http}${path}${path.includes('?') ? '&' : '?'}token=${TOKEN}`, init);
  const json = async <T = Record<string, unknown>>(path: string): Promise<T> => {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    return (await response.json()) as T;
  };

  test('/config never reveals the token or alert URL secrets', async () => {
    const response = await get('/config');
    const text = await response.text();
    assert.doesNotMatch(text, new RegExp(TOKEN));
    assert.doesNotMatch(text, /hidden/);
    const config = JSON.parse(text) as Record<string, unknown>;
    assert.equal(config.token, '<redacted>');
    assert.equal(config.concurrent, 10);
    assert.equal(config.timeout, 30_000);
    assert.equal(config.queuedAlertURL, 'https://hooks.example/alert');
  });

  test('/metrics, /metrics/total and /pressure have the documented shape', async () => {
    const periods = await json<Array<Record<string, unknown>>>('/metrics');
    assert.ok(Array.isArray(periods) && periods.length >= 1);
    const fields = [
      'date',
      'successful',
      'error',
      'queued',
      'rejected',
      'unhealthy',
      'unauthorized',
      'timedout',
      'running',
      'maxConcurrent',
      'sessionTimes',
      'minTime',
      'maxTime',
      'meanTime',
      'totalTime',
      'units',
      'cpu',
      'memory',
    ];
    for (const field of fields) assert.ok(field in (periods[0] ?? {}), field);
    const total = await json('/metrics/total');
    for (const field of fields) assert.ok(field in total, field);
    const { pressure } = await json<{ pressure: Record<string, unknown> }>('/pressure');
    assert.equal(pressure.isAvailable, true);
    assert.equal(pressure.maxConcurrent, 10);
    assert.equal(pressure.maxQueued, 10);
    assert.equal(pressure.running, 0);
    assert.equal(typeof pressure.date, 'number');
  });

  test('/sessions and /json/list describe running browsers with public addresses only', async () => {
    const browser = await puppeteer.connect({
      browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}&trackingId=listing`,
    });
    const page = await browser.newPage();
    await page.goto(site.url('/article'));

    const sessions = await json<Array<Record<string, unknown>>>('/sessions');
    const browserEntry = sessions.find((entry) => entry.type === 'browser');
    const pageEntry = sessions.find((entry) => entry.type === 'page' && entry.title === 'An Article About Harbours');
    assert.ok(browserEntry && pageEntry);
    assert.equal(browserEntry.trackingId, 'listing');
    assert.equal(browserEntry.numbConnected, 1);
    assert.equal(browserEntry.running, true);
    assert.equal(browserEntry.routePath, '/chromium');
    assert.equal(browserEntry.killURL, `${server.http}/kill/${String(browserEntry.id)}`);
    assert.equal(pageEntry.browserId, browserEntry.id);
    assert.equal(pageEntry.webSocketDebuggerUrl, `${server.ws}/devtools/page/${String(pageEntry.id)}`);
    assert.equal(pageEntry.browserWSEndpoint, `${server.ws}/devtools/browser/${String(browserEntry.id)}`);
    const serialized = JSON.stringify(sessions);
    assert.doesNotMatch(serialized, new RegExp(TOKEN));
    assert.doesNotMatch(
      serialized,
      new RegExp(`127\\.0\\.0\\.1:(?!${server.port}|${site.port})\\d+`),
      'no loopback debugging port leaks',
    );

    const list = await json<Array<Record<string, unknown>>>('/json/list');
    assert.ok(list.some((entry) => entry.id === pageEntry.id));

    assert.equal((await get('/kill/unknown-id')).status, 404);
    const disconnected = new Promise<void>((resolve) => browser.once('disconnected', () => resolve()));
    const killed = await get('/kill/listing');
    assert.equal(killed.status, 200);
    assert.match((await killed.json()) as string, /Closed 1 browser/);
    await disconnected;
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('DELETE /browser/<id> closes one browser', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}` });
    const id = server.services.browsers.list()[0]?.id;
    assert.ok(id);
    assert.equal((await get('/browser/not-a-browser', { method: 'DELETE' })).status, 404);
    const disconnected = new Promise<void>((resolve) => browser.once('disconnected', () => resolve()));
    assert.equal((await get(`/browser/${id}`, { method: 'DELETE' })).status, 204);
    await disconnected;
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('/json/version, /json/protocol and /meta report versions', async () => {
    const version = await json('/json/version');
    assert.match(String(version.Browser), /^(Chrome|HeadlessChrome|Chromium|Edg)\//);
    assert.equal(version.webSocketDebuggerUrl, server.ws);
    const protocol = await json<{ domains: unknown[] }>('/json/protocol');
    assert.ok(protocol.domains.length > 20);
    const meta = await json('/meta');
    assert.match(String(meta.version), /^\d+\.\d+\.\d+/);
    assert.match(String(meta.chromium), /^\d+\./);
    assert.match(String((meta.playwright as string[])[0]), /^\d+\./);
    assert.match(String((meta.puppeteer as string[])[0]), /^\d+\./);
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('PUT /json/new opens a page a client can attach to', async () => {
    const response = await get('/json/new', { method: 'PUT' });
    assert.equal(response.status, 200);
    const target = (await response.json()) as { id: string; webSocketDebuggerUrl: string; browserId: string };
    assert.equal(target.webSocketDebuggerUrl, `${server.ws}/devtools/page/${target.id}`);
    const socket = new WebSocket(`${target.webSocketDebuggerUrl}?token=${TOKEN}`);
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    const reply = await new Promise<string>((resolve) => {
      socket.once('message', (data) => resolve(data.toString()));
      socket.send(JSON.stringify({ id: 7, method: 'Runtime.evaluate', params: { expression: '6 * 7' } }));
    });
    assert.match(reply, /"value":42/);
    socket.close();
    assert.equal((await get('/kill/all')).status, 200);
    await waitFor(() => server.services.browsers.list().length === 0);
  });

  test('services that are not provided answer 501 with a reason', async () => {
    const cities = await get('/proxy/cities');
    assert.equal(cities.status, 501);
    assert.match(await cities.text(), /externalProxyServer/);
    assert.equal((await get('/agent/run', { method: 'POST', body: '{}' })).status, 501);
    assert.equal((await get('/scrapers/some-site/run', { method: 'POST', body: '{}' })).status, 501);
    assert.equal((await get('/integrations/vault/items')).status, 501);
    const status = await new Promise<number>((resolve) => {
      const socket = new WebSocket(`${server.ws}/chromium/cli?token=${TOKEN}`);
      socket.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      socket.on('error', () => undefined);
    });
    assert.equal(status, 501);
  });
});
