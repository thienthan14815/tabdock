import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { parseJson, sendJson, sendText } from '../../src/core/http.ts';
import { Unauthorized } from '../../src/errors.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const TOKEN = 'server-test-token';
/** Whether the answer-then-clean route saw its signal aborted during its cleanup; null until it ran. */
let cleanupSawAbort: boolean | null = null;

function addTestRoutes(server: TestServer): void {
  server.services.routes.addHttp({
    id: 'test.echo',
    method: 'POST',
    paths: ['/test/echo'],
    summary: 'echo',
    tag: 'test',
    status: 'stable',
    handler: async ({ res, body }) => sendJson(res, 200, { received: parseJson(await body()) }),
  });
  server.services.routes.addHttp({
    id: 'test.hold',
    method: 'POST',
    paths: ['/test/hold'],
    summary: 'hold a session slot',
    tag: 'test',
    status: 'stable',
    session: true,
    handler: async ({ res, body, signal }) => {
      const { ms } = parseJson(await body()) as { ms: number };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (!signal.aborted) sendText(res, 200, 'done');
    },
  });
  server.services.routes.addHttp({
    id: 'test.own-credential',
    method: 'POST',
    paths: ['/test/own-credential'],
    summary: 'a session route with its own credential',
    tag: 'test',
    status: 'stable',
    auth: false,
    session: true,
    authorize: ({ query }) => {
      if (query.get('key') !== 'right') throw new Unauthorized();
    },
    handler: async ({ res }) => sendText(res, 200, 'in'),
  });
  server.services.routes.addWs({
    id: 'test.small-messages',
    paths: ['/test/small-messages'],
    summary: 'echoes messages of at most 64 bytes',
    tag: 'test',
    status: 'stable',
    maxPayload: 64,
    handler: async ({ accept }) => {
      const socket = await accept();
      socket.on('message', (data) => socket.send(data.toString()));
      await new Promise((resolve) => socket.once('close', resolve));
    },
  });
  server.services.routes.addHttp({
    id: 'test.json-errors',
    method: 'POST',
    paths: ['/test/json-errors'],
    summary: 'an API whose clients expect JSON errors',
    tag: 'test',
    status: 'stable',
    errorBody: (status, message) => ({ ok: false, status, message }),
    handler: async () => {
      throw new Error('secret internal detail');
    },
  });
  server.services.routes.addHttp({
    id: 'test.answer-then-clean',
    method: 'POST',
    paths: ['/test/answer-then-clean'],
    summary: 'answers, then spends a while cleaning up, like a route that closes a browser',
    tag: 'test',
    status: 'stable',
    session: true,
    handler: async ({ res, signal }) => {
      sendText(res, 200, 'answered');
      await new Promise((resolve) => setTimeout(resolve, 400));
      cleanupSawAbort = signal.aborted;
    },
  });
  server.services.routes.addHttp({
    id: 'test.crash',
    method: 'POST',
    paths: ['/test/crash'],
    summary: 'throws',
    tag: 'test',
    status: 'stable',
    session: true,
    handler: async () => {
      throw new Error('secret internal detail');
    },
  });
}

describe('HTTP server', () => {
  let server: TestServer;
  let site: FixtureSite;
  const alerts = (kind: string) => site.requests.filter((request) => request.path === `/alert/${kind}`);

  before(async () => {
    site = await startFixtureSite();
    for (const kind of ['queue', 'reject', 'timeout', 'error']) {
      site.route(`/alert/${kind}`, (_req, res) => {
        res.writeHead(204);
        res.end();
      });
    }
    server = await startTestServer({
      TOKEN,
      CONCURRENT: '1',
      QUEUED: '1',
      CORS: 'true',
      CORS_ALLOW_ORIGIN: 'https://app.example',
      ALLOW_GET: 'true',
      MAX_PAYLOAD_SIZE: '2048',
      QUEUE_ALERT_URL: site.url('/alert/queue'),
      REJECT_ALERT_URL: site.url('/alert/reject'),
      TIMEOUT_ALERT_URL: site.url('/alert/timeout'),
      ERROR_ALERT_URL: site.url('/alert/error'),
    });
    addTestRoutes(server);
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${server.http}${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    });

  test('authenticates by query token or bearer header and counts failures', async () => {
    const before = server.services.metrics.total().unauthorized;
    assert.equal((await post('/test/echo', {})).status, 401);
    assert.equal((await post('/test/echo?token=wrong', {})).status, 401);
    assert.equal((await post(`/test/echo?token=${TOKEN}`, { a: 1 })).status, 200);
    assert.equal((await post('/test/echo', { a: 1 }, { authorization: `Bearer ${TOKEN}` })).status, 200);
    assert.equal((await post('/test/echo', { a: 1 }, { authorization: 'Bearer nope' })).status, 401);
    assert.equal((await fetch(`${server.http}/active`)).status, 204);
    assert.equal(server.services.metrics.total().unauthorized, before + 3);
  });

  test('answers 404 and 405 with plain text', async () => {
    const missing = await fetch(`${server.http}/no/such/route?token=${TOKEN}`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type') ?? '', /^text\/plain/);
    const wrongMethod = await fetch(`${server.http}/metrics?token=${TOKEN}`, { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
  });

  test('sends CORS and security headers', async () => {
    const preflight = await fetch(`${server.http}/test/echo`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example');
    const response = await post(`/test/echo?token=${TOKEN}`, {});
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.example');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('content-security-policy'), 'sandbox');
  });

  test('ALLOW_GET maps the body query parameter onto POST routes', async () => {
    const body = encodeURIComponent(JSON.stringify({ via: 'get' }));
    const response = await fetch(`${server.http}/test/echo?token=${TOKEN}&body=${body}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { received: { via: 'get' } });
  });

  test('refuses bodies over the limit and malformed JSON', async () => {
    assert.equal((await post(`/test/echo?token=${TOKEN}`, { blob: 'x'.repeat(5000) })).status, 413);
    const malformed = await fetch(`${server.http}/test/echo?token=${TOKEN}`, { method: 'POST', body: '{nope' });
    assert.equal(malformed.status, 400);
  });

  test('queues one session, rejects the next with 429 and fires the alerts', async () => {
    const running = post(`/test/hold?token=${TOKEN}`, { ms: 700 });
    await waitFor(() => server.services.limiter.running === 1);
    const queued = post(`/test/hold?token=${TOKEN}`, { ms: 10 });
    await waitFor(() => server.services.limiter.waiting === 1);
    const pressure = (await (await fetch(`${server.http}/pressure?token=${TOKEN}`)).json()) as {
      pressure: Record<string, unknown>;
    };
    assert.equal(pressure.pressure.isAvailable, false);
    assert.equal(pressure.pressure.reason, 'full');
    assert.equal(pressure.pressure.running, 1);
    assert.equal(pressure.pressure.queued, 1);

    const rejected = await post(`/test/hold?token=${TOKEN}`, { ms: 10 });
    assert.equal(rejected.status, 429);
    assert.equal((await running).status, 200);
    assert.equal((await queued).status, 200);
    await waitFor(() => alerts('queue').length === 1 && alerts('reject').length === 1);
    assert.equal(alerts('queue')[0]?.method, 'GET');
    const total = server.services.metrics.total();
    assert.ok(total.queued >= 1 && total.rejected >= 1 && total.successful >= 2);
  });

  test('a route with its own credential is checked before it can take or wait for a slot', async () => {
    const before = server.services.metrics.total();
    const running = post(`/test/hold?token=${TOKEN}`, { ms: 600 });
    await waitFor(() => server.services.limiter.running === 1);
    const queued = post(`/test/hold?token=${TOKEN}`, { ms: 10 });
    await waitFor(() => server.services.limiter.waiting === 1);

    // The server is full: a caller without the credential is told so, not queued or counted as rejected.
    const refused = await post('/test/own-credential?key=wrong', {});
    assert.equal(refused.status, 401);
    assert.equal(server.services.limiter.waiting, 1);
    const during = server.services.metrics.total();
    assert.equal(during.unauthorized, before.unauthorized + 1);
    assert.equal(during.rejected, before.rejected);

    assert.equal((await running).status, 200);
    assert.equal((await queued).status, 200);
    const admitted = await post('/test/own-credential?key=right', {});
    assert.equal(admitted.status, 200);
    assert.equal(await admitted.text(), 'in');
  });

  test('a WebSocket route can cap the size of the messages it accepts', async () => {
    const socket = new WebSocket(`${server.ws}/test/small-messages?token=${TOKEN}`);
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    const echoed = new Promise<string>((resolve) => socket.once('message', (data) => resolve(data.toString())));
    socket.send('small');
    assert.equal(await echoed, 'small');
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    socket.send('x'.repeat(1024));
    assert.equal(await closed, 1009);
  });

  test('a route can ask for its errors as JSON, including the ones the server raises', async () => {
    const unauthorized = await post('/test/json-errors', {});
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await unauthorized.json(), { ok: false, status: 401, message: 'Missing or invalid API token.' });

    const crashed = await post(`/test/json-errors?token=${TOKEN}`, {});
    assert.equal(crashed.status, 500);
    assert.deepEqual(await crashed.json(), { ok: false, status: 500, message: 'Internal server error.' });
  });

  test('a session that answered counts as successful even while it is still cleaning up', async () => {
    const before = server.services.metrics.total();
    cleanupSawAbort = null;
    const reply = await post(`/test/answer-then-clean?token=${TOKEN}`, {});
    assert.equal(reply.status, 200);
    assert.equal(await reply.text(), 'answered');
    await waitFor(() => cleanupSawAbort !== null);
    await waitFor(() => server.services.limiter.running === 0);
    const after = server.services.metrics.total();
    assert.equal(after.successful - before.successful, 1);
    assert.equal(after.error - before.error, 0);
    assert.equal(cleanupSawAbort, false, 'a finished answer is not a client that went away');
    assert.equal(alerts('error').length, 0);
  });

  test('a client that leaves before the answer is counted as an error, without an alert', async () => {
    const before = server.services.metrics.total();
    const leaving = new AbortController();
    const request = fetch(`${server.http}/test/hold?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ms: 20_000 }),
      signal: leaving.signal,
    });
    await waitFor(() => server.services.limiter.running === 1);
    leaving.abort();
    await assert.rejects(request);
    await waitFor(() => server.services.limiter.running === 0);
    const after = server.services.metrics.total();
    assert.equal(after.error - before.error, 1);
    assert.equal(after.successful - before.successful, 0);
    assert.equal(alerts('error').length, 0);
  });

  test('ends a session at its time limit with 408 and validates the timeout parameter', async () => {
    const started = Date.now();
    const response = await post(`/test/hold?token=${TOKEN}&timeout=200`, { ms: 20_000 });
    assert.equal(response.status, 408);
    assert.ok(Date.now() - started < 5000);
    await waitFor(() => alerts('timeout').length === 1);
    await waitFor(() => server.services.limiter.running === 0);
    assert.equal((await post(`/test/hold?token=${TOKEN}&timeout=abc`, { ms: 1 })).status, 400);
    assert.equal((await post(`/test/hold?token=${TOKEN}&timeout=0`, { ms: 1 })).status, 400);
  });

  test('hides internal errors from the client and reports them to the alert URL', async () => {
    const response = await post(`/test/crash?token=${TOKEN}`, {});
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /secret internal detail/);
    await waitFor(() => alerts('error').length === 1);
    assert.match(alerts('error')[0]?.query ?? '', /error=secret/);
  });
});

describe('pre-request health check', () => {
  test('answers 503 when the machine is over the configured limit', async () => {
    const site = await startFixtureSite();
    site.route('/alert/health', (_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const server = await startTestServer({
      HEALTH: 'true',
      MAX_MEMORY_PERCENT: '1',
      FAILED_HEALTH_URL: site.url('/alert/health'),
    });
    try {
      addTestRoutes(server);
      const response = await fetch(`${server.http}/test/hold`, { method: 'POST', body: JSON.stringify({ ms: 1 }) });
      assert.equal(response.status, 503);
      assert.equal(server.services.metrics.total().unhealthy, 1);
      await waitFor(() => site.requests.some((request) => request.path === '/alert/health'));
      const echo = await fetch(`${server.http}/test/echo`, { method: 'POST', body: '{}' });
      assert.equal(echo.status, 200, 'routes that do not take a session slot are not health-gated');
    } finally {
      await server.close();
      await site.close();
    }
  });
});
