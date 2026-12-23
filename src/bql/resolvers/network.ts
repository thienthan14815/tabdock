import type { HTTPRequest, HTTPResponse } from 'puppeteer-core';
import { StepError } from '../errors.ts';
import { MAX_NETWORK_RESULTS, MAX_RESPONSE_BODY_BYTES } from '../limits.ts';
import type { RunContext } from '../runtime/context.ts';
import {
  compileFilter,
  hasFilters,
  probeOf,
  probeOfRequest,
  type NetworkEntry,
  type NetworkFilter,
} from '../runtime/network.ts';
import { Deadline, elapsed, now, withTimeout } from '../runtime/timing.ts';
import { given, httpResponse, requestedFields, step, type Optional, type StepResolver } from './shared.ts';

interface HeaderArgs {
  name: string;
  value: string;
}

interface FilterArgs {
  url?: Optional<Array<string | null>>;
  regex?: Optional<Array<string | null>>;
  method?: Optional<Array<string | null>>;
  type?: Optional<Array<string | null>>;
  operator?: Optional<string>;
}

interface CollectArgs extends FilterArgs {
  status?: Optional<Array<number | null>>;
  timeout?: Optional<number>;
  wait?: Optional<boolean>;
}

interface RejectArgs extends FilterArgs {
  enabled?: Optional<boolean>;
}

interface FulfillArgs extends FilterArgs {
  status?: Optional<number>;
  contentType?: Optional<string>;
  body?: Optional<string>;
  base64Body?: Optional<string>;
  headers?: Optional<Array<HeaderArgs | null>>;
}

const METHODS = new Set(['CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'TRACE']);
const RESOURCE_TYPES = new Set([
  'cspviolationreport',
  'document',
  'eventsource',
  'fetch',
  'font',
  'image',
  'manifest',
  'media',
  'other',
  'ping',
  'prefetch',
  'preflight',
  'script',
  'signedexchange',
  'stylesheet',
  'texttrack',
  'websocket',
  'xhr',
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const TEXT_CONTENT = /^text\/|[/+](?:json|xml|javascript|ecmascript)\b|^application\/x-www-form-urlencoded\b/i;

function headerList(headers: Record<string, string>): Array<{ name: string; value: string }> {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

/** Checks caller-supplied headers and returns them as a record. A bad one would break the protocol call. */
export function headerRecord(headers: Optional<Array<HeaderArgs | null>>): Record<string, string> {
  const record: Record<string, string> = {};
  for (const header of (headers ?? []).filter(given)) {
    if (!HEADER_NAME.test(header.name)) {
      throw new StepError(`${JSON.stringify(header.name.slice(0, 100))} is not a valid header name.`);
    }
    if (/[\r\n\0]/.test(header.value)) {
      throw new StepError(`The value of header "${header.name}" contains a line break.`);
    }
    record[header.name] = header.value;
  }
  return record;
}

function describeRequest(request: HTTPRequest): Record<string, unknown> {
  const method = request.method();
  const type = request.resourceType();
  return {
    url: request.url(),
    // Values outside the schema's enums would fail the whole field.
    method: METHODS.has(method) ? method : null,
    type: RESOURCE_TYPES.has(type) ? type : 'other',
  };
}

/** Rejects the filter arguments this server cannot honour, and builds the test for the rest. */
function filterOf(args: FilterArgs, name: string, extra: Partial<NetworkFilter> = {}): NetworkFilter {
  if ((args.regex ?? []).some(given)) {
    throw new StepError(
      `${name} does not accept "regex" on this server: patterns from a request are never compiled in the server process. Use "url" with * wildcards.`,
    );
  }
  return { url: args.url, method: args.method, type: args.type, operator: args.operator, ...extra };
}

/**
 * Entries of the current page that match, from the whole run. With `wait` and nothing to show yet,
 * the first matching entry is waited for.
 */
async function collect(
  ctx: RunContext,
  args: CollectArgs,
  matches: (entry: NetworkEntry) => boolean,
): Promise<NetworkEntry[]> {
  const page = ctx.page;
  const select = (entries: NetworkEntry[]): NetworkEntry[] =>
    entries.filter((entry) => entry.page === page && matches(entry));
  const timeoutMs = ctx.timeout(args.timeout);
  const found =
    args.wait === false
      ? select(ctx.network.since(0))
      : await ctx.network.waitFor(select, { afterSeq: 0, timeoutMs, signal: ctx.signal });
  if (found.length === 0 && args.wait !== false) {
    throw new StepError(`No matching traffic was seen within ${Math.round(timeoutMs)} ms.`);
  }
  // The newest entries are the ones a caller most likely asked about.
  return found.slice(-MAX_NETWORK_RESULTS);
}

const request = step<CollectArgs>(async (args, ctx, info) => {
  const matches = compileFilter(filterOf(args, 'request'));
  const entries = await collect(ctx, args, (entry) => matches(probeOfRequest(entry.request)));
  const wantHeaders = requestedFields(info)?.includes('headers') !== false;
  return entries.map((entry) => ({
    ...describeRequest(entry.request),
    headers: wantHeaders ? headerList(entry.request.headers()) : null,
  }));
});

async function readBody(
  response: HTTPResponse,
  timeoutMs: number,
  budget: number,
): Promise<{ body: string | null; base64Encoded: boolean; bytes: number }> {
  // A body that announces it is too large is not pulled out of the browser at all.
  const announced = Number(response.headers()['content-length']);
  if (Number.isFinite(announced) && announced > budget) return { body: null, base64Encoded: false, bytes: 0 };
  let bytes: Buffer;
  try {
    bytes = await withTimeout(response.buffer(), timeoutMs, 'The response body did not arrive in time.');
  } catch {
    // Redirects have no body, and the browser drops bodies of documents it has left.
    return { body: null, base64Encoded: false, bytes: 0 };
  }
  const contentType = response.headers()['content-type'] ?? '';
  return TEXT_CONTENT.test(contentType)
    ? { body: bytes.toString('utf8'), base64Encoded: false, bytes: bytes.length }
    : { body: bytes.toString('base64'), base64Encoded: true, bytes: bytes.length };
}

const response = step<CollectArgs>(async (args, ctx, info) => {
  const matches = compileFilter(filterOf(args, 'response', { status: args.status }));
  const deadline = new Deadline(ctx.timeout(args.timeout));
  const entries = await collect(ctx, args, (entry) => entry.response !== null && matches(probeOf(entry)));
  const wanted = requestedFields(info);
  const wantHeaders = wanted?.includes('headers') !== false;
  const wantBody = wanted === null || wanted.includes('body') || wanted.includes('base64Encoded');

  const results: Array<Record<string, unknown>> = [];
  let budget = MAX_RESPONSE_BODY_BYTES;
  for (const entry of entries) {
    const received = entry.response;
    if (!received) continue;
    let content = { body: null as string | null, base64Encoded: false, bytes: 0 };
    if (wantBody && budget > 0) {
      content = await readBody(received, Math.max(1, Math.min(deadline.remaining, 10_000)), budget);
      if (content.bytes > budget) content = { body: null, base64Encoded: false, bytes: 0 };
      budget -= content.bytes;
    }
    results.push({
      ...describeRequest(entry.request),
      url: received.url(),
      status: received.status(),
      headers: wantHeaders ? headerList(received.headers()) : null,
      body: content.body,
      base64Encoded: content.base64Encoded,
    });
  }
  return results;
});

const reject = step<RejectArgs>(async (args, ctx) => {
  const startedAt = now();
  if (args.enabled === false) {
    for (const remove of ctx.rejectRules.splice(0)) remove();
    return { enabled: false, time: elapsed(startedAt) };
  }
  const filter = filterOf(args, 'reject');
  if (!hasFilters(filter)) {
    throw new StepError('reject needs at least one of url, method or type; without one it would block every request.');
  }
  const matches = compileFilter(filter);
  ctx.rejectRules.push(
    await ctx.addRule((intercepted) => (matches(probeOfRequest(intercepted)) ? { action: 'abort' } : null)),
  );
  return { enabled: true, time: elapsed(startedAt) };
});

const fulfill = step<FulfillArgs>(async (args, ctx) => {
  const startedAt = now();
  const filter = filterOf(args, 'fulfill');
  if (!hasFilters(filter)) {
    throw new StepError(
      'fulfill needs at least one of url, method or type; without one it would answer every request.',
    );
  }
  const status = args.status ?? 200;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new StepError('"status" must be a whole number between 200 and 599.');
  }
  if (given(args.body) && given(args.base64Body)) {
    throw new StepError('fulfill accepts "body" or "base64Body", not both.');
  }
  let body: string | Buffer = args.body ?? '';
  if (given(args.base64Body)) {
    const compact = args.base64Body.replace(/\s+/g, '');
    if (!BASE64.test(compact)) throw new StepError('"base64Body" is not valid base64.');
    body = Buffer.from(compact, 'base64');
  }
  const headers = headerRecord(args.headers);
  if (given(args.contentType) && /[\r\n\0]/.test(args.contentType)) {
    throw new StepError('"contentType" contains a line break.');
  }
  const matches = compileFilter(filter);
  await ctx.addRule((intercepted) =>
    matches(probeOfRequest(intercepted))
      ? {
          action: 'respond',
          response: { status, headers, body, ...(given(args.contentType) ? { contentType: args.contentType } : {}) },
        }
      : null,
  );
  return { time: elapsed(startedAt) };
});

const setExtraHTTPHeaders = step<{ headers?: Optional<Array<HeaderArgs | null>> }>(async (args, ctx) => {
  const startedAt = now();
  const headers = headerRecord(args.headers);
  await ctx.page.setExtraHTTPHeaders(headers);
  return { headers: headerList(headers), time: elapsed(startedAt) };
});

const authenticate = step<{ username: string; password: string; origin?: Optional<string> }>(async (args, ctx) => {
  const startedAt = now();
  if (given(args.origin)) {
    throw new StepError(
      'authenticate does not accept "origin" on this server: the browser cannot limit credentials to one origin, and sending them everywhere instead would be unsafe.',
    );
  }
  // The driver answers authentication challenges itself; request handling stays with the request policy.
  await ctx.page.authenticate({ username: args.username, password: args.password });
  return httpResponse(null, ctx.page, startedAt);
});

export const networkSteps: Record<string, StepResolver> = {
  request,
  response,
  reject,
  fulfill,
  setExtraHTTPHeaders,
  authenticate,
};
