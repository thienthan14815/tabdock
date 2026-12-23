import assert from 'node:assert/strict';
import type { TestServer } from '../helpers/server.ts';

export interface ReplyError {
  message: string;
  path?: Array<string | number>;
  locations?: Array<{ line: number; column: number }>;
  extensions?: Record<string, unknown>;
}

export interface Reply {
  status: number;
  contentType: string;
  /** The raw response text. */
  text: string;
  /** The parsed body, or null when it is not JSON. */
  body: unknown;
  data: unknown;
  errors: ReplyError[];
}

export interface PostOptions {
  variables?: unknown;
  operationName?: string;
  /** Request path, without a query string. Defaults to `/chromium/bql`. */
  path?: string;
  params?: Record<string, string>;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Reads a nested value without the caller having to describe the shape of the reply. */
export function at(root: unknown, ...keys: Array<string | number>): unknown {
  let value = root;
  for (const key of keys) {
    if (typeof value !== 'object' || value === null) return undefined;
    value = (value as Record<string | number, unknown>)[key];
  }
  return value;
}

export function text(root: unknown, ...keys: Array<string | number>): string {
  const value = at(root, ...keys);
  assert.equal(typeof value, 'string', `expected a string at ${keys.join('.')}, got ${JSON.stringify(value)}`);
  return value as string;
}

export function list(root: unknown, ...keys: Array<string | number>): unknown[] {
  const value = at(root, ...keys);
  assert.ok(Array.isArray(value), `expected a list at ${keys.join('.')}, got ${JSON.stringify(value)}`);
  return value as unknown[];
}

/** Sends any body to a query-language route. */
export async function postRaw(server: TestServer, body: string, options: PostOptions = {}): Promise<Reply> {
  const query = new URLSearchParams(options.params ?? {}).toString();
  const response = await fetch(`${server.http}${options.path ?? '/chromium/bql'}${query ? `?${query}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(120_000),
  });
  const raw = await response.text();
  const parsed = parse(raw);
  const errors = at(parsed, 'errors');
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    text: raw,
    body: parsed,
    data: at(parsed, 'data') ?? null,
    errors: Array.isArray(errors) ? (errors as ReplyError[]) : [],
  };
}

/** Sends a document to a query-language route. */
export function post(server: TestServer, query: string, options: PostOptions = {}): Promise<Reply> {
  const body: Record<string, unknown> = { query };
  if (options.variables !== undefined) body.variables = options.variables;
  if (options.operationName !== undefined) body.operationName = options.operationName;
  return postRaw(server, JSON.stringify(body), options);
}

/** Sends a document that is expected to run, and returns the reply after checking that it did. */
export async function run(server: TestServer, query: string, options: PostOptions = {}): Promise<Reply> {
  const reply = await post(server, query, options);
  assert.equal(reply.status, 200, reply.text.slice(0, 600));
  assert.match(reply.contentType, /^application\/json/);
  return reply;
}

/** The error reported for the step at `path`, which must exist. */
export function errorAt(reply: Reply, ...path: Array<string | number>): ReplyError {
  const found = reply.errors.find((error) => JSON.stringify(error.path) === JSON.stringify(path));
  assert.ok(found, `expected an error at ${path.join('.')}; got ${JSON.stringify(reply.errors)}`);
  return found;
}

/** Fails with the reported errors when a document that should have run cleanly did not. */
export function assertNoErrors(reply: Reply): void {
  assert.deepEqual(reply.errors, [], 'the document reported errors');
}
