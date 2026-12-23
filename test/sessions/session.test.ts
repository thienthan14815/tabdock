import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { WebSocket } from 'ws';
import { connectPuppeteer } from '../../src/browsers/puppeteer-session.ts';
import type { BqlExecutor, BqlRequest, PublicBase } from '../../src/core/services.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestProxy } from '../helpers/proxy.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'sessions-api-token';
const COOKIE = 'sid=kept-on-disk';
const STORED = 'stored-login-token';
/** Other suites run browsers on the same machine, so nothing here assumes a quick browser. */
const SLOW = 60_000;
const TEST = { timeout: 300_000 };

interface Created {
  id: string;
  connect: string;
  stop: string;
  browserQL: string;
  ttl: number;
  cloudEndpointId: unknown;
  routingBase: string;
}

interface Reply {
  status: number;
  text: string;
  json<T = Record<string, unknown>>(): T;
}

/** Every response body the suite has seen, to prove afterwards that none carried the API token. */
const seenBodies: string[] = [];

async function call(url: string, init: RequestInit = {}): Promise<Reply> {
  const response = await fetch(url, init);
  const text = await response.text();
  seenBodies.push(text);
  return { status: response.status, text, json: <T>() => JSON.parse(text) as T };
}

/** Resolves with the HTTP answer to a WebSocket handshake that the server refused. */
function handshake(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => {
        seenBodies.push(body);
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    socket.on('open', () => {
      socket.close();
      reject(new Error('handshake unexpectedly succeeded'));
    });
    socket.on('error', () => undefined);
  });
}

function addLoginPage(site: FixtureSite): void {
  site.route('/login', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': `${COOKIE}; Max-Age=3600; Path=/` });
    res.end(
      `<!doctype html><title>Login</title><script>localStorage.setItem('auth', '${STORED}');</script><p id="done">in</p>`,
    );
  });
}

/** What a fresh page on the fixture site sees of the state a login left behind. */
async function loginState(browser: Browser, site: FixtureSite): Promise<{ cookie: string; auth: string | null }> {
  const page = await browser.newPage();
  await page.goto(site.url('/cookies'));
  const cookie = await page.$eval('#cookies', (element) => element.textContent ?? '');
  const auth = await page.evaluate(() => localStorage.getItem('auth'));
  await page.close();
  return { cookie, auth };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('long-lived sessions', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    addLoginPage(site);
    server = await startTestServer({ TOKEN, TIMEOUT: '120000' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  /** Clients and sessions of the running test, so that a failed test cannot disturb the next one. */
  const clients: Browser[] = [];
  const sessionIds: string[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      if (client.connected) await client.disconnect().catch(() => undefined);
    }
    for (const id of sessionIds.splice(0)) {
      await call(`${server.http}/session/${id}?token=${TOKEN}`, { method: 'DELETE' }).catch(() => undefined);
    }
    await noBrowsers();
  });

  async function connect(url: string): Promise<Browser> {
    const client = await puppeteer.connect({ browserWSEndpoint: url, defaultViewport: null });
    clients.push(client);
    return client;
  }

  const browsers = () => server.services.browsers.list();
  const sessionDir = (id: string): string => join(server.dataDir, 'sessions', id);
  const noBrowsers = (): Promise<unknown> => waitFor(() => browsers().length === 0, SLOW);
  /** True once the server has noticed that the last client left. */
  const detached = (): Promise<unknown> =>
    waitFor(() => browsers().every((browser) => browser.connections === 0), SLOW);
  const post = (path: string, body: unknown, token: string | null = TOKEN): Promise<Reply> =>
    call(`${server.http}${path}${token === null ? '' : `?token=${token}`}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  async function create(body: Record<string, unknown>): Promise<Created> {
    const reply = await post('/session', body);
    assert.equal(reply.status, 200, reply.text);
    const session = reply.json<Created>();
    sessionIds.push(session.id);
    return session;
  }

  async function logIn(browser: Browser): Promise<Page> {
    const page = await browser.newPage();
    await page.goto(site.url('/login'));
    await page.waitForSelector('#done');
    return page;
  }

  test('creating a session returns addresses that carry a secret of their own', TEST, async () => {
    const reply = await post('/session', { ttl: 60_000, label: 'checkout flow' });
    assert.equal(reply.status, 200, reply.text);
    const session = reply.json<Created>();
    sessionIds.push(session.id);
    assert.match(session.id, /^[0-9a-f-]{36}$/);
    assert.equal(session.ttl, 60_000);
    assert.equal(session.cloudEndpointId, null);
    assert.equal(session.routingBase, server.http);

    const secret = new URL(session.connect).searchParams.get('token') ?? '';
    assert.ok(secret.length >= 40, 'the secret is long enough to be unguessable');
    assert.notEqual(secret, TOKEN);
    assert.equal(session.connect, `${server.ws}/session/connect/${session.id}?token=${secret}`);
    assert.equal(session.stop, `${server.http}/session/${session.id}?token=${secret}`);
    assert.equal(session.browserQL, `${server.http}/session/bql/${session.id}?token=${secret}`);

    const stored = await readFile(join(sessionDir(session.id), 'session.json'), 'utf8');
    assert.doesNotMatch(stored, new RegExp(secret), 'only a digest of the secret is stored');
    assert.doesNotMatch(stored, new RegExp(TOKEN));
    assert.equal((JSON.parse(stored) as { label: string }).label, 'checkout flow');
    assert.equal(browsers().length, 0, 'no browser runs until a client connects');

    assert.equal((await call(`${session.stop}&force=true`, { method: 'DELETE' })).status, 200);
    assert.equal(existsSync(sessionDir(session.id)), false);
  });

  test('cookies and localStorage survive a reconnect that starts a new process', TEST, async () => {
    const session = await create({ ttl: 240_000 });
    const first = await connect(session.connect);
    const firstProcess = browsers()[0];
    assert.ok(firstProcess);
    assert.equal(firstProcess.userDataDir, join(sessionDir(session.id), 'user-data'));
    const page = await logIn(first);
    await page.evaluate(() => sessionStorage.setItem('tab', 'gone with the process'));
    await first.disconnect();
    await noBrowsers();
    assert.ok(existsSync(sessionDir(session.id)), 'the stored data outlives the process');

    const requestsBefore = site.requests.length;
    const second = await connect(session.connect);
    const secondProcess = browsers()[0];
    assert.ok(secondProcess);
    assert.notEqual(secondProcess.id, firstProcess.id, 'without processKeepAlive every connection gets a new process');
    assert.deepEqual(
      (await second.pages()).map((open) => open.url()),
      ['about:blank'],
      'a new process starts blank instead of reopening the tabs of the last one',
    );
    assert.equal(site.requests.length, requestsBefore, 'and loads nothing before its client asks');
    const state = await loginState(second, site);
    assert.match(state.cookie, new RegExp(COOKIE));
    assert.equal(state.auth, STORED);
    await second.disconnect();
    await noBrowsers();

    assert.equal((await call(session.stop, { method: 'DELETE' })).status, 200);
  });

  test('processKeepAlive keeps the process and its pages for the next client, then lets it go', TEST, async () => {
    const keepAlive = 12_000;
    const session = await create({ ttl: 240_000, processKeepAlive: keepAlive });
    const first = await connect(session.connect);
    const process = browsers()[0];
    assert.ok(process);
    const page = await logIn(first);
    await page.evaluate(() => sessionStorage.setItem('tab', 'still here'));
    await first.disconnect();
    await detached();

    await sleep(1000);
    assert.equal(browsers().length, 1, 'the process stays up after its client left');
    assert.equal(browsers()[0]?.id, process.id);
    assert.ok((process.keepAliveUntil ?? 0) > Date.now());

    const second = await connect(session.connect);
    assert.equal(browsers()[0]?.id, process.id, 'the same process serves the next client');
    const kept = (await second.pages()).find((candidate) => candidate.url().endsWith('/login'));
    assert.ok(kept, 'the page is still open');
    assert.equal(await kept.evaluate(() => sessionStorage.getItem('tab')), 'still here');
    assert.equal(await kept.evaluate(() => localStorage.getItem('auth')), STORED);
    assert.match(await kept.evaluate(() => document.cookie), new RegExp(COOKIE));
    await second.disconnect();

    await waitFor(() => browsers().length === 0, keepAlive + SLOW);
    const third = await connect(session.connect);
    assert.notEqual(browsers()[0]?.id, process.id, 'after the idle period a new process starts');
    const state = await loginState(third, site);
    assert.match(state.cookie, new RegExp(COOKIE));
    assert.equal(state.auth, STORED);
    await third.disconnect();
    await detached();

    assert.equal((await call(session.stop, { method: 'DELETE' })).status, 200);
    assert.equal(browsers().length, 0);
  });

  test('only one client at a time: a second one gets 429', TEST, async () => {
    const session = await create({ ttl: 240_000 });
    const first = await connect(session.connect);

    const second = await handshake(session.connect);
    assert.equal(second.status, 429);
    assert.match(second.body, /one client at a time/);
    const operator = await handshake(`${server.ws}/session/connect/${session.id}?token=${TOKEN}`);
    assert.equal(operator.status, 429, 'the API token does not get around the rule');
    assert.equal(browsers().length, 1);

    const secret = new URL(session.connect).searchParams.get('token') ?? '';
    const listing = await call(`${server.http}/sessions?token=${TOKEN}`);
    assert.equal(listing.status, 200);
    assert.match(listing.text, new RegExp(session.id), 'the running browser is listed under its session route');
    assert.doesNotMatch(listing.text, new RegExp(secret), 'but never with the session secret');

    await first.disconnect();
    await detached();
    const next = await connect(session.connect);
    assert.equal((await next.version()).length > 0, true);
    await next.disconnect();
    await noBrowsers();
    assert.equal((await call(session.stop, { method: 'DELETE' })).status, 200);
  });

  test('session routes take the session secret or the API token, and nothing else', TEST, async () => {
    const session = await create({ ttl: 240_000 });
    const other = await create({ ttl: 240_000 });
    const otherSecret = new URL(other.connect).searchParams.get('token') ?? '';
    const bare = (url: string): string => url.split('?')[0] ?? url;

    for (const query of ['', '?token=wrong', `?token=${otherSecret}`]) {
      const refused = await handshake(`${bare(session.connect)}${query}`);
      assert.equal(refused.status, 401, `connect ${query}`);
      assert.match(refused.body, /session token/);
      assert.equal((await call(`${bare(session.stop)}${query}`, { method: 'DELETE' })).status, 401, `stop ${query}`);
      const bql = await call(`${bare(session.browserQL)}${query}`, { method: 'POST', body: '{"query":"{ a }"}' });
      assert.equal(bql.status, 401, `browserQL ${query}`);
    }
    assert.equal(browsers().length, 0, 'a refused caller never starts a browser');
    assert.ok(existsSync(sessionDir(session.id)), 'a refused stop leaves the session alone');

    const viaHeader = await call(bare(session.stop), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${otherSecret}` },
    });
    assert.equal(viaHeader.status, 401);

    const unknown = '00000000-0000-4000-8000-000000000000';
    assert.equal((await handshake(`${server.ws}/session/connect/${unknown}?token=${TOKEN}`)).status, 404);
    assert.equal((await handshake(`${server.ws}/session/connect/not-an-id?token=${TOKEN}`)).status, 404);
    assert.equal((await call(`${server.http}/session/${unknown}?token=${TOKEN}`, { method: 'DELETE' })).status, 404);

    assert.equal((await post('/session', { ttl: 1000 }, null)).status, 401, 'creating needs the API token');
    assert.equal((await post('/session', { ttl: 1000 }, otherSecret)).status, 401, 'a session secret cannot create');

    const operator = await connect(`${server.ws}/session/connect/${session.id}?token=${TOKEN}`);
    assert.equal(browsers()[0]?.userDataDir, join(sessionDir(session.id), 'user-data'));
    await operator.disconnect();
    await noBrowsers();

    const refusedParam = await handshake(`${session.connect}&headless=false`);
    assert.equal(refusedParam.status, 400);
    assert.match(refusedParam.body, /fixed when the session is created/);
    const proprietary = await handshake(`${session.connect}&proxyCountry=us`);
    assert.equal(proprietary.status, 400);
    assert.match(proprietary.body, /proxy network/);
    assert.equal((await handshake(`${session.connect}&bogus=1`)).status, 400);
    assert.equal((await call(`${session.stop}&force=perhaps`, { method: 'DELETE' })).status, 400);
    assert.equal((await call(`${session.stop}&bogus=1`, { method: 'DELETE' })).status, 400);

    assert.equal((await call(`${server.http}/session/${session.id}?token=${TOKEN}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call(other.stop, { method: 'DELETE' })).status, 200);
  });

  test('stopping ends the client, closes the browser and deletes the directory', TEST, async () => {
    const session = await create({ ttl: 240_000, processKeepAlive: 60_000 });
    const browser = await connect(session.connect);
    await logIn(browser);
    const disconnected = new Promise<void>((resolve) => browser.once('disconnected', () => resolve()));

    const stopped = await call(session.stop, { method: 'DELETE' });
    assert.equal(stopped.status, 200, stopped.text);
    assert.deepEqual({ success: stopped.json().success, id: stopped.json().id }, { success: true, id: session.id });
    await disconnected;
    assert.equal(browsers().length, 0, 'the browser is gone when the stop call returns');
    assert.equal(existsSync(sessionDir(session.id)), false, 'the directory is gone when the stop call returns');

    assert.equal((await handshake(session.connect)).status, 404);
    assert.equal((await call(session.stop, { method: 'DELETE' })).status, 404);
    assert.equal((await call(session.browserQL, { method: 'POST', body: '{"query":"{ a }"}' })).status, 404);
  });

  test('a session ends at its ttl: client cut off, browser closed, directory removed', TEST, async () => {
    const idle = await create({ ttl: 15_000, processKeepAlive: 15_000 });
    const warm = await connect(idle.connect);
    await logIn(warm);
    await warm.disconnect();
    await detached();
    assert.equal(browsers().length, 1, 'an idle browser is waiting for its session to expire');

    const attached = await create({ ttl: 12_000 });
    const browser = await connect(attached.connect);
    await logIn(browser);
    const disconnected = new Promise<void>((resolve) => browser.once('disconnected', () => resolve()));

    await disconnected;
    await waitFor(
      () => browsers().length === 0 && !existsSync(sessionDir(idle.id)) && !existsSync(sessionDir(attached.id)),
      SLOW,
    );
    assert.equal((await handshake(idle.connect)).status, 404);
    assert.equal((await handshake(attached.connect)).status, 404);
    assert.equal((await call(attached.stop, { method: 'DELETE' })).status, 404);
  });

  test('POST /session/bql/<id> hands the session browser to the query-language module', TEST, async () => {
    const session = await create({ ttl: 240_000 });
    const query = { query: 'mutation Read { text }', variables: { path: '/plain' }, operationName: 'Read' };
    const send = (body: unknown, url = session.browserQL): Promise<Reply> =>
      call(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    // Whatever module this build registers is put back afterwards; the route reads it per request.
    const registered = server.services.bql;
    const calls: Array<{ request: BqlRequest; userDataDir: string | null; base: PublicBase; signal: AbortSignal }> = [];
    const standIn: BqlExecutor = {
      run: async (request, target) => {
        calls.push({ request, userDataDir: target.browser.userDataDir, base: target.base, signal: target.signal });
        const driver = await connectPuppeteer(target.browser, { signal: target.signal });
        try {
          const page = await driver.newPage();
          await page.goto(site.url(String(request.variables?.path)));
          return { data: { text: await page.evaluate(() => document.body.innerText) } };
        } finally {
          await driver.disconnect();
        }
      },
    };
    try {
      server.services.bql = null;
      const missing = await send(query);
      assert.equal(missing.status, 501);
      assert.match(missing.text, /query language/);
      assert.equal(browsers().length, 0, 'no browser is started for a request that cannot be served');

      server.services.bql = standIn;
      const reply = await send(query);
      assert.equal(reply.status, 200, reply.text);
      assert.deepEqual(reply.json(), { data: { text: 'plain text body' } });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]?.request, query);
      assert.equal(calls[0]?.userDataDir, join(sessionDir(session.id), 'user-data'));
      assert.deepEqual(calls[0]?.base, { http: server.http, ws: server.ws });
      assert.ok(calls[0]?.signal instanceof AbortSignal);
      await noBrowsers();

      assert.equal((await send(query, `${server.http}/session/bql/${session.id}?token=${TOKEN}`)).status, 200);
      await noBrowsers();

      const noQuery = await send({ variables: {} });
      assert.equal(noQuery.status, 400);
      assert.match(noQuery.text, /missing "query"/);
      const extra = await send({ ...query, surprise: true });
      assert.equal(extra.status, 400);
      assert.match(extra.text, /unknown property "surprise"/);
      assert.equal((await send(query, `${session.browserQL}&stealth=true`)).status, 400);
      assert.equal(calls.length, 2, 'refused requests never reach the module');

      const client = await connect(session.connect);
      const busy = await send(query);
      assert.equal(busy.status, 429);
      assert.match(busy.text, /one client at a time/);
      await client.disconnect();
      await noBrowsers();
    } finally {
      server.services.bql = registered;
    }
    assert.equal((await call(session.stop, { method: 'DELETE' })).status, 200);
  });

  test(
    'the request body is checked: missing ttl, unknown fields and unsupported options answer 400',
    TEST,
    async () => {
      const stored = await readdir(join(server.dataDir, 'sessions'));
      const refused: Array<[Record<string, unknown> | string, RegExp]> = [
        [{}, /missing "ttl"/],
        [{ ttl: 0 }, /ttl/],
        [{ ttl: -5 }, /ttl/],
        [{ ttl: '60000' }, /ttl/],
        [{ ttl: 91 * 24 * 60 * 60 * 1000 }, /ttl/],
        [{ ttl: 60_000, surprise: true }, /unknown property "surprise"/],
        [{ ttl: 60_000, processKeepAlive: 60_001 }, /processKeepAlive cannot be longer than ttl/],
        [{ ttl: 60_000, processKeepAlive: -1 }, /processKeepAlive/],
        [{ ttl: 60_000, proxy: { type: 'residential', country: 'us' } }, /no built-in proxy network/],
        [{ ttl: 60_000, proxy: { server: 'http://proxy.example:8080' } }, /proxy\.type must be "external"/],
        [{ ttl: 60_000, proxy: { type: 'external' } }, /proxy\.server is required/],
        [{ ttl: 60_000, proxy: { type: 'external', server: 'ftp://proxy.example:21' } }, /proxy\.server must use http/],
        [{ ttl: 60_000, proxy: { type: 'external', server: 'http://proxy.example', sticky: true } }, /proxy\.sticky/],
        [{ ttl: 60_000, replay: true }, /replay/],
        [{ ttl: 60_000, emulationOs: 'macos' }, /Fingerprint emulation/],
        [{ ttl: 60_000, caCertificates: ['x'] }, /certificate/],
        [{ ttl: 60_000, integrationId: 'abc' }, /secret-store/],
        [{ ttl: 60_000, extensions: ['one'] }, /extensions/],
        [{ ttl: 60_000, blockAdsInclude: 'easylist' }, /AD_HOSTS_FILE/],
        [{ ttl: 60_000, url: 'https://example.com' }, /"url" is not supported/],
        [{ ttl: 60_000, browser: 'firefox' }, /browser/],
        [{ ttl: 60_000, browser: 'stealth', stealth: true }, /stealth/],
        [{ ttl: 60_000, args: ['--remote-debugging-port=9222'] }, /managed by the server/],
        [{ ttl: 60_000, args: ['--user-data-dir=C:\\elsewhere'] }, /own data directory/],
        [{ ttl: 60_000, args: ['no-dashes'] }, /args entries must be browser flags/],
        [{ ttl: 60_000, defaultViewport: { width: 0, height: 600 } }, /defaultViewport\.width/],
        [{ ttl: 60_000, profile: '../../etc' }, /profile/],
        ['{"ttl": 60000', /not valid JSON/],
        ['', /empty/],
      ];
      for (const [body, reason] of refused) {
        const reply = await post('/session', body);
        assert.equal(reply.status, 400, `${JSON.stringify(body)} -> ${reply.text}`);
        assert.match(reply.text, reason, JSON.stringify(body));
      }
      assert.equal((await post('/session?bogus=1', { ttl: 60_000 }, null)).status, 401);
      const unknownQuery = await call(`${server.http}/session?token=${TOKEN}&bogus=1`, {
        method: 'POST',
        body: '{"ttl":1}',
      });
      assert.equal(unknownQuery.status, 400);
      const noProfile = await post('/session', { ttl: 60_000, profile: 'never-saved' });
      assert.equal(noProfile.status, 404);
      assert.match(noProfile.text, /never-saved/);

      assert.deepEqual(await readdir(join(server.dataDir, 'sessions')), stored, 'a refused request stores nothing');

      const accepted = await create({
        ttl: 60_000,
        replay: false,
        proxy: null,
        browser: 'stealth',
        headless: true,
        blockAds: true,
        args: ['--lang=fr-FR'],
        defaultViewport: { width: 800, height: 600 },
      });
      const browser = await connect(accepted.connect);
      const managed = browsers()[0];
      assert.equal(managed?.options.stealth, true);
      assert.equal(managed?.options.blockAds, true);
      assert.deepEqual(managed?.options.args, ['--lang=fr-FR']);
      const page = await browser.newPage();
      await page.goto(site.url('/'));
      assert.deepEqual(await page.evaluate(() => [navigator.language, navigator.webdriver]), ['fr-FR', false]);
      await browser.disconnect();
      await noBrowsers();
      assert.equal((await call(accepted.stop, { method: 'DELETE' })).status, 200);
    },
  );

  test('an external proxy with credentials carries the session traffic', TEST, async () => {
    const proxy = await startTestProxy('user:proxy-password');
    try {
      const session = await create({
        ttl: 240_000,
        proxy: {
          type: 'external',
          server: `http://127.0.0.1:${proxy.port}`,
          username: 'user',
          password: 'proxy-password',
        },
      });
      const browser = await connect(session.connect);
      const page = await browser.newPage();
      const response = await page.goto(`http://fixture.test:${site.port}/plain`);
      assert.equal(response?.status(), 200);
      assert.equal(response?.headers()['x-via-test-proxy'], '1');
      assert.ok(proxy.seen.includes(`GET http://fixture.test:${site.port}/plain`));
      assert.equal(proxy.refused, 0);
      const listing = await call(`${server.http}/sessions?token=${TOKEN}`);
      assert.doesNotMatch(listing.text, /proxy-password/);
      await browser.disconnect();
      await noBrowsers();
      assert.equal((await call(session.stop, { method: 'DELETE' })).status, 200);
    } finally {
      await proxy.close();
    }
  });
});

describe('sessions across a server restart', () => {
  test('the record and the stored data survive; the browser does not', TEST, async () => {
    const site = await startFixtureSite();
    addLoginPage(site);
    const first = await startTestServer({ TOKEN });
    let second: TestServer | null = null;
    try {
      const created = await call(`${first.http}/session?token=${TOKEN}`, {
        method: 'POST',
        body: JSON.stringify({ ttl: 600_000, processKeepAlive: 300_000 }),
      });
      assert.equal(created.status, 200, created.text);
      const session = created.json<Created>();
      const outdated = await call(`${first.http}/session?token=${TOKEN}`, {
        method: 'POST',
        body: JSON.stringify({ ttl: 600_000 }),
      });
      const outdatedId = outdated.json<Created>().id;
      const outdatedRecord = join(first.dataDir, 'sessions', outdatedId, 'session.json');

      const before = await puppeteer.connect({ browserWSEndpoint: session.connect });
      const page = await before.newPage();
      await page.goto(site.url('/login'));
      await page.waitForSelector('#done');
      const oldProcess = first.services.browsers.list()[0];
      assert.ok(oldProcess);
      await before.disconnect();
      await waitFor(() => first.services.browsers.list().every((browser) => browser.connections === 0), SLOW);
      assert.equal(first.services.browsers.list().length, 1, 'the process is being kept alive when the server stops');

      // Stops the server the way a restart would, keeping its data directory.
      await first.app.close();
      assert.equal(first.services.browsers.list().length, 0, 'stopping the server closes the kept browser');
      assert.ok(existsSync(join(first.dataDir, 'sessions', session.id, 'session.json')));

      // As if the second session's lifetime ran out while the server was down.
      const record = JSON.parse(await readFile(outdatedRecord, 'utf8')) as { expiresAt: number };
      await writeFile(outdatedRecord, JSON.stringify({ ...record, expiresAt: Date.now() - 1000 }));

      const restarted = await startTestServer({
        TOKEN,
        DATA_DIR: first.dataDir,
        DOWNLOAD_DIR: join(first.dataDir, 'downloads'),
      });
      second = restarted;
      const moved = (url: string): string => url.replace(first.http, restarted.http).replace(first.ws, restarted.ws);
      assert.equal(restarted.services.browsers.list().length, 0, 'no browser comes back by itself');

      const gone = await handshake(`${restarted.ws}/session/connect/${outdatedId}?token=${TOKEN}`);
      assert.equal(gone.status, 404, 'a session that ran out while the server was down is not restored');
      assert.equal(existsSync(join(first.dataDir, 'sessions', outdatedId)), false, 'and its data is removed at start');

      const afterRestart = await puppeteer.connect({ browserWSEndpoint: moved(session.connect) });
      const newProcess = restarted.services.browsers.list()[0];
      assert.ok(newProcess);
      assert.notEqual(newProcess.id, oldProcess.id);
      assert.equal(newProcess.userDataDir, join(first.dataDir, 'sessions', session.id, 'user-data'));
      assert.deepEqual(
        (await afterRestart.pages()).map((open) => open.url()),
        ['about:blank'],
        'the new process starts blank',
      );
      const state = await loginState(afterRestart, site);
      assert.match(state.cookie, new RegExp(COOKIE));
      assert.equal(state.auth, STORED);
      await afterRestart.disconnect();

      const stopped = await call(moved(session.stop), { method: 'DELETE' });
      assert.equal(stopped.status, 200, stopped.text);
      assert.equal(existsSync(join(first.dataDir, 'sessions', session.id)), false);
      assert.equal(restarted.services.browsers.list().length, 0);
    } finally {
      await second?.close();
      await first.close();
      await site.close();
    }
  });
});

describe('session limits', () => {
  test('the number of sessions is capped', TEST, async () => {
    const server = await startTestServer({ TOKEN });
    try {
      const createOne = (): Promise<Reply> =>
        call(`${server.http}/session?token=${TOKEN}`, { method: 'POST', body: JSON.stringify({ ttl: 600_000 }) });
      const replies: Reply[] = [];
      for (let batch = 0; batch < 10; batch += 1) {
        replies.push(...(await Promise.all(Array.from({ length: 10 }, createOne))));
      }
      assert.deepEqual([...new Set(replies.map((reply) => reply.status))], [200]);
      assert.equal(new Set(replies.map((reply) => reply.json<Created>().id)).size, 100);

      const overflow = await createOne();
      assert.equal(overflow.status, 429);
      assert.match(overflow.text, /100 sessions/);

      const freed = replies[0]?.json<Created>();
      assert.ok(freed);
      assert.equal((await call(freed.stop, { method: 'DELETE' })).status, 200);
      assert.equal((await createOne()).status, 200, 'stopping one makes room again');
    } finally {
      await server.close();
    }
  });
});

describe('admission to session routes on a full server', () => {
  test('a caller without the credential is refused before it can take or wait for a slot', TEST, async () => {
    const server = await startTestServer({ TOKEN, CONCURRENT: '1', QUEUED: '0', TIMEOUT: '120000' });
    const { limiter, metrics, browsers } = server.services;
    let holder: Browser | null = null;
    try {
      const create = async (): Promise<Created> => {
        const reply = await call(`${server.http}/session?token=${TOKEN}`, {
          method: 'POST',
          body: JSON.stringify({ ttl: 240_000 }),
        });
        assert.equal(reply.status, 200, reply.text);
        return reply.json<Created>();
      };
      const runQuery = (url: string): Promise<Reply> =>
        call(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"query":"{ a }"}' });
      const bare = (url: string): string => url.split('?')[0] ?? url;
      const slots = (): number[] => [limiter.running, limiter.waiting];

      const held = await create();
      const free = await create();
      const heldSecret = new URL(held.connect).searchParams.get('token') ?? '';
      holder = await puppeteer.connect({ browserWSEndpoint: held.connect });
      assert.deepEqual(slots(), [1, 0], 'the only slot is taken and nothing may wait');
      const before = metrics.total();

      // With no room left, a call that reached the queue would be answered 429.
      let refusals = 0;
      for (const query of ['', '?token=wrong', `?token=${heldSecret}`]) {
        const connect = await handshake(`${bare(free.connect)}${query}`);
        assert.equal(connect.status, 401, `connect ${query}`);
        assert.match(connect.body, /session token/);
        assert.deepEqual(slots(), [1, 0], `connect ${query}`);
        const posted = await runQuery(`${bare(free.browserQL)}${query}`);
        assert.equal(posted.status, 401, `browserQL ${query}`);
        assert.deepEqual(slots(), [1, 0], `browserQL ${query}`);
        refusals += 2;
      }
      const unknown = `00000000-0000-4000-8000-000000000000?token=${TOKEN}`;
      assert.equal((await handshake(`${server.ws}/session/connect/${unknown}`)).status, 404);
      assert.equal((await runQuery(`${server.http}/session/bql/${unknown}`)).status, 404);
      assert.equal((await handshake(`${free.connect}&headless=false`)).status, 400);
      assert.equal((await runQuery(`${free.browserQL}&bogus=1`)).status, 400);
      assert.deepEqual(slots(), [1, 0]);

      const refused = metrics.total();
      assert.equal(refused.unauthorized, before.unauthorized + refusals, 'each refusal is counted exactly once');
      assert.equal(refused.rejected, before.rejected, 'and none as a call turned away for lack of room');

      // A caller with the credential gets the answer every route gives on a full server.
      const ordinary = await handshake(`${server.ws}/chromium?token=${TOKEN}`);
      assert.equal(ordinary.status, 429);
      const full = await handshake(free.connect);
      assert.equal(full.status, 429);
      assert.equal(full.body, ordinary.body);
      assert.doesNotMatch(full.body, /one client at a time/);
      const fullQuery = await runQuery(free.browserQL);
      assert.equal(fullQuery.status, 429);
      assert.doesNotMatch(fullQuery.text, /one client at a time/);
      assert.equal((await runQuery(`${server.http}/session/bql/${free.id}?token=${TOKEN}`)).status, 429);
      assert.equal(metrics.total().rejected, before.rejected + 4);
      assert.equal(metrics.total().unauthorized, before.unauthorized + refusals);
      assert.deepEqual(slots(), [1, 0]);
      assert.equal(browsers.list().length, 1, 'no browser was started for any of these calls');

      // Stopping takes no slot, so it works on a full server; and it frees the slot its client held.
      assert.equal((await call(`${bare(held.stop)}?token=wrong`, { method: 'DELETE' })).status, 401);
      assert.equal((await call(held.stop, { method: 'DELETE' })).status, 200);
      await waitFor(() => limiter.running === 0, SLOW);
      holder = await puppeteer.connect({ browserWSEndpoint: free.connect });
      assert.deepEqual(slots(), [1, 0], 'with room again the same address is admitted and served');
      await holder.disconnect();
      await waitFor(() => limiter.running === 0 && browsers.list().length === 0, SLOW);
      assert.equal((await call(free.stop, { method: 'DELETE' })).status, 200);
    } finally {
      if (holder?.connected) await holder.disconnect().catch(() => undefined);
      await server.close();
    }
  });
});

// Last on purpose: it looks at what every suite above received.
test('the API token never appears in a response body', () => {
  assert.ok(seenBodies.length > 30, 'the suites recorded their responses');
  for (const body of seenBodies) assert.doesNotMatch(body, new RegExp(TOKEN));
});
