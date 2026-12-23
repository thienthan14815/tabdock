import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import WebSocket from 'ws';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectStatus, expectTextError, jsonOf, post, restPaths, type Reply } from './helpers.ts';

/** HTTP status a WebSocket handshake is refused with, or 101 when it is accepted. */
function handshakeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.on('open', () => {
      socket.close();
      resolve(101);
    });
    socket.on('error', reject);
  });
}

/** Nothing about the server's files, stack or callback address belongs in an answer about caller code. */
function assertNoInternals(reply: Reply, server: TestServer): void {
  assert.doesNotMatch(reply.text, /node_modules|file:\/\/|[A-Z]:\\|\/function\/connect\/|\n\s+at /);
  assert.ok(!reply.text.includes(String(server.port)), reply.text);
}

describe('POST /function', { timeout: 240_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  const run = (code: string, context?: Record<string, unknown>, path = '/function'): Promise<Reply> =>
    post(server, path, context === undefined ? { code } : { code, context });

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('runs at all four paths and returns an object as JSON', async () => {
    const code = `export default async ({ page, context }) => {
      await page.goto(context.url);
      return { title: await page.title(), doubled: context.n * 2, agent: await page.evaluate(() => navigator.userAgent) };
    }`;
    for (const path of restPaths('function')) {
      const reply = await run(code, { url: site.url('/'), n: 21 }, path);
      expectStatus(reply, 200);
      const result = jsonOf<{ title: string; doubled: number; agent: string }>(reply);
      assert.equal(result.title, 'Fixture Home');
      assert.equal(result.doubled, 42);
      assert.equal(/Edg\//.test(result.agent), path.startsWith('/edge'));
    }
  });

  test('maps strings, numbers and nothing to text answers', async () => {
    const text = await run('export default async () => "plain words";');
    expectStatus(text, 200);
    assert.equal(text.type, 'text/plain');
    assert.equal(text.text, 'plain words');

    const markup = await run(
      'export default async ({ page }) => { await page.setContent("<p>made here</p>"); return page.content(); }',
    );
    expectStatus(markup, 200);
    assert.equal(markup.type, 'text/html');
    assert.match(markup.text, /<p>made here<\/p>/);

    const number = await run('export default () => 42;');
    expectStatus(number, 200);
    assert.equal(number.type, 'text/plain');
    assert.equal(number.text, '42');

    const nothing = await run('export default async () => {};');
    expectStatus(nothing, 200);
    assert.equal(nothing.text, '');

    const list = await run('export default async () => [1, "two", null];');
    expectStatus(list, 200);
    assert.deepEqual(jsonOf<unknown[]>(list), [1, 'two', null]);
  });

  test('returns binary values as bytes with a sniffed content type', async () => {
    const image = await run(
      'export default async ({ page }) => { await page.setContent("<h1>shot</h1>"); return page.screenshot(); }',
    );
    expectStatus(image, 200);
    assert.equal(image.type, 'image/png');
    assert.deepEqual(image.bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const opaque = await run('export default async () => new Uint8Array([1, 2, 3, 250, 251, 252]);');
    expectStatus(opaque, 200);
    assert.equal(opaque.type, 'application/octet-stream');
    assert.deepEqual(opaque.bytes, Buffer.from([1, 2, 3, 250, 251, 252]));
  });

  test('accepts the module as a raw JavaScript body', async () => {
    const reply = await post(
      server,
      '/function',
      'export default async ({ context }) => ({ raw: true, context });',
      'application/javascript',
    );
    expectStatus(reply, 200);
    assert.deepEqual(jsonOf<unknown>(reply), { raw: true, context: {} });
  });

  test('runs the code in the browser, never in the server process', async () => {
    const reply = await run(`export default async () => {
      globalThis.__tabdockCanary = 'set by caller code';
      return {
        process: typeof process,
        require: typeof require,
        buffer: typeof Buffer,
        document: typeof document,
        href: location.href,
      };
    }`);
    expectStatus(reply, 200);
    assert.deepEqual(jsonOf<unknown>(reply), {
      process: 'undefined',
      require: 'undefined',
      buffer: 'undefined',
      document: 'object',
      href: 'about:blank',
    });
    // The server under test lives in this very process, so a canary set by evaluated code would show here.
    assert.equal((globalThis as Record<string, unknown>).__tabdockCanary, undefined);
  });

  test('a module that does not load is a 400 that names the problem', async () => {
    const syntax = await run('export default async ({ page }) => { return 1 +; }');
    expectTextError(syntax, 400, /SyntaxError/);
    assertNoInternals(syntax, server);

    const noExport = await run('const unused = 1;');
    expectTextError(noExport, 400, /default export/);
    assertNoInternals(noExport, server);

    const throwsOnLoad = await run('throw new Error("top-level failure"); export default () => 1;');
    expectTextError(throwsOnLoad, 400, /top-level failure/);
  });

  test('code that throws is a 500 carrying only its own error', async () => {
    const thrown = await run('export default async () => { throw new RangeError("boom from caller"); }');
    expectTextError(thrown, 500, /RangeError: boom from caller/);
    assertNoInternals(thrown, server);

    const unreachable = await run('export default async ({ page }) => { await page.goto("http://127.0.0.1:1/"); }');
    expectTextError(unreachable, 500, /net::ERR_/);
    assertNoInternals(unreachable, server);

    const unsendable = await run('export default async () => () => 1;');
    expectTextError(unsendable, 500, /could not be sent/);
  });

  test('refuses bodies that are not code', async () => {
    expectTextError(await post(server, '/function', { code: '' }), 400);
    expectTextError(await post(server, '/function', { context: {} }), 400, /code/);
    expectTextError(await post(server, '/function', { code: 'export default () => 1', context: 5 }), 400, /context/);
    expectTextError(await post(server, '/function', 'export default () => 1', 'text/plain'), 400, /Content-Type/);
    expectTextError(await post(server, '/function', '   ', 'application/javascript'), 400, /empty/);
  });

  test('the callback route takes a pass once, and only while its request runs', async () => {
    const reply = await run(`export default async ({ page }) => {
      const endpoint = page.browser().wsEndpoint();
      const second = await new Promise((resolve) => {
        const socket = new WebSocket(endpoint);
        socket.onopen = () => { socket.close(); resolve('accepted'); };
        socket.onerror = () => resolve('refused');
      });
      return { endpoint, second };
    }`);
    expectStatus(reply, 200);
    const { endpoint, second } = jsonOf<{ endpoint: string; second: string }>(reply);
    assert.equal(second, 'refused');
    assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/function\/connect\/[\w-]{40,}$/);

    assert.equal(await handshakeStatus(endpoint), 404);
    assert.equal(await handshakeStatus(`${server.ws}/function/connect/not-a-pass`), 404);
    assert.equal(await handshakeStatus(`${server.ws}/function/connect/not-a-pass?token=x&launch={}`), 400);
  });

  test('the session time limit stops code that never returns', async () => {
    const started = Date.now();
    const reply = await post(server, '/function?timeout=2500', { code: 'export default () => new Promise(() => {});' });
    expectTextError(reply, 408);
    assert.ok(Date.now() - started < 30_000);
  });
});
