import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { Viewer } from '../live/helpers.ts';

const TOKEN = 'integration-token';
const TEST = { timeout: 300_000 };

interface GraphAnswer {
  data: Record<string, Record<string, unknown> | null> | null;
  errors?: Array<{ message: string }>;
}

/**
 * The feature modules only meet through the shared services and the route registry. These tests
 * run them together, the way a client would combine them.
 */
describe('feature modules working together', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ TOKEN });
  });

  after(async () => {
    try {
      await server.close();
    } finally {
      await site.close();
    }
  });

  const post = (path: string, body: unknown, token: string | null = TOKEN): Promise<Response> =>
    fetch(`${server.http}${path}${token === null ? '' : `${path.includes('?') ? '&' : '?'}token=${token}`}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const graph = async (url: string, query: string): Promise<GraphAnswer> => {
    const reply = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const text = await reply.text();
    assert.equal(reply.status, 200, text);
    return JSON.parse(text) as GraphAnswer;
  };

  test('a stored session is driven by the query language, then by a protocol client', TEST, async () => {
    const created = await post('/session', { ttl: 120_000 });
    assert.equal(created.status, 200, await created.clone().text());
    const session = (await created.json()) as { id: string; connect: string; stop: string; browserQL: string };

    const answer = await graph(
      session.browserQL,
      `mutation { goto(url: "${site.url('/cookies')}", waitUntil: load) { status } title { title } }`,
    );
    assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
    assert.equal(answer.data?.goto?.status, 200);
    assert.equal(answer.data?.title?.title, 'Cookies');

    // The cookie the page set through the query language belongs to the session, so a protocol
    // client that connects afterwards sends it.
    const browser = await puppeteer.connect({ browserWSEndpoint: session.connect, defaultViewport: null });
    try {
      const page = await browser.newPage();
      await page.goto(site.url('/cookies'));
      assert.match(await page.$eval('#cookies', (node) => node.textContent ?? ''), /fixture=1/);
    } finally {
      await browser.disconnect();
    }

    assert.equal((await fetch(session.stop, { method: 'DELETE' })).status, 200);
    await waitFor(() => server.services.browsers.list().length === 0, 30_000);
  });

  test('a live link made by the query language streams the page it was made for', TEST, async () => {
    const answer = await graph(
      `${server.http}/chromium/bql?token=${TOKEN}`,
      `mutation {
        goto(url: "${site.url('/form')}", waitUntil: load) { status }
        liveURL(timeout: 60000) { liveURL liveURLId targetId }
        reconnect(timeout: 60000) { browserWSEndpoint }
      }`,
    );
    assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
    const live = answer.data?.liveURL as { liveURL: string; liveURLId: string; targetId: string };
    assert.match(live.liveURL, new RegExp(`^${server.http}/live/`));
    assert.doesNotMatch(live.liveURL, new RegExp(TOKEN), 'a link meant for another person never carries the API token');

    const page = await fetch(live.liveURL);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    await page.arrayBuffer();

    const viewer = await Viewer.open(live.liveURL);
    try {
      const frame = await viewer.firstFrame();
      assert.ok(frame.length > 500, 'the viewer receives a picture of the page');
    } finally {
      viewer.socket.close();
    }

    const endpoint = String(answer.data?.reconnect?.browserWSEndpoint);
    const browser = await puppeteer.connect({
      browserWSEndpoint: `${endpoint}${endpoint.includes('?') ? '&' : '?'}token=${TOKEN}`,
      defaultViewport: null,
    });
    const pages = await browser.pages();
    assert.ok(
      pages.some((candidate) => candidate.url() === site.url('/form')),
      'the reconnected client sees the page the query opened',
    );
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0, 30_000);
  });

  test('a saved profile logs in REST, query-language and web-collection requests', TEST, async () => {
    const seed = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}` });
    try {
      const page = await seed.newPage();
      await page.goto(site.url('/cookies'));
      const session = await page.createCDPSession();
      const saved = (await session.send('Tabdock.saveProfile' as never, { name: 'shared-login' } as never)) as {
        name?: string;
      };
      assert.equal(saved.name, 'shared-login');
    } finally {
      await seed.close();
    }
    await waitFor(() => server.services.browsers.list().length === 0, 30_000);

    const content = await post('/chromium/content?profile=shared-login', { url: site.url('/cookies') });
    const html = await content.text();
    assert.equal(content.status, 200, html);
    assert.match(html, /<pre id="cookies">[^<]*fixture=1/);

    const answer = await graph(
      `${server.http}/chromium/bql?token=${TOKEN}&profile=shared-login`,
      `mutation { goto(url: "${site.url('/cookies')}", waitUntil: load) { status } text(selector: "#cookies") { text } }`,
    );
    assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
    assert.match(String(answer.data?.text?.text), /fixture=1/);

    // Web collection only uses the profile when it needs a browser, which `waitFor` forces.
    const collect = (query: string): Promise<{ strategy: string; rawText: string | null }> =>
      post(`/smart-scrape${query}`, {
        url: site.url('/cookies'),
        formats: ['rawText'],
        waitFor: 100,
        onlyMainContent: false,
      }).then((reply) => reply.json() as Promise<{ strategy: string; rawText: string | null }>);
    const collected = await collect('?profile=shared-login');
    assert.equal(collected.strategy, 'browser');
    assert.match(collected.rawText ?? '', /fixture=1/);

    const anonymous = await post('/chromium/content', { url: site.url('/cookies') });
    assert.doesNotMatch(await anonymous.text(), /<pre id="cookies">[^<]*fixture=1/, 'the control has no cookie');
    assert.doesNotMatch((await collect('')).rawText ?? '', /fixture=1/, 'nor does an anonymous collection');
  });

  test('every module appears in the generated API description', TEST, async () => {
    const reply = await fetch(`${server.http}/openapi.json?token=${TOKEN}`);
    assert.equal(reply.status, 200);
    const document = (await reply.json()) as { paths: Record<string, unknown>; 'x-websocket-routes': unknown[] };
    for (const path of [
      '/chromium/content',
      '/function',
      '/chromium/bql',
      '/session',
      '/profiles',
      '/smart-scrape',
      '/crawl',
      '/sessions',
    ]) {
      assert.ok(path in document.paths, `${path} is described`);
    }
    assert.ok(document['x-websocket-routes'].length >= 5);
  });
});
