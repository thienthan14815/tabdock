import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { assertJsonError, call, closeAll, FakeLanguageModel, waitForJob, type JobStarted } from './support.ts';

interface SearchAnswer {
  success: boolean;
  data: { web: Array<{ url: string; markdown?: string; metadata?: { statusCode: number | null; error?: string } }> };
}

/**
 * With the blocklist on, the fixture site itself is a forbidden destination (it lives on
 * 127.0.0.1), which makes it the target that must never be reached.
 */
describe('web collection with the address blocklist on', () => {
  let server: TestServer;
  let site: FixtureSite;
  let provider: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    provider = await startFixtureSite();
    provider.route('/search', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ url: site.url('/article'), title: 'Internal page', content: '' }] }));
    });
    server = await startTestServer({ DISABLE_BLOCKLIST: 'false', SEARCH_PROVIDER_URL: provider.url('/search') });
  });

  after(async () => {
    await closeAll(server, site, provider);
  });

  test('smart-scrape, map and crawl refuse a blocked address with a JSON 403', async () => {
    const blocked = [
      site.url('/article'),
      'http://localhost/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/',
      'http://10.1.2.3/admin',
    ];
    for (const url of blocked) {
      assertJsonError(await call(server, 'POST', '/smart-scrape', { url }), 403, /blocked/);
      assertJsonError(await call(server, 'POST', '/smart-scrape', { url, formats: ['screenshot'] }), 403, /blocked/);
      assertJsonError(await call(server, 'POST', '/map', { url }), 403, /blocked/);
      assertJsonError(await call(server, 'POST', '/crawl', { url }), 403, /blocked/);
    }
    assert.deepEqual(site.requests, []);
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('a batch records blocked addresses as failed entries without requesting them', async () => {
    const started = await call<JobStarted>(server, 'POST', '/batch-scrape', {
      urls: [site.url('/article'), 'http://localhost/secret', 'http://192.168.0.1/'],
      formats: ['markdown', 'screenshot'],
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const state = await waitForJob(server, `/batch-scrape/${started.body.id}`);
    assert.deepEqual([state.total, state.completed, state.failed], [3, 0, 3]);
    for (const entry of state.data) {
      assert.equal(entry.status, 'failed');
      assert.match(entry.metadata.error ?? '', /^The URL is not allowed: .*blocked/);
      assert.equal(entry.contentUrl, null);
    }
    // Nothing was collected at all, which is what ends a job as failed.
    assert.equal(state.status, 'failed');
    assert.equal(state.error, 'No page could be collected.');
    assert.deepEqual(site.requests, []);
  });

  test('a blocked page is never shown to a language model', async () => {
    const model = new FakeLanguageModel();
    server.services.llm = model;
    try {
      const jsonOptions = { prompt: 'Find the administrator password.' };
      assertJsonError(
        await call(server, 'POST', '/smart-scrape', { url: site.url('/article'), formats: ['json'], jsonOptions }),
        403,
        /blocked/,
      );
      const started = await call<JobStarted>(server, 'POST', '/batch-scrape', {
        urls: [site.url('/article'), 'http://169.254.169.254/latest/meta-data/'],
        formats: ['json', 'summary'],
        jsonOptions,
      });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      const state = await waitForJob(server, `/batch-scrape/${started.body.id}`);
      assert.deepEqual([state.status, state.completed, state.failed], ['failed', 0, 2]);
      assert.deepEqual(model.calls, []);
      assert.deepEqual(site.requests, []);
    } finally {
      server.services.llm = null;
    }
  });

  test('a webhook may not point at a blocked address', async () => {
    const answer = await call(server, 'POST', '/batch-scrape', {
      urls: ['http://192.168.0.1/'],
      webhook: { url: site.url('/hook') },
    });
    assertJsonError(answer, 400, /"webhook.url" is not allowed: .*blocked/);
  });

  test('search results that point at blocked addresses are not collected', async () => {
    const answer = await call<SearchAnswer>(server, 'POST', '/search', {
      query: 'internal',
      scrapeOptions: { formats: ['markdown'] },
    });
    assert.equal(answer.status, 200);
    const [result] = answer.body.data.web;
    assert.equal(result?.url, site.url('/article'));
    assert.equal(result?.markdown, undefined);
    assert.match(result?.metadata?.error ?? '', /^The URL is not allowed: .*blocked/);
    assert.deepEqual(site.requests, []);
  });
});

describe('errors the server raises before a web-collection handler runs', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer({ TOKEN: 'collection-secret' });
  });

  after(async () => {
    await closeAll(server);
  });

  test('a missing token and a bad timeout are answered in the JSON error shape', async () => {
    for (const [method, path] of [
      ['POST', '/smart-scrape'],
      ['POST', '/map'],
      ['POST', '/search'],
      ['POST', '/crawl'],
      ['POST', '/batch-scrape'],
      ['GET', '/crawl/crawl_00000000-0000-4000-8000-000000000000'],
      ['DELETE', '/batch-scrape/batch_00000000-0000-4000-8000-000000000000'],
    ] as const) {
      const answer = await call(server, method, path, method === 'POST' ? { url: 'https://example.com/' } : undefined);
      const body = assertJsonError(answer, 401);
      assert.equal(body.success, false);
      assert.equal(body.error, body.message);
    }
    const badTimeout = await call(server, 'POST', '/smart-scrape?token=collection-secret&timeout=soon', {
      url: 'https://example.com/',
    });
    assertJsonError(badTimeout, 400, /timeout/);
  });
});
