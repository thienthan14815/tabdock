import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectStatus, expectTextError, pathsSince, post, restPaths } from './helpers.ts';

const WAITS_PAGE = `<!doctype html><html><head><title>Waits</title></head><body>
<script>
  setTimeout(() => { window.ready = true; document.body.insertAdjacentHTML('beforeend', '<p id="ready">ready-marker</p>'); }, 400);
  setTimeout(() => { document.body.insertAdjacentHTML('beforeend', '<p id="fired">event-marker</p>'); document.dispatchEvent(new CustomEvent('app-ready')); }, 700);
</script></body></html>`;

describe('POST /content and the shared page options', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    site.route('/waits', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(WAITS_PAGE);
    });
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('is served at all four paths, each with its own browser', async () => {
    for (const path of restPaths('content')) {
      const reply = await post(server, path, { url: site.url('/headers') });
      expectStatus(reply, 200);
      assert.equal(reply.type, 'text/html');
      assert.match(reply.text, /user-agent/);
      if (path.startsWith('/edge')) assert.match(reply.text, /Edg\//);
      else assert.doesNotMatch(reply.text, /Edg\//);
    }
  });

  test('describes the page response in X-Response headers', async () => {
    const reply = await post(server, '/content', { url: site.url('/status/404') });
    expectStatus(reply, 200);
    assert.match(reply.text, /id="status"/);
    assert.equal(reply.headers.get('x-response-code'), '404');
    assert.equal(reply.headers.get('x-response-status'), 'Not Found');
    assert.equal(reply.headers.get('x-response-url'), site.url('/status/404'));
    assert.equal(reply.headers.get('x-response-ip'), '127.0.0.1');
    assert.equal(reply.headers.get('x-response-port'), String(site.port));
  });

  test('waits for an element that appears after load', async () => {
    const reply = await post(server, '/content', {
      url: site.url('/'),
      waitForSelector: { selector: '#late', timeout: 10_000 },
    });
    expectStatus(reply, 200);
    assert.match(reply.text, /late content/);
    assert.equal(reply.headers.get('x-response-code'), '200');
  });

  test('waitForFunction, waitForEvent and waitForTimeout each hold the answer back', async () => {
    const byFunction = await post(server, '/content', {
      url: site.url('/waits'),
      waitForFunction: { fn: '() => window.ready === true', timeout: 10_000 },
    });
    expectStatus(byFunction, 200);
    assert.match(byFunction.text, /ready-marker/);

    const byExpression = await post(server, '/content', {
      url: site.url('/waits'),
      waitForFunction: { fn: 'window.ready === true' },
    });
    expectStatus(byExpression, 200);
    assert.match(byExpression.text, /ready-marker/);

    const byEvent = await post(server, '/content', {
      url: site.url('/waits'),
      waitForEvent: { event: 'app-ready', timeout: 10_000 },
    });
    expectStatus(byEvent, 200);
    assert.match(byEvent.text, /event-marker/);

    const byTimeout = await post(server, '/content', { url: site.url('/waits'), waitForTimeout: 1200 });
    expectStatus(byTimeout, 200);
    assert.match(byTimeout.text, /ready-marker/);
    assert.match(byTimeout.text, /event-marker/);
  });

  test('a wait that never comes true is a 408, unless bestAttempt is set', async () => {
    const body = { url: site.url('/'), waitForSelector: { selector: '#never', timeout: 500 } };
    expectTextError(await post(server, '/content', body), 408, /#never/);

    const tolerant = await post(server, '/content', { ...body, bestAttempt: true });
    expectStatus(tolerant, 200);
    assert.match(tolerant.text, /Hello from the fixture/);
  });

  test('bestAttempt also tolerates a navigation that times out', async () => {
    const body = { url: site.url('/slow?ms=20000'), gotoOptions: { timeout: 700 } };
    expectTextError(await post(server, '/content', body), 408);
    expectStatus(await post(server, '/content', { ...body, bestAttempt: true }), 200);
  });

  test('sends cookies, extra headers and the user agent with the page request', async () => {
    const reply = await post(server, '/content', {
      url: site.url('/headers'),
      cookies: [
        { name: 'session', value: 'abc123', url: site.origin },
        { name: 'second', value: 'two' },
      ],
      setExtraHTTPHeaders: { 'X-Probe': 'probe-value' },
      userAgent: 'ProbeAgent/1.0',
    });
    expectStatus(reply, 200);
    const seen = site.requests.findLast((request) => request.path === '/headers');
    assert.equal(seen?.headers['x-probe'], 'probe-value');
    assert.equal(seen?.headers['user-agent'], 'ProbeAgent/1.0');
    assert.match(String(seen?.headers.cookie), /session=abc123/);
    assert.match(String(seen?.headers.cookie), /second=two/);
  });

  test('applies the viewport and loads HTML given in the request', async () => {
    const reply = await post(server, '/content', {
      html: '<title>before</title><script>document.title = innerWidth + "x" + innerHeight;</script><p>inline page</p>',
      viewport: { width: 640, height: 480 },
    });
    expectStatus(reply, 200);
    assert.match(reply.text, /<title>640x480<\/title>/);
    assert.match(reply.text, /inline page/);
    assert.equal(reply.headers.get('x-response-code'), null);
  });

  test('answers an HTTP authentication challenge with the given credentials', async () => {
    expectTextError(await post(server, '/content', { url: site.url('/auth') }), 400, /authenticat/);

    // Refused credentials are not retried: the site's own 401 page is what the browser ends up showing.
    const refused = await post(server, '/content', {
      url: site.url('/auth'),
      authenticate: { username: 'user', password: 'wrong' },
    });
    expectStatus(refused, 200);
    assert.equal(refused.headers.get('x-response-code'), '401');
    assert.match(refused.text, /auth required/);

    const allowed = await post(server, '/content', {
      url: site.url('/auth'),
      authenticate: { username: 'user', password: 'pass' },
    });
    expectStatus(allowed, 200);
    assert.equal(allowed.headers.get('x-response-code'), '200');
    assert.match(allowed.text, /authenticated/);
  });

  test('rejectResourceTypes and rejectRequestPattern keep requests from being sent', async () => {
    let mark = site.requests.length;
    expectStatus(await post(server, '/content', { url: site.url('/') }), 200);
    const unfiltered = pathsSince(site.requests, mark);
    assert.ok(
      unfiltered.includes('/pixel.png') && unfiltered.includes('/style.css') && unfiltered.includes('/script.js'),
    );

    mark = site.requests.length;
    expectStatus(
      await post(server, '/content', { url: site.url('/'), rejectResourceTypes: ['image', 'stylesheet'] }),
      200,
    );
    const byType = pathsSince(site.requests, mark);
    assert.ok(!byType.includes('/pixel.png') && !byType.includes('/style.css'), byType.join(' '));
    assert.ok(byType.includes('/script.js'));

    mark = site.requests.length;
    expectStatus(await post(server, '/content', { url: site.url('/'), rejectRequestPattern: ['/script\\.js$'] }), 200);
    const byPattern = pathsSince(site.requests, mark);
    assert.ok(!byPattern.includes('/script.js'), byPattern.join(' '));
    assert.ok(byPattern.includes('/pixel.png'));
  });

  test('requestInterceptors answer matching requests with a canned response', async () => {
    const mark = site.requests.length;
    const reply = await post(server, '/content', {
      url: site.url('/'),
      requestInterceptors: [
        {
          pattern: 'script\\.js',
          response: { contentType: 'text/javascript', body: 'document.documentElement.dataset.swapped = "yes";' },
        },
      ],
    });
    expectStatus(reply, 200);
    assert.match(reply.text, /data-swapped="yes"/);
    assert.ok(!pathsSince(site.requests, mark).includes('/script.js'));
  });

  test('injects script and style tags, and can switch JavaScript off', async () => {
    const tagged = await post(server, '/content', {
      html: '<p id="x">tagged page</p>',
      addScriptTag: [{ content: 'document.body.dataset.tagged = "1";' }],
      addStyleTag: [{ content: 'p{color:rgb(1,2,3)}' }],
      emulateMediaType: 'print',
    });
    expectStatus(tagged, 200);
    assert.match(tagged.text, /data-tagged="1"/);
    assert.match(tagged.text, /p\{color:rgb\(1,2,3\)\}/);

    const still = await post(server, '/content', {
      html: '<title>static</title><script>document.title = "dynamic";</script>',
      setJavaScriptEnabled: false,
    });
    expectStatus(still, 200);
    assert.match(still.text, /<title>static<\/title>/);
  });

  test('a navigation failure is reported without server internals', async () => {
    const reply = await post(server, '/content', { url: 'http://127.0.0.1:1/' });
    expectTextError(reply, 500, /could not be loaded/);
    assert.doesNotMatch(reply.text, /\bat .*\(|node_modules|[A-Z]:\\/);
  });
});
