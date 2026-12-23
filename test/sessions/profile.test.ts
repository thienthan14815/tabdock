import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core';
import { WebSocket } from 'ws';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'profiles-api-token';
const FIRST = { cookie: 'sid=first-login', stored: 'first-stored-token' };
const RENEWED = { cookie: 'sid=renewed-login', stored: 'renewed-stored-token' };
/** Other suites run browsers on the same machine, so nothing here assumes a quick browser. */
const SLOW = 60_000;
const TEST = { timeout: 300_000 };
const PROFILE_FILE = /^[0-9a-f-]{36}\.json$/;

interface Reply {
  status: number;
  text: string;
  json<T = Record<string, unknown>>(): T;
}

interface ProfileInfo {
  id: string;
  name: string;
  cookieCount: number;
  originCount: number;
  captureSettings: Record<string, unknown>;
  domainAuth: Array<{ domain: string; status: string; expiresAt: string | null }>;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  size: number;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
}

interface State {
  cookies: StateCookie[];
  origins: Array<{ origin: string; localStorage: Record<string, string> }>;
}

type CommandResult = Record<string, unknown>;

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

/** Sends one of this server's own protocol commands, which Puppeteer's typings do not know. */
function command(session: CDPSession, method: string, params: Record<string, unknown> = {}): Promise<CommandResult> {
  return (session as unknown as { send(method: string, params: object): Promise<CommandResult> }).send(method, params);
}

function addLoginPages(site: FixtureSite): void {
  const page =
    (login: typeof FIRST) =>
    (_req: unknown, res: ServerResponse): void => {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': `${login.cookie}; Max-Age=2592000; Path=/`,
      });
      res.end(
        `<!doctype html><title>Login</title><script>localStorage.setItem('auth', '${login.stored}');</script><p id="done">in</p>`,
      );
    };
  site.route('/login', page(FIRST));
  site.route('/relogin', page(RENEWED));
}

describe('saved login profiles', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    addLoginPages(site);
    server = await startTestServer({ TOKEN, TIMEOUT: '120000' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const browsers = () => server.services.browsers.list();
  const noBrowsers = (): Promise<unknown> => waitFor(() => browsers().length === 0, SLOW);
  const api = (path: string): string => `${server.http}${path}${path.includes('?') ? '&' : '?'}token=${TOKEN}`;
  const get = (path: string): Promise<Reply> => call(api(path));
  const send = (method: string, path: string, body?: unknown): Promise<Reply> =>
    call(api(path), {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const chromium = (query = ''): string => `${server.ws}/chromium?token=${TOKEN}${query}`;

  async function visit(browser: Browser, path: string): Promise<Page> {
    const page = await browser.newPage();
    await page.goto(site.url(path));
    await page.waitForSelector('#done');
    return page;
  }

  /** What a fresh page on the fixture site sees of the state a login left behind. */
  async function loginState(browser: Browser): Promise<{ cookie: string; auth: string | null }> {
    const page = await browser.newPage();
    await page.goto(site.url('/cookies'));
    const cookie = await page.$eval('#cookies', (element) => element.textContent ?? '');
    const auth = await page.evaluate(() => localStorage.getItem('auth'));
    await page.close();
    return { cookie, auth };
  }

  async function download(name: string): Promise<State> {
    const reply = await get(`/profile/${name}/download`);
    assert.equal(reply.status, 200, reply.text);
    return reply.json<State>();
  }

  test('saveProfile stores the cookies and localStorage of the calling browser', TEST, async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: chromium() });
    const page = await visit(browser, '/login');
    const session = await page.createCDPSession();

    const saved = await command(session, 'Tabdock.saveProfile', { name: 'acme' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.match(String(saved.profileId), /^[0-9a-f-]{36}$/);
    assert.deepEqual(
      { name: saved.name, cookieCount: saved.cookieCount, originCount: saved.originCount },
      { name: 'acme', cookieCount: 1, originCount: 1 },
    );

    const again = await command(session, 'Browserless.saveProfile', { name: 'acme' });
    assert.equal(again.ok, false);
    assert.match(String(again.error), /already exists/);
    const notExactlyTrue = await command(session, 'Tabdock.saveProfile', { name: 'acme', overwrite: 'true' });
    assert.equal(notExactlyTrue.ok, false, 'only the boolean true overwrites');

    const browserLevel = await browser.target().createCDPSession();
    const overwritten = await command(browserLevel, 'Tabdock.saveProfile', { name: 'acme', overwrite: true });
    assert.equal(overwritten.ok, true, JSON.stringify(overwritten));
    assert.equal(overwritten.profileId, saved.profileId, 'overwriting keeps the profile id');
    assert.equal(overwritten.originCount, 1);

    for (const name of ['../escape', '', 'a/b', 'a\\b', '.hidden', 42, null, 'x'.repeat(65)]) {
      const refused = await command(session, 'Tabdock.saveProfile', { name });
      assert.equal(refused.ok, false, String(name));
      assert.match(String(refused.error), /profile name/);
    }
    const unknownParam = await command(session, 'Tabdock.saveProfile', { name: 'other', everything: true });
    assert.equal(unknownParam.ok, false);
    assert.match(String(unknownParam.error), /everything/);

    const files = await readdir(join(server.dataDir, 'profiles'));
    assert.equal(files.length, 1);
    assert.match(files[0] ?? '', PROFILE_FILE, 'the file is named by a generated id, not by the profile name');
    const stored = await readFile(join(server.dataDir, 'profiles', files[0] ?? ''), 'utf8');
    assert.match(stored, /first-login/);

    await browser.disconnect();
    await noBrowsers();
  });

  test('listing and describing a profile never reveals its cookies', TEST, async () => {
    const listing = await get('/profiles');
    assert.equal(listing.status, 200);
    const profiles = listing.json<ProfileInfo[]>();
    assert.equal(profiles.length, 1);
    const acme = profiles[0];
    assert.ok(acme);
    assert.deepEqual(
      { name: acme.name, cookieCount: acme.cookieCount, originCount: acme.originCount, lastUsedAt: acme.lastUsedAt },
      { name: 'acme', cookieCount: 1, originCount: 1, lastUsedAt: null },
    );
    assert.deepEqual(acme.captureSettings, {});
    assert.equal(acme.domainAuth.length, 1);
    assert.deepEqual(
      { domain: acme.domainAuth[0]?.domain, status: acme.domainAuth[0]?.status },
      { domain: '127.0.0.1', status: 'valid' },
    );
    assert.ok(Date.parse(acme.domainAuth[0]?.expiresAt ?? '') > Date.now());
    assert.ok(Date.parse(acme.createdAt) <= Date.parse(acme.updatedAt));

    const one = await get('/profile/acme');
    assert.equal(one.status, 200);
    assert.deepEqual(one.json<ProfileInfo>(), acme);
    for (const text of [listing.text, one.text]) {
      assert.doesNotMatch(text, /first-login/);
      assert.doesNotMatch(text, new RegExp(FIRST.stored));
    }

    assert.equal((await get('/profiles?limit=1&offset=1')).json<ProfileInfo[]>().length, 0);
    for (const query of ['limit=0', 'limit=1001', 'limit=ten', 'offset=-1', 'offset=1.5', 'bogus=1']) {
      assert.equal((await get(`/profiles?${query}`)).status, 400, query);
    }
    assert.equal((await get('/profile/acme?bogus=1')).status, 400);

    for (const path of ['/profiles', '/profile/acme', '/profile/acme/download']) {
      assert.equal((await call(`${server.http}${path}`)).status, 401, path);
      assert.equal((await call(`${server.http}${path}?token=wrong`)).status, 401, path);
    }
    assert.equal((await call(`${server.http}/profile/acme`, { method: 'DELETE' })).status, 401);
    assert.equal((await call(`${server.http}/profile/upload`, { method: 'POST', body: '{}' })).status, 401);

    for (const path of ['/profile/nobody', '/profile/nobody/download']) {
      const missing = await get(path);
      assert.equal(missing.status, 404, path);
      assert.match(missing.text, /nobody/);
    }
    assert.equal((await send('DELETE', '/profile/nobody')).status, 404);
  });

  test('a connection with ?profile=<name> arrives already logged in', TEST, async () => {
    const requestsBefore = site.requests.length;
    const browser = await puppeteer.connect({ browserWSEndpoint: chromium('&profile=acme') });
    assert.deepEqual(
      site.requests.slice(requestsBefore).map((request) => request.path),
      [],
      'loading a profile contacts no site',
    );
    assert.deepEqual(
      (await browser.pages()).map((page) => page.url()),
      ['about:blank'],
      'the client finds a clean browser',
    );
    assert.equal(browsers()[0]?.options.profile, 'acme');

    const state = await loginState(browser);
    assert.match(state.cookie, new RegExp(FIRST.cookie));
    assert.equal(state.auth, FIRST.stored);
    await browser.disconnect();
    await noBrowsers();

    const used = (await get('/profile/acme')).json<ProfileInfo>();
    assert.ok(Date.parse(used.lastUsedAt ?? '') >= Date.parse(used.createdAt), 'the use is recorded');

    const unknown = await handshake(chromium('&profile=nobody'));
    assert.equal(unknown.status, 404);
    assert.match(unknown.body, /No saved profile is named "nobody"/);
    assert.equal((await handshake(chromium(`&profile=${encodeURIComponent('../acme')}`))).status, 400);
    await noBrowsers();
  });

  test('refreshProfile replaces the stored state of an existing profile', TEST, async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: chromium('&profile=acme') });
    const page = await visit(browser, '/relogin');
    const session = await page.createCDPSession();

    const missing = await command(session, 'Tabdock.refreshProfile', { name: 'nobody' });
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /No saved profile is named "nobody"/);
    assert.equal((await command(session, 'Tabdock.refreshProfile', { name: '../acme' })).ok, false);
    assert.equal((await command(session, 'Tabdock.refreshProfile', { name: 'acme', overwrite: true })).ok, false);

    const before = (await get('/profile/acme')).json<ProfileInfo>();
    const refreshed = await command(session, 'Browserless.refreshProfile', { name: 'acme' });
    assert.deepEqual(refreshed, {
      ok: true,
      profileId: before.id,
      name: 'acme',
      cookieCount: 1,
      originCount: 1,
      skippedOriginsCount: 0,
      skippedIdbDatabasesCount: 0,
      skippedIdbStoresCount: 0,
    });
    await browser.disconnect();
    await noBrowsers();

    const state = await download('acme');
    assert.deepEqual(
      state.cookies.map((cookie) => `${cookie.name}=${cookie.value}`),
      [RENEWED.cookie],
    );
    assert.deepEqual(state.origins, [{ origin: site.origin, localStorage: { auth: RENEWED.stored } }]);
    const after = (await get('/profile/acme')).json<ProfileInfo>();
    assert.equal(after.createdAt, before.createdAt);
    assert.ok(Date.parse(after.updatedAt) >= Date.parse(before.updatedAt));
  });

  test('download and upload are a round trip', TEST, async () => {
    const state = await download('acme');
    const cookie = state.cookies[0];
    assert.ok(cookie);
    assert.deepEqual(
      { name: cookie.name, domain: cookie.domain, path: cookie.path, session: cookie.session, secure: cookie.secure },
      { name: 'sid', domain: '127.0.0.1', path: '/', session: false, secure: false },
    );
    assert.equal(cookie.size, cookie.name.length + cookie.value.length);
    assert.ok(cookie.expires > Date.now() / 1000);

    const captureSettings = { browser: 'chrome', profile: 'Default', onlyDomains: ['127.0.0.1'], cliVersion: '1.2.3' };
    const uploaded = await send('POST', '/profile/upload', { name: 'copy', state, captureSettings });
    assert.equal(uploaded.status, 200, uploaded.text);
    const info = uploaded.json<ProfileInfo & { diagnostics: Record<string, number> }>();
    assert.deepEqual(
      { name: info.name, cookieCount: info.cookieCount, originCount: info.originCount },
      { name: 'copy', cookieCount: 1, originCount: 1 },
    );
    assert.deepEqual(info.captureSettings, captureSettings);
    assert.equal(Object.keys(info.diagnostics).length, 11);
    assert.ok(Object.values(info.diagnostics).every((count) => count === 0));
    assert.doesNotMatch(uploaded.text, /renewed-login/);
    assert.deepEqual(await download('copy'), state, 'what comes back is what went in');

    const browser = await puppeteer.connect({ browserWSEndpoint: chromium('&profile=copy') });
    const seen = await loginState(browser);
    assert.match(seen.cookie, new RegExp(RENEWED.cookie));
    assert.equal(seen.auth, RENEWED.stored);
    await browser.disconnect();
    await noBrowsers();

    const taken = await send('POST', '/profile/upload', { name: 'copy', state });
    assert.equal(taken.status, 409);
    assert.match(taken.text, /profile\/refresh/);

    const messy = await send('POST', '/profile/upload', {
      name: 'messy',
      state: {
        cookies: [
          cookie,
          { name: 7, value: 'x', domain: 'bad.example' },
          'not a cookie',
          { name: 'gone', value: '1', domain: 'old.example', path: '/', expires: 1000 },
          { name: 'tab', value: '1', domain: '.shop.example' },
        ],
        origins: [
          {
            origin: site.origin,
            localStorage: { kept: 'yes', dropped: 5 },
            indexedDBs: [{ name: 'a' }, { name: 'b' }],
          },
          { origin: 'ftp://files.example', localStorage: { a: '1' } },
          { origin: 'https://ok.example/', localStorage: { k: 'v' } },
          { origin: 'https://empty.example', localStorage: {} },
          'not an origin',
        ],
      },
    });
    assert.equal(messy.status, 200, messy.text);
    const messyInfo = messy.json<ProfileInfo & { diagnostics: Record<string, number> }>();
    assert.deepEqual(
      { cookieCount: messyInfo.cookieCount, originCount: messyInfo.originCount },
      { cookieCount: 3, originCount: 2 },
    );
    assert.deepEqual(Object.fromEntries(Object.entries(messyInfo.diagnostics).filter(([, count]) => count > 0)), {
      skippedMalformedCookies: 2,
      skippedMalformedOrigins: 2,
      truncatedIdbDatabases: 2,
      skippedMalformedLocalStorageEntries: 1,
    });
    assert.deepEqual(Object.fromEntries(messyInfo.domainAuth.map((entry) => [entry.domain, entry.status])), {
      '127.0.0.1': 'valid',
      'old.example': 'expired',
      'shop.example': 'unknown',
    });
    assert.deepEqual(
      (await download('messy')).origins.map((entry) => entry.origin),
      [site.origin, 'https://ok.example'],
    );

    const crowded = await send('POST', '/profile/upload', {
      name: 'crowded',
      state: {
        origins: Array.from({ length: 53 }, (_, index) => ({
          origin: `https://site-${index}.example`,
          localStorage: { n: String(index) },
        })),
      },
    });
    assert.equal(crowded.status, 200, crowded.text);
    const crowdedInfo = crowded.json<ProfileInfo & { diagnostics: Record<string, number> }>();
    assert.equal(crowdedInfo.originCount, 50);
    assert.equal(crowdedInfo.diagnostics.truncatedOrigins, 3);

    const refused: Array<[unknown, RegExp]> = [
      [{ name: 'bad', state: [] }, /state/],
      [{ name: 'bad', state: { cookies: 'none' } }, /state\.cookies must be an array/],
      [{ name: 'bad' }, /missing "state"/],
      [{ state }, /missing "name"/],
      [{ name: 'bad', state, extra: 1 }, /unknown property "extra"/],
      [{ name: 'bad', state, captureSettings: { surprise: 1 } }, /unknown property "surprise"/],
      [{ name: '../bad', state }, /profile name/],
      [
        {
          name: 'bad',
          state: { origins: [{ origin: 'https://big.example', localStorage: { blob: 'x'.repeat(2_200_000) } }] },
        },
        /limit is 2097152/,
      ],
      ['{"name":', /not valid JSON/],
    ];
    for (const [body, reason] of refused) {
      const reply = await send('POST', '/profile/upload', body);
      assert.equal(reply.status, 400, reply.text);
      assert.match(reply.text, reason);
    }
    assert.equal((await get('/profile/bad')).status, 404, 'a refused upload stores nothing');

    const replaced = await send('POST', '/profile/refresh', { name: 'crowded', state: { cookies: [cookie] } });
    assert.equal(replaced.status, 200, replaced.text);
    assert.deepEqual(
      { cookieCount: replaced.json<ProfileInfo>().cookieCount, originCount: replaced.json<ProfileInfo>().originCount },
      { cookieCount: 1, originCount: 0 },
    );
    assert.equal((await send('POST', '/profile/refresh', { name: 'nobody', state })).status, 404);
    assert.equal((await send('POST', '/profile/refresh', { name: 'crowded', state: 'x' })).status, 400);
  });

  test('profiles can be renamed, trimmed by host and deleted', TEST, async () => {
    const renamed = await send('PUT', '/profile/copy', { name: 'archive.2026' });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json<ProfileInfo>().name, 'archive.2026');
    assert.equal((await get('/profile/copy')).status, 404);
    assert.equal((await download('archive.2026')).cookies.length, 1);

    assert.equal((await send('PUT', '/profile/archive.2026', { name: 'acme' })).status, 409);
    assert.equal((await send('PUT', '/profile/archive.2026', { name: '../acme' })).status, 400);
    assert.equal((await send('PUT', '/profile/archive.2026', { name: 'x', also: 1 })).status, 400);
    assert.equal((await send('PUT', '/profile/nobody', { name: 'somebody' })).status, 404);

    const trimmed = await send('DELETE', '/profile', { name: 'messy', domains: ['shop.example', 'ok.example'] });
    assert.equal(trimmed.status, 200, trimmed.text);
    assert.deepEqual(
      { cookieCount: trimmed.json<ProfileInfo>().cookieCount, originCount: trimmed.json<ProfileInfo>().originCount },
      { cookieCount: 2, originCount: 1 },
    );
    const left = await download('messy');
    assert.deepEqual(left.cookies.map((cookie) => cookie.domain).sort(), ['127.0.0.1', 'old.example']);
    assert.deepEqual(
      left.origins.map((entry) => entry.origin),
      [site.origin],
    );
    assert.equal((await send('DELETE', '/profile', { name: 'messy', domains: [] })).status, 400);
    assert.equal((await send('DELETE', '/profile', { name: 'messy' })).status, 400);
    assert.equal((await send('DELETE', '/profile', { name: 'nobody', domains: ['a.example'] })).status, 404);

    for (const name of ['archive.2026', 'messy', 'crowded']) {
      const deleted = await send('DELETE', `/profile/${name}`);
      assert.equal(deleted.status, 200, deleted.text);
      assert.deepEqual({ success: deleted.json().success, name: deleted.json().name }, { success: true, name });
      assert.equal((await get(`/profile/${name}`)).status, 404);
    }
    assert.equal((await send('DELETE', '/profile/messy')).status, 404);
    assert.deepEqual(
      (await get('/profiles')).json<ProfileInfo[]>().map((profile) => profile.name),
      ['acme'],
    );
    assert.equal((await readdir(join(server.dataDir, 'profiles'))).length, 1, 'deleted profiles leave no file');
  });

  test('names that could point outside the profile directory answer 400', TEST, async () => {
    const listing = async (): Promise<string[][]> => [
      (await readdir(server.dataDir)).sort(),
      (await readdir(join(server.dataDir, 'profiles'))).sort(),
      (await readdir(join(server.dataDir, 'sessions'))).sort(),
    ];
    const before = await listing();
    const hostile = [
      '..%2F..%2Fsessions',
      '..%5C..%5Cwindows',
      '%2Fetc%2Fpasswd',
      'C%3A%5Cboot.ini',
      '.hidden',
      'a%00b',
      'with%20space',
      'x'.repeat(65),
    ];
    for (const name of hostile) {
      for (const [method, path] of [
        ['GET', `/profile/${name}`],
        ['GET', `/profile/${name}/download`],
        ['DELETE', `/profile/${name}`],
      ] as const) {
        const reply = await send(method, path);
        assert.equal(reply.status, 400, `${method} ${path} -> ${reply.status} ${reply.text}`);
        assert.match(reply.text, /profile name/);
      }
      assert.equal((await send('PUT', `/profile/${name}`, { name: 'fine' })).status, 400, name);
    }
    const state = { cookies: [], origins: [] };
    for (const name of ['../../sessions/x', '..\\x', '/abs', 'nul/..', '']) {
      assert.equal((await send('POST', '/profile/upload', { name, state })).status, 400, name);
      assert.equal((await send('POST', '/profile/refresh', { name, state })).status, 400, name);
      assert.equal((await send('PUT', '/profile/acme', { name })).status, 400, name);
      assert.equal((await send('DELETE', '/profile', { name, domains: ['a.example'] })).status, 400, name);
      assert.equal((await send('POST', '/profile', { name })).status, 400, name);
    }
    assert.deepEqual(await listing(), before, 'no file or directory appeared or disappeared');
    assert.ok(
      before[1]?.every((file) => PROFILE_FILE.test(file)),
      'profile files are named by generated ids only',
    );
  });

  test('POST /profile opens a login session whose browser can save the profile', TEST, async () => {
    const opened = await send('POST', '/profile', { name: 'fresh' });
    assert.equal(opened.status, 200, opened.text);
    const login = opened.json<{ id: string; name: string; connect: string; stop: string }>();
    assert.equal(login.name, 'fresh');
    const secret = new URL(login.connect).searchParams.get('token') ?? '';
    assert.equal(login.connect, `${server.ws}/session/connect/${login.id}?token=${secret}`);
    assert.equal(login.stop, `${server.http}/session/${login.id}?token=${secret}`);
    assert.notEqual(secret, TOKEN);
    assert.equal((await get('/profile/fresh')).status, 404, 'nothing is stored until the browser saves it');

    const browser = await puppeteer.connect({ browserWSEndpoint: login.connect });
    const page = await visit(browser, '/login');
    const saved = await command(await page.createCDPSession(), 'Tabdock.saveProfile', { name: 'fresh' });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    await browser.disconnect();
    assert.equal((await call(login.stop, { method: 'DELETE' })).status, 200);
    assert.equal(existsSync(join(server.dataDir, 'sessions', login.id)), false);
    assert.equal(browsers().length, 0);
    assert.equal((await get('/profile/fresh')).json<ProfileInfo>().cookieCount, 1);

    const refused: Array<[string, unknown, number, RegExp]> = [
      ['/profile', { name: 'fresh' }, 409, /already exists/],
      ['/profile', {}, 400, /missing "name"/],
      ['/profile', { name: 'next', surprise: 1 }, 400, /unknown property "surprise"/],
      ['/profile', { name: 'next', proxy: { type: 'residential' } }, 400, /no built-in proxy network/],
      ['/profile', { name: 'next', integrationId: 'abc' }, 400, /secret-store/],
      ['/profile', { name: 'next', args: ['--remote-debugging-port=1'] }, 400, /managed by the server/],
      ['/profile?emulationOs=macos', { name: 'next' }, 400, /Fingerprint emulation/],
      ['/profile?timeout=1000', { name: 'next' }, 400, /timeout/],
    ];
    for (const [path, body, status, reason] of refused) {
      const reply = await send('POST', path, body);
      assert.equal(reply.status, status, `${path} ${JSON.stringify(body)} -> ${reply.text}`);
      assert.match(reply.text, reason);
    }
    assert.equal((await call(`${server.http}/profile`, { method: 'POST', body: '{"name":"next"}' })).status, 401);
    assert.deepEqual(await readdir(join(server.dataDir, 'sessions')), [], 'refused requests open no session');
    assert.equal((await send('DELETE', '/profile/fresh')).status, 200);
  });

  test('a session created with a profile loads it once, then keeps its own newer state', TEST, async () => {
    const created = await send('POST', '/session', { ttl: 240_000, profile: 'acme' });
    assert.equal(created.status, 200, created.text);
    const session = created.json<{ id: string; connect: string; stop: string }>();

    const first = await puppeteer.connect({ browserWSEndpoint: session.connect });
    const loaded = await loginState(first);
    assert.match(loaded.cookie, new RegExp(RENEWED.cookie));
    assert.equal(loaded.auth, RENEWED.stored);
    await visit(first, '/login');
    await first.disconnect();
    await noBrowsers();

    const second = await puppeteer.connect({ browserWSEndpoint: session.connect });
    assert.equal(browsers()[0]?.options.profile, null, 'the profile is not loaded over the session a second time');
    const kept = await loginState(second);
    assert.match(kept.cookie, new RegExp(FIRST.cookie));
    assert.equal(kept.auth, FIRST.stored);
    await second.disconnect();
    await noBrowsers();
    assert.equal((await call(session.stop, { method: 'DELETE' })).status, 200);
  });
});

describe('profile limits', () => {
  test('the number of profiles is capped', TEST, async () => {
    const server = await startTestServer({ TOKEN });
    try {
      const upload = (index: number): Promise<Reply> =>
        call(`${server.http}/profile/upload?token=${TOKEN}`, {
          method: 'POST',
          body: JSON.stringify({ name: `profile-${index}`, state: { cookies: [], origins: [] } }),
        });
      const replies: Reply[] = [];
      for (let batch = 0; batch < 10; batch += 1) {
        replies.push(...(await Promise.all(Array.from({ length: 10 }, (_, index) => upload(batch * 10 + index)))));
      }
      assert.deepEqual([...new Set(replies.map((reply) => reply.status))], [200]);

      const overflow = await upload(100);
      assert.equal(overflow.status, 429);
      assert.match(overflow.text, /100 profiles/);

      const listed = await call(`${server.http}/profiles?token=${TOKEN}&limit=1000`);
      assert.equal(listed.json<unknown[]>().length, 100);
      assert.equal((await call(`${server.http}/profiles?token=${TOKEN}`)).json<unknown[]>().length, 100);
      assert.equal(
        (await call(`${server.http}/profiles?token=${TOKEN}&limit=7&offset=95`)).json<unknown[]>().length,
        5,
      );

      assert.equal((await call(`${server.http}/profile/profile-0?token=${TOKEN}`, { method: 'DELETE' })).status, 200);
      assert.equal((await upload(100)).status, 200, 'deleting one makes room again');
    } finally {
      await server.close();
    }
  });
});

// Last on purpose: it looks at what every suite above received.
test('the API token never appears in a response body', () => {
  assert.ok(seenBodies.length > 100, 'the suites recorded their responses');
  for (const body of seenBodies) assert.doesNotMatch(body, new RegExp(TOKEN));
});
