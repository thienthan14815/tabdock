import { BadGateway, Forbidden } from '../errors.ts';
import type { UrlGuard } from './url-guard.ts';

export interface GuardedFetchOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Whole-exchange time limit, redirects and body included. Defaults to 30 s. */
  timeoutMs?: number;
  /** Largest body to keep. Defaults to 20 MiB. */
  maxBytes?: number;
  /** Defaults to 10. */
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface GuardedResponse {
  /** Final URL after redirects. */
  url: string;
  status: number;
  headers: Headers;
  body: Buffer;
  /** True when the body was cut at `maxBytes`. */
  truncated: boolean;
  /** Every URL requested, in order. */
  chain: string[];
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function readCapped(response: Response, maxBytes: number): Promise<{ body: Buffer; truncated: boolean }> {
  if (!response.body) return { body: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { body: Buffer.concat(chunks, size), truncated: false };
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      await reader.cancel().catch(() => undefined);
      return { body: Buffer.concat(chunks, maxBytes), truncated: true };
    }
    chunks.push(value);
    size += value.byteLength;
  }
}

/** Headers that identify the caller to one site and must not follow a redirect to another. */
const ORIGIN_BOUND_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);

function withoutOriginBound(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !ORIGIN_BOUND_HEADERS.has(name.toLowerCase())));
}

/**
 * An HTTP request made by the server itself on behalf of a caller. Every hop, including each
 * redirect target, is checked against the URL guard before it is requested. Throws `Forbidden`
 * when a hop is not allowed and `BadGateway` when the request cannot be completed. Credentials in
 * `headers` are sent to the origin they were given for and dropped when a redirect leaves it.
 */
export async function guardedFetch(
  guard: UrlGuard,
  rawUrl: string,
  options: GuardedFetchOptions = {},
): Promise<GuardedResponse> {
  const maxRedirects = options.maxRedirects ?? 10;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const chain: string[] = [];

  let url = rawUrl;
  let method = options.method ?? 'GET';
  let body = options.body;
  let headers = options.headers;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const parsed = URL.canParse(url) ? new URL(url) : null;
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new Forbidden('Only http and https URLs can be fetched.');
    }
    const verdict = await guard.check(url);
    if (!verdict.allowed) throw new Forbidden(verdict.reason);
    chain.push(url);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        redirect: 'manual',
        signal,
        ...(headers ? { headers } : {}),
        ...(body !== undefined && method === 'POST' ? { body } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      if (timeout.aborted) throw new BadGateway(`Fetching ${parsed.origin} timed out.`);
      throw new BadGateway(`Could not fetch ${parsed.origin}: ${(error as Error).message}`);
    }

    const location = response.headers.get('location');
    if (REDIRECT_STATUSES.has(response.status) && location) {
      await response.body?.cancel().catch(() => undefined);
      if (!URL.canParse(location, url)) throw new BadGateway('The server sent a redirect that is not a valid URL.');
      const next = new URL(location, url);
      if (headers && next.origin !== parsed.origin) headers = withoutOriginBound(headers);
      url = next.toString();
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }

    try {
      const read = await readCapped(response, options.maxBytes ?? DEFAULT_MAX_BYTES);
      return {
        url,
        status: response.status,
        headers: response.headers,
        body: read.body,
        truncated: read.truncated,
        chain,
      };
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw new BadGateway(`The response from ${parsed.origin} could not be read: ${(error as Error).message}`);
    }
  }
  throw new BadGateway(`Gave up after ${maxRedirects} redirects.`);
}
