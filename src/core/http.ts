import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { BadRequest, NotFound, PayloadTooLarge } from '../errors.ts';

export type Headers = Record<string, string | number>;

export function readBody(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;

    const finish = (error: Error | null): void => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      if (error) {
        // Keep draining so the response can still be written on this socket.
        req.resume();
        reject(error);
      } else {
        resolvePromise(Buffer.concat(chunks, size));
      }
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limitBytes) finish(new PayloadTooLarge(limitBytes));
      else chunks.push(chunk);
    };
    const onEnd = (): void => finish(null);
    const onError = (error: Error): void => finish(error);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export function parseJson(body: Buffer | string): unknown {
  const text = typeof body === 'string' ? body : body.toString('utf8');
  if (text.trim() === '') throw new BadRequest('The request body is empty; a JSON document is required.');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BadRequest(`The request body is not valid JSON: ${(error as Error).message}`);
  }
}

export function contentTypeOf(req: IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

export function sendBytes(
  res: ServerResponse,
  status: number,
  body: Uint8Array,
  contentType: string,
  headers: Headers = {},
): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { ...headers, 'Content-Type': contentType, 'Content-Length': body.byteLength });
  res.end(body);
}

export function sendText(res: ServerResponse, status: number, text: string, headers: Headers = {}): void {
  sendBytes(res, status, Buffer.from(text, 'utf8'), 'text/plain; charset=utf-8', headers);
}

export function sendJson(res: ServerResponse, status: number, value: unknown, headers: Headers = {}): void {
  sendBytes(res, status, Buffer.from(JSON.stringify(value), 'utf8'), 'application/json; charset=utf-8', headers);
}

export function sendEmpty(res: ServerResponse, status: number, headers: Headers = {}): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, headers);
  res.end();
}

const TRUE_VALUES = new Set(['true', '1', '']);
const FALSE_VALUES = new Set(['false', '0']);

/** Reads a boolean query parameter. A bare `?flag` counts as true. */
export function boolParam(query: URLSearchParams, name: string): boolean | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  const normalized = value.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  throw new BadRequest(`Query parameter "${name}" must be true or false.`);
}

export function numberParam(query: URLSearchParams, name: string): number | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  const parsed = Number(value);
  if (value.trim() === '' || !Number.isFinite(parsed)) {
    throw new BadRequest(`Query parameter "${name}" must be a number.`);
  }
  return parsed;
}

export function assertAllowedQuery(
  query: URLSearchParams,
  allowed: Iterable<string>,
  options: { allowFlags?: boolean } = {},
): void {
  const known = new Set(allowed);
  const unknown: string[] = [];
  for (const name of new Set(query.keys())) {
    if (known.has(name)) continue;
    if (options.allowFlags && name.startsWith('--')) continue;
    unknown.push(name);
  }
  if (unknown.length > 0) {
    throw new BadRequest(`Unsupported query parameter${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}.`);
  }
}

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** Streams a file from `rootDir`, refusing any path that resolves outside of it. */
export async function sendStaticFile(
  res: ServerResponse,
  rootDir: string,
  relativePath: string,
  headers: Headers = {},
): Promise<void> {
  const root = resolve(rootDir);
  const target = resolve(root, `.${sep}${relativePath}`);
  if (target !== root && !target.startsWith(root + sep)) throw new NotFound();

  let size: number;
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new NotFound();
    size = info.size;
  } catch {
    throw new NotFound();
  }

  const type = STATIC_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
    'Content-Type': type,
    'Content-Length': size,
  });
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(target);
    stream.on('error', reject);
    res.on('close', resolvePromise);
    stream.pipe(res);
  });
}
