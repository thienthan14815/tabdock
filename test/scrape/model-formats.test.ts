import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { HttpError } from '../../src/errors.ts';
import { MAX_MODEL_INPUT_CHARS } from '../../src/llm/index.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import {
  assertJsonError,
  call,
  closeAll,
  FakeLanguageModel,
  pathOf,
  scriptRenderedPage,
  untilCancelled,
  waitForJob,
  type JobStarted,
  type JobState,
} from './support.ts';

interface ScrapeAnswer {
  ok: boolean;
  statusCode: number | null;
  content: unknown;
  markdown: string | null;
  rawText: string | null;
  links: string[] | null;
  strategy: string;
  message: string | null;
  failureReason: string | null;
  json: unknown;
  summary: string | null;
  warning: string | null;
}

interface StoredPage {
  url: string;
  markdown?: string;
  screenshot?: string;
  json?: unknown;
  summary?: string | null;
  warning: string | null;
}

interface Notification {
  type: string;
  id: string;
  data: { contentUrl?: string };
}

const PRODUCT_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' }, sections: { type: 'array', items: { type: 'string' } } },
  required: ['title'],
};

function addPages(site: FixtureSite): void {
  site.route('/app', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(scriptRenderedPage('Rendered App', 'This text was written by a script.'));
  });
  site.route('/blank', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(' \n \n');
  });
  site.route('/long', (_req, res, url) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('a'.repeat(Number(url.searchParams.get('chars'))));
  });
}

describe('language-model formats of POST /smart-scrape', () => {
  let server: TestServer;
  let site: FixtureSite;
  const model = new FakeLanguageModel();

  before(async () => {
    site = await startFixtureSite();
    addPages(site);
    server = await startTestServer();
  });

  beforeEach(() => {
    model.reset();
    server.services.llm = model;
  });

  after(async () => {
    await closeAll(server, site);
  });

  const scrape = (body: unknown, query = '') => call<ScrapeAnswer>(server, 'POST', `/smart-scrape${query}`, body);

  test('extracts data for a schema from the main text of the page, not from its HTML', async () => {
    model.extraction = () => ({ title: 'An Article About Harbours', sections: ['Tides'] });
    const { status, body } = await scrape({
      url: site.url('/article'),
      formats: ['json'],
      jsonOptions: { schema: PRODUCT_SCHEMA },
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.json, { title: 'An Article About Harbours', sections: ['Tides'] });
    assert.equal(body.summary, null);
    assert.equal(body.warning, null);
    // The text the model read is not part of the answer unless it was asked for.
    assert.equal(body.markdown, null);
    assert.equal(body.content, null);

    assert.equal(model.calls.length, 1);
    const [request] = model.calls;
    assert.equal(request?.kind, 'extract');
    assert.deepEqual(request?.schema, PRODUCT_SCHEMA);
    assert.equal(request?.prompt, null);
    assert.equal(request?.sourceUrl, site.url('/article'));
    assert.match(request?.content ?? '', /^# An Article About Harbours/);
    assert.match(request?.content ?? '', /## Tides/);
    assert.doesNotMatch(request?.content ?? '', /<h1|<article|<p>|<\/|Footer text/);
    assert.ok(request?.signal instanceof AbortSignal);
  });

  test('extracts with only an instruction, and treats an empty schema as none', async () => {
    const prompted = await scrape({
      url: site.url('/article'),
      formats: ['json'],
      jsonOptions: { prompt: 'List the headings of the page.' },
    });
    assert.deepEqual(prompted.body.json, { title: 'A fake title' });
    assert.deepEqual([model.calls[0]?.schema, model.calls[0]?.prompt], [null, 'List the headings of the page.']);

    const both = await scrape({
      url: site.url('/article'),
      formats: ['json'],
      jsonOptions: { schema: {}, prompt: 'Name the author.' },
    });
    assert.equal(both.body.warning, null);
    assert.deepEqual([model.calls[1]?.schema, model.calls[1]?.prompt], [null, 'Name the author.']);

    // A caller's schema may ask for a list.
    model.extraction = () => ['Tides'];
    const list = await scrape({
      url: site.url('/article'),
      formats: ['json'],
      jsonOptions: { schema: { type: 'array', items: { type: 'string' } } },
    });
    assert.deepEqual(list.body.json, ['Tides']);
    assert.equal(list.body.warning, null);
  });

  test('summarises a page', async () => {
    const { body } = await scrape({ url: site.url('/article'), formats: ['summary'] });
    assert.equal(body.ok, true);
    assert.equal(body.summary, 'A fake summary.');
    assert.equal(body.json, null);
    assert.equal(body.warning, null);
    assert.equal(model.calls.length, 1);
    assert.deepEqual(
      [model.calls[0]?.kind, model.calls[0]?.prompt, model.calls[0]?.sourceUrl],
      ['summarize', null, site.url('/article')],
    );
  });

  test('produces both next to other formats, from exactly the text of the markdown format', async () => {
    model.extraction = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { title: 'Harbours' };
    };
    const { body } = await scrape({
      url: site.url('/article'),
      formats: ['markdown', 'links', 'json', 'summary'],
      jsonOptions: { prompt: 'Find the title.' },
      onlyMainContent: false,
    });
    assert.equal(body.ok, true);
    assert.deepEqual(body.json, { title: 'Harbours' });
    assert.equal(body.summary, 'A fake summary.');
    assert.equal(body.warning, null);
    assert.deepEqual(body.links, [site.url('/'), site.url('/page/2')]);
    assert.match(body.markdown ?? '', /Footer text/);

    assert.deepEqual(model.calls.map((request) => request.kind).sort(), ['extract', 'summarize']);
    for (const request of model.calls) assert.equal(request.content, body.markdown);
    // A caller is waiting, so the two questions are asked at the same time.
    assert.equal(model.mostOpen, 2);
  });

  test('gives the model the address the text finally came from', async () => {
    await scrape({ url: site.url('/redirect?to=/article'), formats: ['summary'] });
    assert.equal(model.calls[0]?.sourceUrl, site.url('/article'));
  });

  test('asks the model after the browser of a script-rendered page is closed', async () => {
    let browsersOpen = -1;
    model.summary = () => {
      browsersOpen = server.services.browsers.list().length;
      return 'Written by a script.';
    };
    const { body } = await scrape({ url: site.url('/app'), formats: ['summary', 'rawText'] });
    assert.equal(body.strategy, 'browser');
    assert.equal(body.summary, 'Written by a script.');
    assert.match(model.calls[0]?.content ?? '', /This text was written by a script\./);
    assert.doesNotMatch(model.calls[0]?.content ?? '', /<script|getElementById/);
    assert.equal(browsersOpen, 0);
  });

  test('keeps the page when the model declines, fails or is given too much', async () => {
    const failures: Array<[number, string]> = [
      [422, 'The language model declined to process this page.'],
      [502, 'The language model provider could not be reached.'],
      [413, 'The page text does not fit in the language model.'],
    ];
    for (const [status, message] of failures) {
      model.reset();
      model.extraction = () => {
        throw new HttpError(status, message);
      };
      const { status: answered, body } = await scrape({
        url: site.url('/article'),
        formats: ['markdown', 'json', 'summary'],
        jsonOptions: { schema: PRODUCT_SCHEMA },
      });
      assert.equal(answered, 200);
      assert.equal(body.ok, true);
      assert.equal(body.failureReason, null);
      assert.equal(body.json, null);
      assert.equal(body.summary, 'A fake summary.');
      assert.match(body.markdown ?? '', /## Tides/);
      assert.equal(body.warning, `The "json" format could not be produced: ${message}`);
    }

    model.reset();
    model.summary = () => {
      throw new HttpError(503, 'The language model provider is rate limiting this server. Try again later.');
    };
    const summary = await scrape({ url: site.url('/article'), formats: ['summary'] });
    assert.equal(summary.body.ok, true);
    assert.equal(summary.body.summary, null);
    assert.match(summary.body.warning ?? '', /^The "summary" format could not be produced: .*rate limiting/);
  });

  test('reports an answer it cannot use, and hides the details of an unexpected failure', async () => {
    model.extraction = () => 'just some words';
    model.summary = () => '   ';
    const unusable = await scrape({
      url: site.url('/article'),
      formats: ['json', 'summary'],
      jsonOptions: { prompt: 'Find the title.' },
    });
    assert.equal(unusable.body.ok, true);
    assert.equal(unusable.body.json, null);
    assert.equal(unusable.body.summary, null);
    assert.equal(
      unusable.body.warning,
      'The "json" format could not be produced because the language model did not answer with a JSON object or array. ' +
        'The "summary" format could not be produced because the language model returned no text.',
    );

    model.summary = () => {
      throw new TypeError('socket hang up at 10.0.0.7:443 with key sk-secret');
    };
    const broken = await scrape({ url: site.url('/article'), formats: ['summary'] });
    assert.equal(broken.body.ok, true);
    assert.equal(broken.body.warning, 'The "summary" format could not be produced because of an internal error.');
  });

  test('does not ask the model about a page without text or with more text than it is given', async () => {
    const blank = await scrape({
      url: site.url('/blank'),
      formats: ['json', 'summary'],
      jsonOptions: { prompt: 'Find the title.' },
    });
    assert.equal(blank.body.ok, true);
    assert.deepEqual([blank.body.json, blank.body.summary], [null, null]);
    assert.equal(blank.body.warning, 'The "json" and "summary" formats were skipped because the page has no text.');

    const tooLong = await scrape({
      url: site.url(`/long?chars=${MAX_MODEL_INPUT_CHARS + 1}`),
      formats: ['summary'],
    });
    assert.equal(tooLong.body.ok, true);
    assert.equal(tooLong.body.summary, null);
    assert.match(
      tooLong.body.warning ?? '',
      new RegExp(
        `^The "summary" format was skipped because the page text is longer than ${MAX_MODEL_INPUT_CHARS} characters`,
      ),
    );
    assert.equal(model.calls.length, 0);

    // The longest text that is still accepted arrives whole.
    const longest = await scrape({ url: site.url(`/long?chars=${MAX_MODEL_INPUT_CHARS}`), formats: ['summary'] });
    assert.equal(longest.body.summary, 'A fake summary.');
    assert.equal(model.calls[0]?.content.length, MAX_MODEL_INPUT_CHARS);
  });

  test('does not ask the model about a page that could not be collected', async () => {
    for (const path of ['/status/404', '/status/500', '/pixel.png']) {
      const { status, body } = await scrape({
        url: site.url(path),
        formats: ['markdown', 'json', 'summary'],
        jsonOptions: { schema: PRODUCT_SCHEMA },
      });
      assert.equal(status, 200);
      assert.equal(body.ok, false, path);
      assert.deepEqual([body.json, body.summary, body.warning], [null, null, null], path);
    }
    assert.equal(model.calls.length, 0);
  });

  test('stops waiting for the model when the time limit of the request is near', async () => {
    model.extraction = untilCancelled;
    const startedAt = Date.now();
    const { status, body } = await scrape(
      { url: site.url('/article'), formats: ['markdown', 'json'], jsonOptions: { schema: PRODUCT_SCHEMA } },
      '?timeout=8000',
    );
    const elapsed = Date.now() - startedAt;
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.match(body.markdown ?? '', /## Tides/);
    assert.equal(body.json, null);
    assert.equal(
      body.warning,
      'The "json" format could not be produced because the language model did not answer within the time limit.',
    );
    assert.equal(model.calls.length, 1);
    assert.equal(model.calls[0]?.signal?.aborted, true);
    assert.ok(elapsed >= 3000 && elapsed < 8000, `answered after ${elapsed} ms`);

    // With too little time for an answer, the model is not asked at all.
    model.reset();
    const hurried = await scrape({ url: site.url('/article'), formats: ['summary'] }, '?timeout=2000');
    assert.equal(hurried.status, 200);
    assert.equal(hurried.body.ok, true);
    assert.equal(hurried.body.summary, null);
    assert.equal(
      hurried.body.warning,
      'The "summary" format was skipped because too little of the time limit was left to ask the language model.',
    );
    assert.equal(model.calls.length, 0);
  });

  test('cancels the model call when the caller hangs up', async () => {
    model.summary = untilCancelled;
    const caller = new AbortController();
    const pending = fetch(`${server.http}/smart-scrape`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: site.url('/article'), formats: ['summary'] }),
      signal: caller.signal,
    });
    await waitFor(() => model.calls.length === 1);
    assert.equal(model.calls[0]?.signal?.aborted, false);
    caller.abort();
    await assert.rejects(pending);
    await waitFor(() => model.calls[0]?.signal?.aborted === true);
    await waitFor(() => server.services.limiter.running === 0);
  });

  test('refuses jsonOptions that do not fit the request', async () => {
    const url = site.url('/article');
    const roomForSchema = 20_000 - JSON.stringify({ type: 'object', description: '' }).length;
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [
        { formats: ['markdown'], jsonOptions: { prompt: 'x' } },
        /"jsonOptions" is only valid when "formats" contains "json"/,
      ],
      [{ jsonOptions: { schema: PRODUCT_SCHEMA } }, /"jsonOptions" is only valid when "formats" contains "json"/],
      [{ formats: ['json'] }, /The "json" format needs "jsonOptions" with a "schema", a "prompt", or both/],
      [{ formats: ['json'], jsonOptions: {} }, /needs "jsonOptions" with a "schema", a "prompt", or both/],
      [{ formats: ['json'], jsonOptions: { schema: {} } }, /needs "jsonOptions" with a "schema", a "prompt", or both/],
      [{ formats: ['json'], jsonOptions: { prompt: ' \n ' } }, /"jsonOptions.prompt" must not be blank/],
      [{ formats: ['json'], jsonOptions: { prompt: 'x'.repeat(10_001) } }, /jsonOptions\.prompt .*10000 characters/],
      [
        { formats: ['json'], jsonOptions: { schema: { type: 'object', description: 'x'.repeat(roomForSchema + 1) } } },
        /"jsonOptions.schema" is longer than 20000 characters/,
      ],
      [{ formats: ['json'], jsonOptions: { schema: 'title' } }, /jsonOptions\.schema must be object/],
      [{ formats: ['json'], jsonOptions: { prompt: 'x', model: 'big' } }, /unknown property "model"/],
    ];
    for (const [body, message] of cases) assertJsonError(await scrape({ url, ...body }), 400, message);
    assert.equal(model.calls.length, 0);

    // Exactly at the limits is fine.
    const atLimits = await scrape({
      url,
      formats: ['json'],
      jsonOptions: {
        schema: { type: 'object', description: 'x'.repeat(roomForSchema) },
        prompt: 'x'.repeat(10_000),
      },
    });
    assert.equal(atLimits.status, 200);
    assert.deepEqual(atLimits.body.json, { title: 'A fake title' });
  });

  test('refuses the formats on every route that offers them when no provider is configured', async () => {
    server.services.llm = null;
    const url = site.url('/article');
    const jsonOptions = { prompt: 'Find the title.' };
    const requests: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        '/smart-scrape',
        { url, formats: ['markdown', 'json'], jsonOptions },
        /^The "json" format needs a language model/,
      ],
      ['/smart-scrape', { url, formats: ['summary'] }, /^The "summary" format needs a language model/],
      [
        '/smart-scrape',
        { url, formats: ['json', 'summary'], jsonOptions },
        /^The "json" and "summary" formats need a language model/,
      ],
      // The missing provider is reported before anything about the shape of jsonOptions.
      ['/smart-scrape', { url, formats: ['json'] }, /^The "json" format needs a language model/],
      ['/batch-scrape', { urls: [url], formats: ['json'], jsonOptions }, /^The "json" format needs a language model/],
      [
        '/batch-scrape',
        { urls: [url], formats: ['markdown', 'summary'] },
        /^The "summary" format needs a language model/,
      ],
      [
        '/batch-scrape',
        { urls: [url], formats: ['json', 'summary'], jsonOptions },
        /^The "json" and "summary" formats need a language model/,
      ],
    ];
    for (const [path, body, message] of requests) {
      const refusal = assertJsonError(await call(server, 'POST', path, body), 400, message);
      assert.match(refusal.error, /none is configured on this server/);
      assert.match(refusal.error, /LLM_PROVIDER=anthropic and LLM_API_KEY/);
      assert.match(refusal.error, /out of "formats" and process the page text yourself/);
    }
    assert.equal(model.calls.length, 0);
  });

  test('offers the formats only where the interface has them, and says what they need', async () => {
    const url = site.url('/article');
    assertJsonError(
      await call(server, 'POST', '/crawl', { url, scrapeOptions: { formats: ['markdown', 'summary'] } }),
      400,
      /scrapeOptions\.formats\.1 must be one of "markdown", "html", "rawText"\./,
    );
    assertJsonError(
      await call(server, 'POST', '/crawl', { url, scrapeOptions: { jsonOptions: { prompt: 'x' } } }),
      400,
      /unknown property "jsonOptions"/,
    );
    const notes = new Map(server.services.routes.listHttp().map((route) => [route.id, route.notes ?? '']));
    for (const id of ['scrape.smart-scrape', 'scrape.batch-scrape']) {
      const note = notes.get(id) ?? '';
      assert.match(note, /json .* and summary need a language model that the operator has configured/, id);
      assert.match(note, /refused with 400/, id);
      assert.match(note, /the text of the page, .* are sent to that provider/, id);
      assert.match(note, /the field is null and warning says why/, id);
    }
    for (const id of ['scrape.crawl', 'scrape.search', 'scrape.map']) {
      assert.doesNotMatch(notes.get(id) ?? '', /language model/, id);
    }
    assert.equal(model.calls.length, 0);
  });
});

describe('language-model formats of batch jobs', () => {
  let server: TestServer;
  let site: FixtureSite;
  const model = new FakeLanguageModel();
  const notifications: Notification[] = [];

  before(async () => {
    site = await startFixtureSite();
    addPages(site);
    site.route('/hook', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      notifications.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Notification);
      res.writeHead(200);
      res.end('ok');
    });
    server = await startTestServer();
  });

  beforeEach(() => {
    model.reset();
    server.services.llm = model;
  });

  after(async () => {
    await closeAll(server, site);
  });

  const start = async (body: Record<string, unknown>): Promise<string> => {
    const answer = await call<JobStarted>(server, 'POST', '/batch-scrape', body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body.id;
  };
  const stored = async (contentUrl: string | null | undefined): Promise<StoredPage> => {
    const answer = await call<StoredPage>(server, 'GET', pathOf(contentUrl ?? ''));
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };

  test('stores json and summary with each page, and holds no browser while the model answers', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    model.extraction = async (request) => {
      await gate;
      return { address: request.sourceUrl };
    };
    const urls = [site.url('/article'), site.url('/app')];
    const id = await start({
      urls,
      // A screenshot needs a browser for every page.
      formats: ['markdown', 'screenshot', 'json', 'summary'],
      jsonOptions: { schema: { type: 'object', properties: { address: { type: 'string' } } } },
      webhook: { url: site.url('/hook'), events: ['page'] },
    });

    try {
      // Both pages have been read and are now waiting for the model's first answer.
      await waitFor(() => model.calls.length === 2, 60_000);
      assert.equal(server.services.browsers.list().length, 0);
      assert.equal(server.services.limiter.running, 0);
      assert.equal(server.services.limiter.waiting, 0);
      const waiting = await call<JobState>(server, 'GET', `/batch-scrape/${id}`);
      assert.equal(waiting.body.status, 'in-progress');
      assert.deepEqual(
        waiting.body.data.map((page) => page.status),
        ['in-progress', 'in-progress'],
      );
    } finally {
      release();
    }

    const state = await waitForJob(server, `/batch-scrape/${id}`);
    assert.equal(state.status, 'completed');
    assert.deepEqual([state.total, state.completed, state.failed], [2, 2, 0]);
    for (const [index, url] of urls.entries()) {
      const page = await stored(state.data[index]?.contentUrl);
      assert.deepEqual(page.json, { address: url });
      assert.equal(page.summary, 'A fake summary.');
      assert.equal(page.warning, null);
      assert.ok((page.screenshot ?? '').length > 100);
      const asked = model.calls.filter((request) => request.sourceUrl === url);
      assert.deepEqual(asked.map((request) => request.kind).sort(), ['extract', 'summarize']);
      for (const request of asked) assert.equal(request.content, page.markdown);
    }
    // A job asks one question per page at a time.
    assert.equal(model.mostOpen, 2);

    // A page notification leads to the same stored result.
    await waitFor(() => notifications.length === 2, 20_000);
    for (const notification of notifications) {
      assert.equal(notification.type, 'batch_scrape.page');
      assert.equal(typeof (await stored(notification.data.contentUrl)).summary, 'string');
    }
  });

  test('never has more model calls open than pages in progress', async () => {
    const pause = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    };
    model.extraction = async () => {
      await pause();
      return { ok: true };
    };
    model.summary = async () => {
      await pause();
      return 'Short.';
    };
    const id = await start({
      urls: [1, 2, 3, 4, 5, 6, 7].map((n) => site.url(`/article?copy=${n}`)),
      formats: ['json', 'summary'],
      jsonOptions: { prompt: 'Anything.' },
    });
    const state = await waitForJob(server, `/batch-scrape/${id}`);
    assert.deepEqual([state.status, state.completed], ['completed', 7]);
    assert.equal(model.calls.length, 14);
    assert.ok(model.mostOpen >= 2 && model.mostOpen <= 4, `${model.mostOpen} calls were open at once`);

    // Only what was asked for is stored.
    const page = await stored(state.data[0]?.contentUrl);
    assert.deepEqual(page.json, { ok: true });
    assert.equal(page.summary, 'Short.');
    assert.equal(page.markdown, undefined);
  });

  test('completes a page whose model call fails, and asks nothing about pages that failed', async () => {
    model.extraction = () => {
      throw new HttpError(422, 'The language model declined to process this page.');
    };
    const id = await start({
      urls: [site.url('/article'), site.url('/status/404'), site.url('/blank')],
      formats: ['markdown', 'json', 'summary'],
      jsonOptions: { schema: PRODUCT_SCHEMA },
    });
    const state = await waitForJob(server, `/batch-scrape/${id}`);
    assert.equal(state.status, 'completed');
    assert.deepEqual(
      state.data.map((page) => page.status),
      ['completed', 'failed', 'completed'],
    );

    const article = await stored(state.data[0]?.contentUrl);
    assert.equal(article.json, null);
    assert.equal(article.summary, 'A fake summary.');
    assert.equal(
      article.warning,
      'The "json" format could not be produced: The language model declined to process this page.',
    );
    const blank = await stored(state.data[2]?.contentUrl);
    assert.deepEqual([blank.json, blank.summary], [null, null]);
    assert.equal(blank.warning, 'The "json" and "summary" formats were skipped because the page has no text.');

    assert.equal(model.calls.length, 2);
    for (const request of model.calls) assert.equal(request.sourceUrl, site.url('/article'));
  });

  test('cancelling a job cancels the model call it is waiting for', async () => {
    model.summary = untilCancelled;
    const id = await start({ urls: [site.url('/article')], formats: ['summary'] });
    await waitFor(() => model.calls.length === 1, 30_000);
    assert.equal(model.calls[0]?.signal?.aborted, false);

    const cancelled = await call<{ status: string }>(server, 'DELETE', `/batch-scrape/${id}`);
    assert.equal(cancelled.status, 200);
    assert.equal(model.calls[0]?.signal?.aborted, true);
    const state = await waitForJob(server, `/batch-scrape/${id}`);
    assert.equal(state.status, 'cancelled');
    assert.deepEqual(
      state.data.map((page) => [page.status, page.contentUrl]),
      [['cancelled', null]],
    );
    assert.equal(model.open, 0);
  });
});

describe('language-model calls and server shutdown', () => {
  let server: TestServer;
  let site: FixtureSite;
  const model = new FakeLanguageModel();

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer();
    server.services.llm = model;
  });

  after(async () => {
    await closeAll(server, site);
  });

  test('stopping the server cancels the model call of a running job', async () => {
    model.extraction = untilCancelled;
    const started = await call<JobStarted>(server, 'POST', '/batch-scrape', {
      urls: [site.url('/article')],
      formats: ['json'],
      jsonOptions: { prompt: 'Find the title.' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    await waitFor(() => model.calls.length === 1, 30_000);

    const stoppingAt = Date.now();
    await server.app.close();
    assert.ok(Date.now() - stoppingAt < 10_000, 'shutdown does not wait for the model');
    assert.equal(model.calls[0]?.signal?.aborted, true);
    assert.equal(model.open, 0);
  });
});
