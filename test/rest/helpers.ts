import assert from 'node:assert/strict';
import type { FixtureSite } from '../helpers/fixture-site.ts';
import { waitFor, type TestServer } from '../helpers/server.ts';

export interface Reply {
  status: number;
  headers: Headers;
  /** Content type without its parameters, lower-cased. */
  type: string;
  bytes: Buffer;
  text: string;
}

/** The four addresses every REST operation is served at. */
export function restPaths(name: string): string[] {
  return [`/${name}`, `/chromium/${name}`, `/chrome/${name}`, `/edge/${name}`];
}

async function read(response: Response): Promise<Reply> {
  const bytes = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    headers: response.headers,
    type: (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '',
    bytes,
    text: bytes.toString('utf8'),
  };
}

/** Posts a JSON body, or a raw body when `contentType` is given. */
export async function post(server: TestServer, path: string, body: unknown, contentType?: string): Promise<Reply> {
  const response = await fetch(`${server.http}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': contentType ?? 'application/json' },
    body: contentType === undefined ? JSON.stringify(body) : String(body),
  });
  return read(response);
}

export async function get(server: TestServer, path: string): Promise<Reply> {
  return read(await fetch(`${server.http}${path}`));
}

/** Fails with the response body in the message, which is what explains an unexpected status. */
export function expectStatus(reply: Reply, status: number): void {
  assert.equal(reply.status, status, `expected ${status}, got ${reply.status}: ${reply.text.slice(0, 500)}`);
}

export function expectTextError(reply: Reply, status: number, pattern?: RegExp): void {
  expectStatus(reply, status);
  assert.equal(reply.type, 'text/plain');
  if (pattern) assert.match(reply.text, pattern);
}

export function jsonOf<T>(reply: Reply): T {
  assert.equal(reply.type, 'application/json');
  return JSON.parse(reply.text) as T;
}

/** Paths of the requests the fixture site received from index `from` on. */
export function pathsSince(requests: Array<{ path: string }>, from: number): string[] {
  return requests.slice(from).map((request) => request.path);
}

/** Closes both; the site is closed even when the server's leak check fails, so the run can still end. */
export async function closeAll(server: TestServer | undefined, site?: FixtureSite): Promise<void> {
  try {
    await server?.close();
  } finally {
    await site?.close();
  }
}

/** An answer is sent before its browser is torn down, so "no browser left" is something to wait for. */
export async function expectBrowsersGone(server: TestServer): Promise<void> {
  await waitFor(() => server.services.browsers.list().length === 0, 20_000);
}
