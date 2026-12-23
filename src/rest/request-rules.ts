import type { HTTPRequest } from 'puppeteer-core';
import { runBounded, TimeLimitExceeded } from '../core/bounded.ts';
import { BadRequest } from '../errors.ts';
import type { RequestRule } from '../net/request-policy.ts';
import type { PageBody } from './body-schema.ts';

const MAX_PATTERN_LENGTH = 1000;
/** Patterns are matched against at most this much of a URL, to bound the work a pattern can cause. */
const MAX_MATCHED_URL_LENGTH = 4096;
const LITERAL_FORM = /^\/(.+)\/([a-z]*)$/s;
/** Longest time all of a request's patterns together may spend on one URL. */
const MATCH_LIMIT_MS = 100;

interface Pattern {
  /** Name of the body field, for error messages. */
  field: string;
  expression: RegExp;
}

export interface RequestRules {
  /** Rules for the page's request policy, in the order they apply. */
  rules: RequestRule[];
  /** Requests these rules blocked or answered, so they are not mistaken for broken resources. */
  settled: WeakSet<HTTPRequest>;
  /** Throws a 400 when one of the caller's expressions had to be stopped for taking too long. */
  assertUsable(): void;
}

/** Compiles a caller's pattern. Both a bare expression and the `/expression/flags` form are accepted. */
function compilePattern(source: string, field: string): Pattern {
  if (source.length > MAX_PATTERN_LENGTH) {
    throw new BadRequest(`${field} is longer than ${MAX_PATTERN_LENGTH} characters.`);
  }
  const literal = LITERAL_FORM.exec(source);
  // Global and sticky matching keep state between calls, which would make every other test miss.
  const flags = (literal?.[2] ?? '').replace(/[gy]/g, '');
  try {
    return { field, expression: new RegExp(literal?.[1] ?? source, flags) };
  } catch (error) {
    throw new BadRequest(`${field} is not a valid regular expression: ${(error as Error).message}`);
  }
}

/**
 * Turns `rejectResourceTypes`, `rejectRequestPattern` and `requestInterceptors` into rules for the
 * page's request policy. Throws a 400 for a pattern that does not compile.
 */
export function buildRequestRules(body: PageBody): RequestRules {
  const settled = new WeakSet<HTTPRequest>();
  const rules: RequestRule[] = [];
  let failure: BadRequest | null = null;

  /**
   * Index of the first pattern that matches the request's URL, or -1. A caller's expression can
   * take exponential time on a short URL, so one time limit covers the whole list; the first
   * expression that runs into it ends pattern matching for this request and is reported.
   */
  const firstMatch = (patterns: Pattern[], request: HTTPRequest): number => {
    if (failure) return -1;
    const url = request.url().slice(0, MAX_MATCHED_URL_LENGTH);
    let current = 0;
    try {
      return runBounded(() => {
        for (current = 0; current < patterns.length; current += 1) {
          if (patterns[current]?.expression.test(url)) return current;
        }
        return -1;
      }, MATCH_LIMIT_MS);
    } catch (error) {
      if (!(error instanceof TimeLimitExceeded)) throw error;
      failure = new BadRequest(
        `${patterns[current]?.field ?? 'A pattern'} took too long to match a request URL. Use a simpler regular expression.`,
      );
      return -1;
    }
  };

  const types = new Set<string>(body.rejectResourceTypes ?? []);
  if (types.size > 0) {
    rules.push((request) => {
      if (!types.has(request.resourceType())) return null;
      settled.add(request);
      return { action: 'abort' };
    });
  }

  const rejected = (body.rejectRequestPattern ?? []).map((source, index) =>
    compilePattern(source, `rejectRequestPattern[${index}]`),
  );
  if (rejected.length > 0) {
    rules.push((request) => {
      if (firstMatch(rejected, request) === -1) return null;
      settled.add(request);
      return { action: 'abort' };
    });
  }

  const interceptors = (body.requestInterceptors ?? []).map((interceptor, index) => ({
    ...compilePattern(interceptor.pattern, `requestInterceptors[${index}].pattern`),
    response: { status: 200, ...interceptor.response },
  }));
  if (interceptors.length > 0) {
    rules.push((request) => {
      const hit = interceptors[firstMatch(interceptors, request)];
      if (!hit) return null;
      settled.add(request);
      return { action: 'respond', response: hit.response };
    });
  }

  return {
    rules,
    settled,
    assertUsable: () => {
      if (failure) throw failure;
    },
  };
}
