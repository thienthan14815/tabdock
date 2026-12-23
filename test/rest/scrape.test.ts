import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectStatus, expectTextError, jsonOf, post, restPaths } from './helpers.ts';

interface ScrapedElement {
  attributes: Array<{ name: string; value: string }>;
  height: number;
  html: string;
  left: number;
  text: string;
  top: number;
  width: number;
}

interface ScrapeReply {
  data: Array<{ selector: string; results: ScrapedElement[] }>;
  debug: {
    console: string[];
    cookies: Array<{ name: string; value: string }>;
    html: string | null;
    network: {
      inbound: Array<{ url: string; status: number; headers: Record<string, string> }>;
      outbound: Array<{ url: string; method: string; headers: Record<string, string> }>;
    };
    screenshot: string | null;
  };
}

describe('POST /scrape', { timeout: 180_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
  });

  after(() => closeAll(server, site));

  test('returns the documented shape at all four paths', async () => {
    for (const path of restPaths('scrape')) {
      const reply = await post(server, path, { url: site.url('/'), elements: [{ selector: '#title' }] });
      expectStatus(reply, 200);
      const { data, debug } = jsonOf<ScrapeReply>(reply);
      assert.equal(data.length, 1);
      assert.equal(data[0]?.selector, '#title');
      const [title] = data[0]?.results ?? [];
      assert.ok(title);
      assert.deepEqual(Object.keys(title).sort(), ['attributes', 'height', 'html', 'left', 'text', 'top', 'width']);
      assert.equal(title.text, 'Hello from the fixture');
      assert.equal(title.html, 'Hello from the fixture');
      assert.deepEqual(title.attributes, [{ name: 'id', value: 'title' }]);
      assert.ok(title.width > 0 && title.height > 0);
      // Nothing was asked for, so the debug object is present but empty.
      assert.deepEqual(debug, {
        console: [],
        cookies: [],
        html: null,
        network: { inbound: [], outbound: [] },
        screenshot: null,
      });
      assert.equal(reply.headers.get('x-response-code'), '200');
    }
  });

  test('returns every match of every selector, including elements that appear late', async () => {
    const reply = await post(server, '/scrape', {
      url: site.url('/'),
      elements: [{ selector: 'a' }, { selector: '#late', timeout: 10_000 }, { selector: 'img' }],
    });
    expectStatus(reply, 200);
    const { data } = jsonOf<ScrapeReply>(reply);
    assert.deepEqual(
      data.map((entry) => entry.selector),
      ['a', '#late', 'img'],
    );
    assert.equal(data[0]?.results.length, 3);
    assert.deepEqual(data[0]?.results[0]?.attributes, [
      { name: 'id', value: 'plain-link' },
      { name: 'href', value: '/plain' },
    ]);
    assert.equal(data[1]?.results[0]?.text, 'late content');
    assert.ok(data[2]?.results[0]?.attributes.some((attribute) => attribute.name === 'alt'));
  });

  test('a selector that matches nothing in time yields an empty list, not an error', async () => {
    const reply = await post(server, '/scrape', {
      url: site.url('/'),
      elements: [{ selector: '#title' }, { selector: '#absent', timeout: 400 }],
    });
    expectStatus(reply, 200);
    const { data } = jsonOf<ScrapeReply>(reply);
    assert.equal(data[0]?.results.length, 1);
    assert.deepEqual(data[1], { results: [], selector: '#absent' });
  });

  test('fills in the debug parts that were requested', async () => {
    const reply = await post(server, '/scrape', {
      url: site.url('/console'),
      cookies: [{ name: 'probe', value: 'yes' }],
      elements: [{ selector: 'title' }],
      debugOpts: { console: true, cookies: true, html: true, network: true, screenshot: true },
    });
    expectStatus(reply, 200);
    const { debug } = jsonOf<ScrapeReply>(reply);
    assert.ok(debug.console.includes('fixture log') && debug.console.includes('fixture error'));
    assert.ok(debug.cookies.some((cookie) => cookie.name === 'probe' && cookie.value === 'yes'));
    assert.match(debug.html ?? '', /<title>Console<\/title>/);
    assert.ok(debug.network.outbound.some((entry) => entry.url === site.url('/console') && entry.method === 'GET'));
    assert.ok(debug.network.inbound.some((entry) => entry.url === site.url('/console') && entry.status === 200));
    assert.deepEqual(Buffer.from(debug.screenshot ?? '', 'base64').subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
  });

  test('refuses a missing element list and an invalid selector', async () => {
    expectTextError(await post(server, '/scrape', { url: site.url('/') }), 400, /elements/);
    expectTextError(
      await post(server, '/scrape', { url: site.url('/'), elements: [{ selector: 'p[' }] }),
      400,
      /selector/,
    );
  });
});
