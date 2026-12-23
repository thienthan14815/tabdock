import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parseLaunchQuery, resolveUserDataDir } from '../../src/browsers/launch-options.ts';
import { BadRequest, Forbidden } from '../../src/errors.ts';
import { startProxyForwarder, type ProxyForwarder } from '../../src/net/upstream-proxy.ts';
import { isBlockedAddress, UrlGuard } from '../../src/net/url-guard.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestProxy, type TestProxy } from '../helpers/proxy.ts';

describe('URL guard', () => {
  const guard = new UrlGuard({
    blocklistDisabled: false,
    allowFileProtocol: false,
    resolve: async (hostname) => {
      if (hostname === 'public.example') return ['93.184.216.34'];
      if (hostname === 'rebind.example') return ['93.184.216.34', '10.0.0.5'];
      if (hostname === 'v6.example') return ['fd00::1'];
      throw new Error('ENOTFOUND');
    },
  });

  test('classifies private, loopback, link-local and embedded addresses', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a00:1',
      '224.0.0.1',
    ]) {
      assert.equal(isBlockedAddress(address), true, address);
    }
    for (const address of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      assert.equal(isBlockedAddress(address), false, address);
    }
  });

  test('blocks literal addresses in every notation the URL parser accepts', async () => {
    for (const url of [
      'http://127.0.0.1/',
      'http://localhost:8080/',
      'http://2130706433/',
      'http://0x7f.0.0.1/',
      'http://017700000001/',
      'http://[::1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://app.localhost/',
      'http://printer.local/',
      'http://db.internal/',
      'ws://192.168.0.10/',
    ]) {
      assert.equal((await guard.check(url)).allowed, false, url);
    }
  });

  test('checks what a host name resolves to', async () => {
    assert.equal((await guard.check('https://public.example/path')).allowed, true);
    assert.equal((await guard.check('https://rebind.example/')).allowed, false);
    assert.equal((await guard.check('https://v6.example/')).allowed, false);
    assert.equal((await guard.check('https://unknown.example/')).allowed, true);
  });

  test('restricts schemes', async () => {
    assert.equal((await guard.check('file:///etc/passwd')).allowed, false);
    assert.equal((await guard.check('chrome://settings')).allowed, false);
    assert.equal((await guard.check('javascript:alert(1)')).allowed, false);
    assert.equal((await guard.check('data:text/html,hi')).allowed, true);
    assert.equal((await guard.check('about:blank')).allowed, true);
    assert.equal((await guard.check('not a url')).allowed, false);
  });

  test('assertNavigable maps problems to 400 and 403', async () => {
    await assert.rejects(guard.assertNavigable(''), BadRequest);
    await assert.rejects(guard.assertNavigable(42), BadRequest);
    await assert.rejects(guard.assertNavigable('ftp://example.com/'), BadRequest);
    await assert.rejects(guard.assertNavigable('about:srcdoc'), BadRequest);
    assert.equal((await guard.assertNavigable('about:blank')).href, 'about:blank');
    await assert.rejects(guard.assertNavigable('http://10.0.0.1/'), Forbidden);
    await assert.rejects(guard.assertNavigable('file:///etc/passwd'), Forbidden);
    assert.equal((await guard.assertNavigable('https://public.example/a')).hostname, 'public.example');
  });

  test('operators can open the guard', async () => {
    const open = new UrlGuard({ blocklistDisabled: true, allowFileProtocol: true });
    assert.equal((await open.check('http://127.0.0.1/')).allowed, true);
    assert.equal((await open.check('file:///tmp/x.html')).allowed, true);
    assert.equal(open.inspectsRequests, false);
    assert.equal((await open.check('chrome://settings')).allowed, false);
  });
});

describe('launch query parsing', () => {
  const context = { kind: 'chromium', protocol: 'cdp', dataDir: resolve('data-root') } as const;
  const parse = (query: string) => parseLaunchQuery(new URLSearchParams(query), context);

  test('defaults', () => {
    const options = parse('token=x');
    assert.equal(options.headless, true);
    assert.equal(options.stealth, false);
    assert.equal(options.blockAds, false);
    assert.deepEqual(options.args, []);
    assert.equal(options.userDataDir, null);
    assert.equal(options.proxy, null);
  });

  test('accepts launch as JSON or base64, and query parameters win', () => {
    const json = JSON.stringify({ headless: false, stealth: true, args: ['--window-size=800,600'], slowMo: 5 });
    const fromJson = parse(`launch=${encodeURIComponent(json)}&headless=true`);
    assert.equal(fromJson.headless, true);
    assert.equal(fromJson.stealth, true);
    assert.deepEqual(fromJson.args, ['--window-size=800,600']);
    assert.equal(fromJson.slowMo, 5);
    const fromBase64 = parse(`launch=${Buffer.from(json).toString('base64')}&stealth=false&--lang=de`);
    assert.equal(fromBase64.headless, false);
    assert.equal(fromBase64.stealth, false);
    assert.deepEqual(fromBase64.args, ['--window-size=800,600', '--lang=de']);
  });

  test('refuses what it does not understand', () => {
    for (const query of [
      'nope=1',
      'launch=%7Bnot-json',
      `launch=${encodeURIComponent('{"unknownKey":1}')}`,
      `launch=${encodeURIComponent('{"args":"--x"}')}`,
      `launch=${encodeURIComponent('{"args":["positional"]}')}`,
      `launch=${encodeURIComponent('{"env":{"A":"1"}}')}`,
      `launch=${encodeURIComponent('{"args":["--remote-debugging-port=1"]}')}`,
      `launch=${encodeURIComponent('{"args":["--renderer-cmd-prefix=calc"]}')}`,
      '--gpu-launcher=calc',
      'headless=sometimes',
      'blockAds=perhaps',
      'timezone=Mars/Olympus',
      'trackingId=all',
      'trackingId=has%20space',
      'profile=..%2Fescape',
      'solveCaptchas=true',
      'externalProxyServer=ftp://proxy:21',
      'externalProxyServer=socks5://u:p@proxy:1080',
    ]) {
      assert.throws(() => parse(query), BadRequest, query);
    }
  });

  test('keeps user data directories inside the data directory', () => {
    const root = resolve('data-root');
    assert.equal(resolveUserDataDir(root, 'team-a'), resolve(root, 'user-data', 'team-a'));
    assert.equal(
      resolveUserDataDir(root, resolve(root, 'user-data', 'custom', 'x')),
      resolve(root, 'user-data', 'custom', 'x'),
    );
    assert.equal(resolveUserDataDir(root, 'a/../b'), resolve(root, 'user-data', 'b'));
    for (const bad of [
      '../outside',
      '../../etc',
      '..',
      '.',
      'a/../../tmp',
      resolve(root, 'sessions', 'x'),
      resolve(root, '..', 'sibling'),
      resolve('/'),
      '',
    ]) {
      assert.throws(() => resolveUserDataDir(root, bad), BadRequest, bad);
    }
    assert.equal(parse('--user-data-dir=team-b').userDataDir, resolve(root, 'user-data', 'team-b'));
    assert.deepEqual(parse('--user-data-dir=team-b').args, []);
  });

  test('parses an external proxy with credentials', () => {
    const options = parse(`externalProxyServer=${encodeURIComponent('http://us%40er:p%3Ass@proxy.example:8080')}`);
    assert.deepEqual(options.proxy, {
      server: 'http://proxy.example:8080',
      username: 'us@er',
      password: 'p:ss',
      bypass: null,
      verifyCertificate: true,
    });
  });

  test('Playwright routes have their own option set', () => {
    const playwright = (query: string) =>
      parseLaunchQuery(new URLSearchParams(query), { ...context, protocol: 'playwright' });
    const options = playwright(
      `launch=${encodeURIComponent(JSON.stringify({ headless: true, proxy: { server: 'http://p:1', username: 'a', password: 'b' } }))}`,
    );
    assert.equal(options.proxy?.username, 'a');
    assert.throws(() => playwright('stealth=true'), BadRequest);
    assert.throws(() => playwright('timezone=Asia/Tokyo'), BadRequest);
    assert.throws(() => playwright(`launch=${encodeURIComponent('{"downloadsPath":"/tmp"}')}`), BadRequest);
  });
});

describe('credential-adding proxy forwarder', () => {
  let site: FixtureSite;
  let upstream: TestProxy;
  let forwarder: ProxyForwarder;

  before(async () => {
    site = await startFixtureSite();
    upstream = await startTestProxy('user:secret');
    forwarder = await startProxyForwarder({
      protocol: 'http',
      host: '127.0.0.1',
      port: upstream.port,
      username: 'user',
      password: 'secret',
      verifyCertificate: true,
    });
  });

  after(async () => {
    await forwarder.close();
    await upstream.close();
    await site.close();
  });

  test('plain HTTP requests reach the origin through the authenticated upstream', async () => {
    const proxy = new URL(forwarder.url);
    const body = await new Promise<{ status: number; via: string | undefined; text: string }>(
      (resolvePromise, reject) => {
        const req = request(
          {
            host: proxy.hostname,
            port: proxy.port,
            path: site.url('/plain'),
            headers: { Host: `127.0.0.1:${site.port}` },
          },
          (res) => {
            let text = '';
            res.on('data', (chunk: Buffer) => (text += chunk.toString()));
            res.on('end', () =>
              resolvePromise({
                status: res.statusCode ?? 0,
                via: res.headers['x-via-test-proxy'] as string | undefined,
                text,
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      },
    );
    assert.equal(body.status, 200);
    assert.equal(body.via, '1');
    assert.equal(body.text, 'plain text body');
    assert.equal(upstream.refused, 0);
  });

  test('CONNECT tunnels are established with credentials added', async () => {
    const proxy = new URL(forwarder.url);
    const reply = await new Promise<string>((resolvePromise, reject) => {
      const socket = connect(Number(proxy.port), proxy.hostname, () => {
        socket.write(`CONNECT 127.0.0.1:${site.port} HTTP/1.1\r\nHost: 127.0.0.1:${site.port}\r\n\r\n`);
      });
      let received = '';
      let tunnelled = false;
      socket.on('data', (chunk: Buffer) => {
        received += chunk.toString();
        if (!tunnelled && received.includes('\r\n\r\n')) {
          tunnelled = true;
          assert.match(received, /^HTTP\/1\.1 200/);
          received = '';
          socket.write(`GET /plain HTTP/1.1\r\nHost: 127.0.0.1:${site.port}\r\nConnection: close\r\n\r\n`);
        }
      });
      socket.on('end', () => resolvePromise(received));
      socket.on('error', reject);
    });
    assert.match(reply, /plain text body/);
    assert.ok(upstream.seen.some((line) => line.startsWith('CONNECT 127.0.0.1')));
    assert.equal(upstream.refused, 0);
  });
});
