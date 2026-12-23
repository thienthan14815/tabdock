import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { loadConfig } from '../../src/config.ts';
import { HttpError } from '../../src/errors.ts';
import { AnthropicLanguageModel } from '../../src/llm/anthropic.ts';
import { createLanguageModel, MAX_MODEL_INPUT_CHARS } from '../../src/llm/index.ts';

interface SeenRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

type Reply =
  | { kind: 'text'; text: string; stopReason?: string }
  | { kind: 'error'; status: number; type: string; message: string }
  | { kind: 'hang' };

function sse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
}

/** A stand-in for the provider that speaks the documented streaming wire format. */
function streamOf(text: string, stopReason: string): string {
  const usage = { input_tokens: 12, output_tokens: 1 };
  return [
    sse('message_start', {
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
    ...(text === ''
      ? []
      : [
          sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
          sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(0, 5) } }),
          sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(5) } }),
          sse('content_block_stop', { index: 0 }),
        ]),
    sse('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 9 } }),
    sse('message_stop', {}),
  ].join('');
}

describe('language model provider', () => {
  let provider: Server;
  let baseUrl: string;
  let seen: SeenRequest[] = [];
  let reply: Reply = { kind: 'text', text: '{}' };

  before(async () => {
    provider = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> });
        if (reply.kind === 'hang') return;
        if (reply.kind === 'error') {
          // The header stops the SDK's own retries, which would only slow the test down.
          res.writeHead(reply.status, { 'content-type': 'application/json', 'x-should-retry': 'false' });
          res.end(JSON.stringify({ type: 'error', error: { type: reply.type, message: reply.message } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(streamOf(reply.text, reply.stopReason ?? 'end_turn'));
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });

  after(async () => {
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  });

  beforeEach(() => {
    seen = [];
    reply = { kind: 'text', text: '{}' };
  });

  const model = (overrides: Partial<ConstructorParameters<typeof AnthropicLanguageModel>[0]> = {}) =>
    new AnthropicLanguageModel({
      apiKey: 'sk-test-secret',
      model: null,
      baseUrl,
      refusalFallback: true,
      ...overrides,
    });

  const httpError = async (promise: Promise<unknown>): Promise<HttpError> => {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof HttpError, `expected an HttpError, got ${String(error)}`);
      return error;
    }
    throw new Error('expected the call to fail');
  };

  test('configuration decides whether a provider exists', () => {
    const none = loadConfig({});
    assert.equal(createLanguageModel(none.providers), null);

    const implied = loadConfig({ LLM_API_KEY: 'k' });
    assert.equal(implied.providers.llmProvider, 'anthropic');
    assert.equal(createLanguageModel(implied.providers)?.model, 'claude-opus-5-5');

    const explicit = loadConfig({
      LLM_PROVIDER: 'anthropic',
      LLM_MODEL: 'claude-haiku-5-5',
      LLM_REFUSAL_FALLBACK: 'false',
    });
    assert.equal(createLanguageModel(explicit.providers)?.model, 'claude-haiku-5-5');
    assert.equal(explicit.providers.llmRefusalFallback, false);

    assert.throws(() => loadConfig({ LLM_PROVIDER: 'something-else' }), /LLM_PROVIDER/);
    assert.throws(() => loadConfig({ LLM_BASE_URL: 'not a url' }), /LLM_BASE_URL/);
  });

  test('extract sends a provider-safe schema and validates the answer against the original', async () => {
    reply = { kind: 'text', text: '{"title":"Fixture","price":12.5}' };
    const schema = {
      type: 'object',
      properties: { title: { type: 'string', minLength: 1 }, price: { type: 'number', minimum: 0 } },
      required: ['title', 'price'],
    };
    const result = await model().extract({
      content: 'Fixture costs 12.5',
      sourceUrl: 'https://example.test/item',
      schema,
      prompt: 'Find the product.',
    });
    assert.deepEqual(result, { title: 'Fixture', price: 12.5 });

    const request = seen[0];
    assert.ok(request);
    assert.match(request.url, /^\/v1\/messages(\?|$)/);
    // Which header carries the key is the SDK's business and has changed between its versions.
    const credentials = [request.headers['x-api-key'], request.headers.authorization].map(String).join(' ');
    assert.match(credentials, /sk-test-secret/);
    assert.match(String(request.headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
    assert.equal(request.body.model, 'claude-opus-5-5');
    assert.equal(request.body.stream, true);
    assert.equal(request.body.fallbacks, 'default');
    const sent = (request.body.output_config as { format: { type: string; schema: Record<string, unknown> } }).format;
    assert.equal(sent.type, 'json_schema');
    assert.equal(sent.schema.additionalProperties, false);
    assert.doesNotMatch(JSON.stringify(sent.schema), /"minimum":|"minLength":/);
    // The caller's schema object is left as it was.
    assert.equal(schema.properties.price.minimum, 0);

    const [message] = request.body.messages as Array<{ role: string; content: string }>;
    assert.equal(message?.role, 'user');
    const tag = /<(page-[0-9a-f]{12})>\nFixture costs 12\.5\n<\/\1>/.exec(message?.content ?? '');
    assert.ok(tag, 'the page text is wrapped in a random tag');
    assert.match(message?.content ?? '', /https:\/\/example\.test\/item/);
    assert.match(message?.content ?? '', /Find the product\./);
    assert.match(String(request.body.system), /untrusted/);
  });

  test('an answer that breaks the original schema is refused', async () => {
    reply = { kind: 'text', text: '{"price":-4}' };
    const error = await httpError(
      model().extract({
        content: 'x',
        schema: { type: 'object', properties: { price: { type: 'number', minimum: 0 } }, required: ['price'] },
        prompt: null,
      }),
    );
    assert.equal(error.status, 502);
    assert.match(error.message, /does not match the schema/);
  });

  test('a non-object schema is wrapped for the provider and unwrapped for the caller', async () => {
    reply = { kind: 'text', text: '{"result":["a","b"]}' };
    const result = await model().extract({
      content: 'a and b',
      schema: { type: 'array', items: { type: 'string' } },
      prompt: null,
    });
    assert.deepEqual(result, ['a', 'b']);
    const sent = (seen[0]?.body.output_config as { format: { schema: { properties: Record<string, unknown> } } })
      .format;
    assert.deepEqual(Object.keys(sent.schema.properties), ['result']);
  });

  test('without a schema the instruction alone shapes the JSON, fenced or not', async () => {
    reply = { kind: 'text', text: '```json\n{"links": 3}\n```' };
    assert.deepEqual(await model().extract({ content: 'x', schema: null, prompt: 'Count the links.' }), { links: 3 });
    assert.equal(seen[0]?.body.output_config, undefined);

    reply = { kind: 'text', text: 'Sure! Here you go.' };
    const error = await httpError(model().extract({ content: 'x', schema: null, prompt: 'Count the links.' }));
    assert.equal(error.status, 502);
  });

  test('a schema whose regular expression runs away is stopped and blamed on the caller', async () => {
    reply = { kind: 'text', text: JSON.stringify({ code: `${'a'.repeat(64)}!` }) };
    const started = Date.now();
    const error = await httpError(
      model().extract({
        content: 'x',
        schema: { type: 'object', properties: { code: { type: 'string', pattern: '^(a+)+$' } }, required: ['code'] },
        prompt: null,
      }),
    );
    assert.equal(error.status, 400);
    assert.match(error.message, /took too long/);
    assert.ok(Date.now() - started < 10_000);
  });

  test('bad schemas are the caller’s mistake, not the provider’s', async () => {
    const invalid = await httpError(model().extract({ content: 'x', schema: { type: 'nonsense' }, prompt: null }));
    assert.equal(invalid.status, 400);
    const untyped = await httpError(
      model().extract({ content: 'x', schema: { type: 'object', properties: { a: {} } }, prompt: null }),
    );
    assert.equal(untyped.status, 400);
    assert.equal(seen.length, 0, 'nothing was sent to the provider');
  });

  test('summarize returns plain text and can run without the fallback beta', async () => {
    reply = { kind: 'text', text: '  A short summary.\n' };
    const summary = await model({ refusalFallback: false, model: 'claude-haiku-5-5' }).summarize({
      content: 'Long page',
      prompt: 'Two sentences.',
    });
    assert.equal(summary, 'A short summary.');
    const request = seen[0];
    assert.match(request?.url ?? '', /^\/v1\/messages(\?|$)/);
    assert.equal(request?.headers['anthropic-beta'], undefined);
    assert.equal(request?.body.fallbacks, undefined);
    assert.equal(request?.body.model, 'claude-haiku-5-5');
    assert.equal(request?.body.output_config, undefined);
  });

  test('stop reasons other than a finished answer become clear errors', async () => {
    reply = { kind: 'text', text: '', stopReason: 'refusal' };
    assert.equal((await httpError(model().summarize({ content: 'x', prompt: null }))).status, 422);
    reply = { kind: 'text', text: '{"a":', stopReason: 'max_tokens' };
    assert.equal((await httpError(model().summarize({ content: 'x', prompt: null }))).status, 502);
    reply = { kind: 'text', text: '', stopReason: 'end_turn' };
    assert.match((await httpError(model().summarize({ content: 'x', prompt: null }))).message, /empty answer/);
  });

  test('provider failures are translated without leaking the key', async () => {
    reply = { kind: 'error', status: 401, type: 'authentication_error', message: 'invalid x-api-key' };
    const auth = await httpError(model().summarize({ content: 'x', prompt: null }));
    assert.equal(auth.status, 502);
    assert.match(auth.message, /LLM_API_KEY/);
    assert.doesNotMatch(auth.message, /sk-test-secret/);

    reply = { kind: 'error', status: 429, type: 'rate_limit_error', message: 'slow down' };
    assert.equal((await httpError(model().summarize({ content: 'x', prompt: null }))).status, 503);

    reply = { kind: 'error', status: 400, type: 'invalid_request_error', message: 'prompt is too long' };
    const bad = await httpError(model().summarize({ content: 'x', prompt: null }));
    assert.equal(bad.status, 502);
    assert.match(bad.message, /prompt is too long/);

    reply = { kind: 'error', status: 529, type: 'overloaded_error', message: 'overloaded' };
    assert.equal((await httpError(model().summarize({ content: 'x', prompt: null }))).status, 502);
  });

  test('oversized input is refused instead of being cut', async () => {
    const error = await httpError(model().summarize({ content: 'x'.repeat(MAX_MODEL_INPUT_CHARS + 1), prompt: null }));
    assert.equal(error.status, 413);
    assert.equal(seen.length, 0);
  });

  test('cancelling the caller cancels the provider request', async () => {
    reply = { kind: 'hang' };
    const controller = new AbortController();
    const pending = model().summarize({ content: 'x', prompt: null, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await assert.rejects(pending, (error: Error) => error.name === 'AbortError');
  });
});
