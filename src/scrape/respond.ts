import type { ServerResponse } from 'node:http';
import { numberParam, sendJson } from '../core/http.ts';
import type { HttpContext, HttpRoute } from '../core/router.ts';
import { BadRequest, HttpError, isAbortError, RequestTimeout } from '../errors.ts';

type Handler = HttpRoute['handler'];

/** The error document of the web-collection APIs: the same text under two names. */
export function errorDocument(_status: number, message: string): Record<string, unknown> {
  return { success: false, error: message, message };
}

/** Answers with the error document, plus any extra fields. */
export function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { ...errorDocument(status, message), ...extra }, headers);
}

/** An expected failure that carries extra fields for the error document. */
export class JsonHttpError extends HttpError {
  readonly extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(status, message);
    this.extra = extra;
  }
}

/**
 * Wraps a handler so every failure it raises is answered as JSON. The error is thrown again after
 * the answer is written: the server then sees a finished response and only does its bookkeeping
 * (metrics, alerts), exactly as for the plain-text routes.
 */
export function jsonErrors(handler: Handler): Handler {
  return async (ctx) => {
    // Registered before the limiter's own listener, so the JSON body is written first.
    const onAbort = (): void => {
      const reason: unknown = ctx.signal.reason;
      if (reason instanceof RequestTimeout) sendError(ctx.res, reason.status, reason.message);
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      await handler(ctx);
    } catch (error) {
      if (error instanceof HttpError) {
        sendError(ctx.res, error.status, error.message, error instanceof JsonHttpError ? error.extra : {}, {
          ...error.headers,
        });
      } else if (!isAbortError(error)) {
        ctx.services.logger.error('Unhandled error in a web-collection route', { route: ctx.route.id, error });
        sendError(ctx.res, 500, 'Internal server error.');
      }
      throw error;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }
  };
}

const NO_PROXY_NETWORK = 'There is no built-in proxy network.';
const NO_FINGERPRINTS = 'Fingerprint emulation is not part of this server.';
const NO_INTEGRATIONS = 'Third-party secret-store integrations are not part of this server.';

/** Query parameters of the interface we interoperate with that depend on services this project does not have. */
const UNAVAILABLE_PARAMS: Record<string, string> = {
  proxy: NO_PROXY_NETWORK,
  proxyCountry: NO_PROXY_NETWORK,
  proxyCity: NO_PROXY_NETWORK,
  proxyState: NO_PROXY_NETWORK,
  proxySticky: NO_PROXY_NETWORK,
  proxyPreset: NO_PROXY_NETWORK,
  proxyLocaleMatch: NO_PROXY_NETWORK,
  externalProxyServer:
    'Web-collection requests are sent by the server itself and cannot be routed through a per-request proxy.',
  emulationOs: NO_FINGERPRINTS,
  emulatedDevice: NO_FINGERPRINTS,
  deviceType: NO_FINGERPRINTS,
  allowedDomains: NO_INTEGRATIONS,
  credentials: NO_INTEGRATIONS,
  integrationId: NO_INTEGRATIONS,
  stealth: 'Stealth mode is not available on web-collection routes.',
};

/** Refuses every query parameter outside `allowed`, explaining the ones that can never work here. */
export function assertQuery(ctx: HttpContext, allowed: readonly string[]): void {
  const known = new Set(allowed);
  // With ALLOW_GET the server reads the body of a POST route from this parameter.
  if (ctx.req.method === 'GET' && ctx.route.method === 'POST') known.add('body');
  for (const name of new Set(ctx.query.keys())) {
    if (known.has(name)) continue;
    const reason = UNAVAILABLE_PARAMS[name];
    if (reason) throw new BadRequest(`Query parameter "${name}" is not supported. ${reason}`);
    throw new BadRequest(`Unknown query parameter "${name}".`);
  }
}

/** Reads a query parameter that must be a whole number within a range. */
export function integerParam(
  query: URLSearchParams,
  name: string,
  range: { min: number; max: number; fallback: number },
): number {
  const value = numberParam(query, name);
  if (value === undefined) return range.fallback;
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new BadRequest(`Query parameter "${name}" must be a whole number from ${range.min} to ${range.max}.`);
  }
  return value;
}

/**
 * Milliseconds a session route may still use, mirroring how the server derives the session limit
 * from `?timeout=` and its own maximum. Null when no limit applies.
 */
export function sessionBudgetMs(ctx: HttpContext): number | null {
  const limit = ctx.services.config.timeoutMs;
  const requested = numberParam(ctx.query, 'timeout');
  if (requested === undefined || requested === -1) return limit === -1 ? null : limit;
  return limit === -1 ? requested : Math.min(requested, limit);
}
