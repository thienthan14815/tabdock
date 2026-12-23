import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';
import puppeteer, { type Browser, type Frame, type Page } from 'puppeteer-core';
import { defaultLaunchOptions } from '../../src/browsers/launch-options.ts';
import type { ManagedBrowser } from '../../src/browsers/manager.ts';
import {
  connectPuppeteer,
  guardServerDrivenBrowsers,
  withExistingBrowser,
  withPuppeteerBrowser,
  type PuppeteerSession,
} from '../../src/browsers/puppeteer-session.ts';
import { CdpClient } from '../../src/cdp/client.ts';
import { RequestPolicy } from '../../src/net/request-policy.ts';
import { blockedTargetRequests, guardBrowserTargets, type TargetGuardOwner } from '../../src/net/target-guard.ts';
import { UrlGuard } from '../../src/net/url-guard.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';

const CONTEXT = { routePath: '/test', initialConnectUrl: '/test' };
const SESSION = { protocolTimeoutMs: 60_000 };
/** A documentation-only address: the guard allows it, and nothing answers there. */
const PUBLIC_HOST = '203.0.113.10';
const PUBLIC = `http://${PUBLIC_HOST}`;

type Outcome = 'reached' | 'refused';

/** What the hub page of the reachable site offers to the tests. */
interface Hub {
  ready: Promise<string>;
  viaWorker(url: string): Promise<Outcome>;
  viaSharedWorker(url: string): Promise<Outcome>;
  viaServiceWorker(url: string): Promise<Outcome>;
}

/** Runs in a page: whether a request to `url` got any answer. */
function probe(url: string): Promise<Outcome> {
  return fetch(url, { mode: 'no-cors' }).then(
    (): Outcome => 'reached',
    (): Outcome => 'refused',
  );
}

/** Runs in a page: whether an image at `url` could be fetched. */
function probeImage(url: string): Promise<Outcome> {
  return new Promise<Outcome>((resolve) => {
    const image = new Image();
    image.onload = () => resolve('reached');
    image.onerror = () => resolve('refused');
    image.src = url;
  });
}

/** Runs in a page: the same question, asked from a dedicated worker the page starts. */
function probeFromWorker(url: string): Promise<Outcome> {
  const source = `fetch(${JSON.stringify(url)}, { mode: 'no-cors' }).then(() => postMessage('reached'), () => postMessage('refused'));`;
  return new Promise<Outcome>((resolve, reject) => {
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    worker.onmessage = (event: MessageEvent<Outcome>) => resolve(event.data);
    worker.onerror = () => reject(new Error('the worker did not start'));
  });
}

/** Exists only in the hub page; the functions that mention it are sent there to run. */
declare const hub: Hub;

function paths(site: FixtureSite): string[] {
  return site.requests.map((request) => request.path);
}

function job<T>(server: TestServer, work: (session: PuppeteerSession) => Promise<T>, args: string[] = []): Promise<T> {
  return withPuppeteerBrowser(
    server.services.browsers,
    { ...defaultLaunchOptions('chromium'), args },
    CONTEXT,
    work,
    SESSION,
  );
}

/** The blank tab every browser starts with. A driver that has only just connected may not list it yet. */
async function initialTab(browser: Browser): Promise<Page> {
  const tab = await waitFor(
    async () => (await browser.pages()).find((candidate) => candidate.url() === 'about:blank'),
    30_000,
  );
  assert.ok(tab);
  return tab;
}

function script(res: ServerResponse, body: string): void {
  res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
  res.end(body);
}

function html(res: ServerResponse, body: string): void {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hub</title></head><body>${body}</body></html>`,
  );
}

describe('browser-level guard on server-driven browsers', { timeout: 300_000 }, () => {
  let server: TestServer;
  /** Stands for an address on the private network: the blocklist refuses it, and it records what arrives. */
  let internal: FixtureSite;

  /** Waits until the guard refused `url`, and gives up at once if the private site hears of anything. */
  async function refusedByGuard(managed: ManagedBrowser, url: string): Promise<void> {
    await waitFor(() => blockedTargetRequests(managed).includes(url) || internal.requests.length > 0, 30_000);
    assert.deepEqual(paths(internal), [], 'a request left the browser');
  }

  before(async () => {
    internal = await startFixtureSite();
    server = await startTestServer({ DISABLE_BLOCKLIST: 'false' });
    // The application is meant to do this itself where it is assembled; the last suite in this
    // file checks that it does.
    guardServerDrivenBrowsers(server.services.browsers, server.services.urlGuard);
  });

  after(async () => {
    await server.close();
    await internal.close();
  });

  beforeEach(() => {
    internal.requests.length = 0;
  });

  test('a window that page script opens is stopped before its first request', async () => {
    const url = internal.url('/opened');
    await job(server, async ({ browser, managed }) => {
      const opener = await browser.newPage();
      assert.equal(await opener.evaluate((target) => window.open(target) !== null, url), true);
      await refusedByGuard(managed, url);
    });
    assert.deepEqual(paths(internal), []);
  });

  test('a link that opens a new window is stopped as well', async () => {
    const url = internal.url('/linked');
    await job(server, async ({ browser, managed }) => {
      const opener = await browser.newPage();
      await opener.setContent(`<a id="out" target="_blank" href="${url}">out</a>`);
      await opener.click('#out');
      await refusedByGuard(managed, url);
    });
    assert.deepEqual(paths(internal), []);
  });

  test('fetch and images are refused in the tab the browser started with and in a new one', async () => {
    await job(server, async ({ browser, managed }) => {
      const initial = await initialTab(browser);
      const tabs = { initial, fresh: await browser.newPage() };
      for (const [name, tab] of Object.entries(tabs)) {
        const fetched = internal.url(`/${name}/fetch`);
        const scripted = internal.url(`/${name}/scripted.png`);
        const markup = internal.url(`/${name}/markup.png`);
        assert.equal(await tab.evaluate(probe, fetched), 'refused', `${name}: fetch`);
        assert.equal(await tab.evaluate(probeImage, scripted), 'refused', `${name}: scripted image`);
        await tab.setContent(`<img src="${markup}">`);
        for (const url of [fetched, scripted, markup]) assert.ok(blockedTargetRequests(managed).includes(url), url);
      }
    });
    assert.deepEqual(paths(internal), []);
  });

  test('a dedicated worker cannot reach a refused address', async () => {
    const url = internal.url('/from-worker');
    await job(server, async ({ browser, managed }) => {
      const tab = await browser.newPage();
      assert.equal(await tab.evaluate(probeFromWorker, url), 'refused');
      assert.deepEqual(blockedTargetRequests(managed), [url]);
    });
    assert.deepEqual(paths(internal), []);
  });

  test('a tab the job opens later cannot be sent to a refused address', async () => {
    const url = internal.url('/');
    await job(server, async ({ browser, managed }) => {
      await (await browser.newPage()).setContent('<p>first</p>');
      const later = await browser.newPage();
      await assert.rejects(later.goto(url), /ERR_BLOCKED_BY_CLIENT/);
      assert.deepEqual(blockedTargetRequests(managed), [url]);
    });
    assert.deepEqual(paths(internal), []);
  });

  test('per-page request policies keep working: rules that respond, abort and continue', async () => {
    const underPolicy = internal.url('/under-policy');
    const pastPolicy = internal.url('/past-policy');
    await job(server, async ({ browser, managed }) => {
      // The way feature modules set a page up: the policy enforces the same guard, then its rules.
      const strict = new RequestPolicy(server.services.urlGuard);
      strict.add((request) => {
        const { hostname, pathname } = new URL(request.url());
        if (hostname !== PUBLIC_HOST) return null;
        if (pathname === '/app') {
          const body = '<title>Served</title><h1>served by a rule</h1>';
          return { action: 'respond', response: { status: 200, contentType: 'text/html', body } };
        }
        if (pathname === '/data') {
          return { action: 'respond', response: { status: 200, contentType: 'text/plain', body: 'rule data' } };
        }
        return { action: 'abort' };
      });
      const first = await browser.newPage();
      await strict.attach(first);
      const response = await first.goto(`${PUBLIC}/app`);
      assert.equal(response?.status(), 200);
      assert.equal(await first.title(), 'Served');
      assert.equal(await first.evaluate(() => fetch('/data').then((reply) => reply.text())), 'rule data');
      assert.equal(await first.evaluate(probe, `${PUBLIC}/aborted-by-rule`), 'refused');
      assert.equal(await first.evaluate(probe, underPolicy), 'refused');
      assert.deepEqual(strict.blockedUrls, [underPolicy]);
      assert.ok((await first.screenshot()).byteLength > 500);
      // Everything above was settled on the page, so nothing reached the browser-level guard.
      assert.deepEqual(blockedTargetRequests(managed), []);

      // A policy that lets a request through hands it to the browser-level guard, which has the last word.
      const lenient = new RequestPolicy(new UrlGuard({ blocklistDisabled: true, allowFileProtocol: false }));
      lenient.add((request) => {
        if (new URL(request.url()).hostname !== PUBLIC_HOST) return { action: 'continue' };
        return {
          action: 'respond',
          response: { status: 200, contentType: 'text/html', body: '<title>Lenient</title>' },
        };
      });
      const second = await browser.newPage();
      await lenient.attach(second);
      await second.goto(`${PUBLIC}/app`);
      assert.equal(await second.title(), 'Lenient');
      assert.equal(await second.evaluate(probe, pastPolicy), 'refused');
      assert.deepEqual(lenient.blockedUrls, []);
      assert.deepEqual(blockedTargetRequests(managed), [pastPolicy]);
    });
    assert.deepEqual(paths(internal), []);
  });

  test('raw WebSocket clients stay unfiltered', async () => {
    const browser = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium` });
    try {
      const tab = await browser.newPage();
      assert.equal(await tab.evaluate(probe, internal.url('/raw')), 'reached');
    } finally {
      await browser.disconnect();
    }
    await waitFor(() => server.services.browsers.list().length === 0, 30_000);
    assert.deepEqual(paths(internal), ['/raw']);
  });

  test('a running browser is guarded from the first job that drives it until it closes', async () => {
    const manager = server.services.browsers;
    const lease = await manager.acquire(defaultLaunchOptions('chromium'), CONTEXT);
    try {
      const managed = lease.browser;
      // What an earlier client left behind: a tab that is already loading from wherever it likes.
      const earlier = await connectPuppeteer(managed, SESSION);
      assert.equal(await (await initialTab(earlier)).evaluate(probe, internal.url('/before-job')), 'reached');
      await earlier.disconnect();
      assert.deepEqual(blockedTargetRequests(managed), []);

      const inJob = internal.url('/in-job');
      const opened = internal.url('/opened-in-job');
      for (const round of [1, 2]) {
        await withExistingBrowser(
          manager,
          managed,
          async ({ browser }) => {
            const existing = await initialTab(browser);
            assert.equal(await existing.evaluate(probe, `${inJob}?round=${round}`), 'refused');
            await existing.evaluate((target) => void window.open(target), `${opened}?round=${round}`);
            await waitFor(
              () => blockedTargetRequests(managed).includes(`${opened}?round=${round}`) || internal.requests.length > 1,
              30_000,
            );
          },
          SESSION,
        );
      }
      assert.deepEqual(blockedTargetRequests(managed), [
        `${inJob}?round=1`,
        `${opened}?round=1`,
        `${inJob}?round=2`,
        `${opened}?round=2`,
      ]);

      // The guard is not taken off between jobs, so whoever connects next is filtered as well.
      const later = await connectPuppeteer(managed, SESSION);
      assert.equal(await (await initialTab(later)).evaluate(probe, internal.url('/after-jobs')), 'refused');
      await later.disconnect();
      assert.ok(blockedTargetRequests(managed).includes(internal.url('/after-jobs')));
      assert.deepEqual(paths(internal), ['/before-job']);
    } finally {
      await lease.release();
    }
    await waitFor(() => manager.list().length === 0, 30_000);
  });

  test(
    'a WebSocket handshake to a refused address does not leave the browser',
    { todo: 'Chrome does not offer WebSocket handshakes for interception; needs a different mechanism' },
    async () => {
      const url = `${internal.origin.replace('http:', 'ws:')}/socket`;
      await job(server, async ({ browser }) => {
        const tab = await browser.newPage();
        await tab.evaluate(
          (target) =>
            new Promise<void>((resolve) => {
              const socket = new WebSocket(target);
              socket.onopen = () => resolve();
              socket.onerror = () => resolve();
            }),
          url,
        );
      });
      assert.deepEqual(paths(internal), []);
    },
  );
});

describe('browser-level guard against a reachable site', { timeout: 300_000 }, () => {
  let server: TestServer;
  /** Served to the browser under names its resolver maps to the loopback interface. */
  let site: FixtureSite;
  let internal: FixtureSite;
  let origin: string;
  let otherOrigin: string;
  let owner: TargetGuardOwner;
  let launchArgs: string[];

  /** A job on a browser that can load the site, guarded by the test's own rules before anything runs. */
  function guardedJob<T>(work: (session: PuppeteerSession) => Promise<T>): Promise<T> {
    return job(
      server,
      async (session) => {
        await guardBrowserTargets(owner, session.managed);
        return work(session);
      },
      launchArgs,
    );
  }

  async function openHub(session: PuppeteerSession): Promise<{ tab: Page; frame: Frame; inlineFrame: Frame }> {
    const tab = await session.browser.newPage();
    await tab.goto(`${origin}/hub`, { waitUntil: 'load' });
    assert.equal(await tab.evaluate(() => hub.ready), 'controlled');
    // One frame from another site, which the browser runs in a process of its own, and one from the same site.
    const frame = tab.frames().find((candidate) => candidate.url() === `${otherOrigin}/frame`);
    const inlineFrame = tab.frames().find((candidate) => candidate.url() === `${origin}/frame`);
    assert.ok(frame && inlineFrame, 'the frames of the hub page did not load');
    return { tab, frame, inlineFrame };
  }

  before(async () => {
    internal = await startFixtureSite();
    site = await startFixtureSite();
    // The blocklist of this server is off, so its session helpers add nothing and each test
    // decides when the guard attaches.
    server = await startTestServer();
    guardServerDrivenBrowsers(server.services.browsers, server.services.urlGuard);

    origin = `http://public.test:${site.port}`;
    otherOrigin = `http://other.test:${site.port}`;
    launchArgs = [
      '--host-resolver-rules=MAP public.test 127.0.0.1, MAP other.test 127.0.0.1',
      // Service workers need a secure context.
      `--unsafely-treat-insecure-origin-as-secure=${origin}`,
    ];
    owner = {
      browsers: server.services.browsers,
      // Literal private addresses stay refused; the two names look public to the guard, so a real
      // site can be loaded without any request leaving this machine.
      urlGuard: new UrlGuard({
        blocklistDisabled: false,
        allowFileProtocol: false,
        resolve: async (hostname) => (['public.test', 'other.test'].includes(hostname) ? [PUBLIC_HOST] : []),
      }),
    };

    const relay = `(target) => fetch(target, { mode: 'no-cors' }).then(() => 'reached', () => 'refused')`;
    site.route('/worker.js', (_req, res) => {
      script(
        res,
        `const ask = ${relay}; onmessage = (event) => ask(event.data).then((answer) => postMessage(answer));`,
      );
    });
    site.route('/shared.js', (_req, res) => {
      script(
        res,
        `const ask = ${relay}; onconnect = (connection) => { const port = connection.ports[0]; port.onmessage = (event) => ask(event.data).then((answer) => port.postMessage(answer)); };`,
      );
    });
    site.route('/service.js', (_req, res) => {
      script(
        res,
        `const ask = ${relay}; addEventListener('install', () => skipWaiting()); addEventListener('activate', (event) => event.waitUntil(clients.claim())); addEventListener('message', (event) => ask(event.data).then((answer) => event.source.postMessage(answer)));`,
      );
    });
    site.route('/frame', (_req, res) => html(res, '<p>frame</p>'));
    site.route('/hub', (_req, res) => {
      html(
        res,
        `<iframe src="${otherOrigin}/frame"></iframe><iframe src="/frame"></iframe>
         <script>
           const worker = new Worker('/worker.js');
           const shared = new SharedWorker('/shared.js');
           shared.port.start();
           const controlled = navigator.serviceWorker.register('/service.js')
             .then(() => navigator.serviceWorker.ready)
             .then(() => new Promise((resolve) => {
               if (navigator.serviceWorker.controller) resolve('controlled');
               else navigator.serviceWorker.addEventListener('controllerchange', () => resolve('controlled'));
             }));
           window.hub = {
             ready: controlled,
             viaWorker: (url) => new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data); worker.postMessage(url); }),
             viaSharedWorker: (url) => new Promise((resolve) => { shared.port.onmessage = (event) => resolve(event.data); shared.port.postMessage(url); }),
             viaServiceWorker: (url) => new Promise((resolve) => { navigator.serviceWorker.onmessage = (event) => resolve(event.data); navigator.serviceWorker.controller.postMessage(url); }),
           };
         </script>`,
      );
    });
  });

  after(async () => {
    await server.close();
    await internal.close();
    await site.close();
  });

  beforeEach(() => {
    internal.requests.length = 0;
    site.requests.length = 0;
  });

  test('with the blocklist off the same window reaches the address and no guard is attached', async () => {
    let connections = 0;
    const connect = (url: string, timeoutMs: number): Promise<CdpClient> => {
      connections += 1;
      return CdpClient.connect(url, timeoutMs);
    };
    await job(server, async ({ browser, managed }) => {
      await guardBrowserTargets(server.services, managed, { connect });
      const opener = await browser.newPage();
      await opener.evaluate((target) => void window.open(target), internal.url('/opened'));
      await waitFor(() => paths(internal).includes('/opened'), 30_000);
      assert.deepEqual(blockedTargetRequests(managed), []);
    });
    assert.equal(connections, 0);
  });

  test('an ordinary job is undisturbed: navigation, sub-resources, evaluation, screenshot', async () => {
    await guardedJob(async ({ browser, managed }) => {
      const tab = await browser.newPage();
      const response = await tab.goto(`${origin}/`);
      assert.equal(response?.status(), 200);
      assert.equal(await tab.title(), 'Fixture Home');
      await tab.waitForSelector('#late');
      assert.equal(await tab.evaluate(() => 'fixtureScriptLoaded' in globalThis), true);
      assert.equal(await tab.evaluate(() => getComputedStyle(document.body).color), 'rgb(18, 52, 86)');
      assert.ok((await tab.screenshot()).byteLength > 500);
      assert.deepEqual(blockedTargetRequests(managed), []);
    });
    for (const path of ['/', '/style.css', '/script.js', '/pixel.png']) assert.ok(paths(site).includes(path), path);
    assert.deepEqual(paths(internal), []);
  });

  test('a redirect is followed to an allowed address and stopped on the way to a refused one', async () => {
    const landing = internal.url('/landing');
    const hop = internal.url('/hop');
    await guardedJob(async ({ browser, managed }) => {
      const tab = await browser.newPage();
      const followed = await tab.goto(`${origin}/redirect?to=/plain`);
      assert.equal(followed?.status(), 200);
      assert.equal(followed?.url(), `${origin}/plain`);
      assert.equal(await tab.evaluate(probe, `${origin}/redirect?to=${encodeURIComponent(hop)}`), 'refused');
      await assert.rejects(tab.goto(`${origin}/redirect?to=${encodeURIComponent(landing)}`), /ERR_BLOCKED_BY_CLIENT/);
      assert.deepEqual(blockedTargetRequests(managed), [hop, landing]);
    });
    assert.equal(paths(site).filter((path) => path === '/redirect').length, 3);
    assert.ok(paths(site).includes('/plain'));
    assert.deepEqual(paths(internal), []);
  });

  test('an authentication challenge still reaches the driver', async () => {
    await guardedJob(async ({ browser }) => {
      const tab = await browser.newPage();
      await tab.authenticate({ username: 'user', password: 'pass' });
      const response = await tab.goto(`${origin}/auth`);
      assert.equal(response?.status(), 200);
      assert.equal(await tab.$eval('#secret', (element) => element.textContent), 'authenticated');
      const fetched = await tab.evaluate(() => fetch('/auth').then((reply) => reply.status));
      assert.equal(fetched, 200);
    });
    assert.ok(site.requests.some((request) => request.path === '/auth' && request.headers.authorization !== undefined));
  });

  test('frames in another process and every kind of worker are covered', async () => {
    const urls = {
      frame: internal.url('/from-frame'),
      inlineFrame: internal.url('/from-inline-frame'),
      framed: internal.url('/as-frame'),
      worker: internal.url('/from-worker'),
      shared: internal.url('/from-shared-worker'),
      service: internal.url('/from-service-worker'),
    };
    await guardedJob(async (session) => {
      const { tab, frame, inlineFrame } = await openHub(session);
      assert.equal(await frame.evaluate(probe, urls.frame), 'refused');
      assert.equal(await inlineFrame.evaluate(probe, urls.inlineFrame), 'refused');
      assert.equal(await tab.evaluate((url) => hub.viaWorker(url), urls.worker), 'refused');
      assert.equal(await tab.evaluate((url) => hub.viaSharedWorker(url), urls.shared), 'refused');
      assert.equal(await tab.evaluate((url) => hub.viaServiceWorker(url), urls.service), 'refused');
      await tab.evaluate((url) => {
        const element = document.createElement('iframe');
        element.src = url;
        document.body.append(element);
      }, urls.framed);
      await waitFor(
        () => blockedTargetRequests(session.managed).includes(urls.framed) || internal.requests.length > 0,
        30_000,
      );
      assert.deepEqual([...blockedTargetRequests(session.managed)].sort(), Object.values(urls).sort());
    });
    assert.deepEqual(paths(internal), []);
  });

  test('targets that were running before the guard attached are covered from then on', async () => {
    await job(
      server,
      async (session) => {
        const { tab, frame, inlineFrame } = await openHub(session);
        assert.equal(await tab.evaluate(probe, internal.url('/early')), 'reached');

        await guardBrowserTargets(owner, session.managed);
        assert.equal(await tab.evaluate(probe, internal.url('/tab')), 'refused');
        assert.equal(await frame.evaluate(probe, internal.url('/frame')), 'refused');
        assert.equal(await inlineFrame.evaluate(probe, internal.url('/inline-frame')), 'refused');
        assert.equal(await tab.evaluate((url) => hub.viaWorker(url), internal.url('/worker')), 'refused');
        assert.equal(await tab.evaluate((url) => hub.viaServiceWorker(url), internal.url('/service')), 'refused');
      },
      launchArgs,
    );
    assert.deepEqual(paths(internal), ['/early']);
  });

  test(
    'a shared worker that was running before the guard attached is covered too',
    { todo: 'Chrome keeps the network access a running shared worker started with; it would have to be restarted' },
    async () => {
      await job(
        server,
        async (session) => {
          const { tab } = await openHub(session);
          await guardBrowserTargets(owner, session.managed);
          assert.equal(await tab.evaluate((url) => hub.viaSharedWorker(url), internal.url('/shared')), 'refused');
        },
        launchArgs,
      );
      assert.deepEqual(paths(internal), []);
    },
  );

  test('attaching again is harmless and the connection ends with the browser', async () => {
    const clients: CdpClient[] = [];
    const connect = async (url: string, timeoutMs: number): Promise<CdpClient> => {
      const client = await CdpClient.connect(url, timeoutMs);
      clients.push(client);
      return client;
    };
    const url = internal.url('/once');
    await job(
      server,
      async ({ browser, managed }) => {
        await Promise.all([1, 2, 3].map(() => guardBrowserTargets(owner, managed, { connect })));
        await guardBrowserTargets(owner, managed, { connect });
        assert.equal(clients.length, 1);
        assert.equal(await (await browser.newPage()).evaluate(probe, url), 'refused');
        assert.deepEqual(blockedTargetRequests(managed), [url]);
        assert.equal(clients[0]?.closed, false);
      },
      launchArgs,
    );
    assert.equal(clients[0]?.closed, true);
    assert.equal(server.services.browsers.list().length, 0);
    assert.deepEqual(paths(internal), []);
  });

  test('a browser that cannot be guarded reports it, and a later attempt starts afresh', async () => {
    await job(
      server,
      async ({ browser, managed }) => {
        const failing = (): Promise<CdpClient> => Promise.reject(new Error('no connection'));
        await assert.rejects(guardBrowserTargets(owner, managed, { connect: failing }), /no connection/);
        assert.equal(managed.isClosed, false);
        await guardBrowserTargets(owner, managed);
        assert.equal(await (await browser.newPage()).evaluate(probe, internal.url('/retry')), 'refused');
      },
      launchArgs,
    );
    assert.deepEqual(paths(internal), []);
  });

  test('a browser that loses its guard is closed instead of running unchecked', async () => {
    const clients: CdpClient[] = [];
    const connect = async (url: string, timeoutMs: number): Promise<CdpClient> => {
      const client = await CdpClient.connect(url, timeoutMs);
      clients.push(client);
      return client;
    };
    await job(
      server,
      async ({ browser, managed }) => {
        await guardBrowserTargets(owner, managed, { connect });
        const tab = await browser.newPage();
        clients[0]?.close();
        await waitFor(() => managed.isClosed, 30_000);
        await assert.rejects(tab.evaluate(probe, internal.url('/unguarded')));
      },
      launchArgs,
    );
    assert.equal(server.services.browsers.list().length, 0);
    assert.deepEqual(paths(internal), []);
  });

  // Why the guard intercepts on the browser instead of pausing each new target until it is set up:
  // the pause belongs to the target, not to the client that asked for it.
  test('a second client cannot hold a new window by making it wait for a debugger', async () => {
    await job(server, async ({ browser, managed }) => {
      const watcher = await CdpClient.connect(managed.wsEndpoint);
      try {
        let heldWindows = 0;
        watcher.on('Target.attachedToTarget', (params) => {
          const opened = typeof (params.targetInfo as { openerId?: unknown } | undefined)?.openerId === 'string';
          if (opened && params.waitingForDebugger === true) heldWindows += 1;
        });
        await watcher.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
        const opener = await browser.newPage();
        await opener.evaluate((target) => void window.open(target), internal.url('/not-held'));
        // The watcher never lets the window go, yet it loads: the driver's own resume released it.
        await waitFor(() => paths(internal).includes('/not-held'), 30_000);
        assert.equal(heldWindows, 1, 'the window was not announced as waiting for this client');
      } finally {
        watcher.close();
      }
    });
  });
});

describe('browser-level guard in the assembled application', { timeout: 120_000 }, () => {
  let server: TestServer;
  let internal: FixtureSite;

  before(async () => {
    internal = await startFixtureSite();
    server = await startTestServer({ DISABLE_BLOCKLIST: 'false' });
  });

  after(async () => {
    await server.close();
    await internal.close();
  });

  test('the session helpers guard without any further setup', async () => {
    const url = internal.url('/opened');
    await job(server, async ({ browser, managed }) => {
      const opener = await browser.newPage();
      await opener.evaluate((target) => void window.open(target), url);
      await waitFor(() => blockedTargetRequests(managed).includes(url) || internal.requests.length > 0, 30_000);
    });
    assert.deepEqual(paths(internal), []);
  });
});
