import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import { BadRequest } from '../errors.ts';
import type { AppServices } from './services.ts';

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/**
 * `stable`: implemented and covered by an integration test.
 * `partial`: works, with documented gaps (see `notes`).
 * `unsupported`: registered only to answer 501 with a reason.
 */
export type RouteStatus = 'stable' | 'partial' | 'unsupported';

export interface RouteMeta {
  /** Dotted identifier, e.g. `rest.screenshot`. Unique per registry. */
  id: string;
  summary: string;
  tag: string;
  status: RouteStatus;
  notes?: string;
  /** Path patterns: literal segments, `:name` parameters and a trailing `*` wildcard. */
  paths: readonly string[];
  /** Defaults to true. */
  auth?: boolean;
  /**
   * True when a call occupies a concurrency slot: it is queued, limited in time and counted in the
   * metrics. Defaults to false.
   */
  session?: boolean;
  /**
   * Admission check for a route that authenticates by something other than the API token
   * (`auth: false`). It runs after route matching and before the call is queued, so a caller
   * without the right credential never occupies or waits for a slot. Throw an HttpError to refuse.
   */
  authorize?(ctx: RequestContext): void | Promise<void>;
}

export interface RequestContext {
  req: IncomingMessage;
  url: URL;
  query: URLSearchParams;
  path: string;
  params: Record<string, string>;
  token: string | null;
  services: AppServices;
  /** Aborted when the client goes away, the session time limit passes, or the server stops. */
  signal: AbortSignal;
}

export interface HttpContext extends RequestContext {
  res: ServerResponse;
  route: HttpRoute;
  /** Raw request body, read once and cached. */
  body(): Promise<Buffer>;
}

export interface WsContext extends RequestContext {
  socket: Duplex;
  route: WsRoute;
  /** Completes the WebSocket handshake. Can be called once. */
  accept(): Promise<WebSocket>;
  /** Answers the upgrade request with a plain HTTP error. No effect after `accept()`. */
  reject(status: number, message: string): void;
  readonly accepted: boolean;
}

export interface HttpRoute extends RouteMeta {
  method: Method;
  /** JSON Schema of the request body, used for the generated API description. */
  bodySchema?: Record<string, unknown>;
  /**
   * For APIs whose clients expect errors as JSON. When set, a failure the server itself answers for
   * this route (missing token, full queue, time limit, an error the handler threw) is sent as JSON
   * with the returned value as its body, instead of plain text.
   */
  errorBody?(status: number, message: string): unknown;
  handler(ctx: HttpContext): Promise<void>;
}

export interface WsRoute extends RouteMeta {
  /**
   * Largest message, in bytes, a client may send on this route. Defaults to the server-wide limit,
   * which is sized for DevTools-protocol traffic; routes with small messages should set their own.
   */
  maxPayload?: number;
  handler(ctx: WsContext): Promise<void>;
}

type Segment = { kind: 'literal'; value: string } | { kind: 'param'; name: string } | { kind: 'wildcard' };

interface CompiledPattern<R> {
  segments: Segment[];
  route: R;
}

export interface RouteMatch<R> {
  route: R;
  params: Record<string, string>;
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.replace(/\/+$/, '') || '/';
  return pathname || '/';
}

function compile(pattern: string): Segment[] {
  const parts = normalizePath(pattern).split('/').slice(1);
  return parts.map((part, index) => {
    if (part === '*') {
      if (index !== parts.length - 1) throw new Error(`Wildcard must be the last segment: ${pattern}`);
      return { kind: 'wildcard' };
    }
    if (part.startsWith(':')) return { kind: 'param', name: part.slice(1) };
    return { kind: 'literal', value: part };
  });
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new BadRequest('The request path contains an invalid percent-encoding.');
  }
}

function matchSegments(segments: Segment[], parts: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) return null;
    if (segment.kind === 'wildcard') {
      params.wildcard = parts.slice(index).map(decodeSegment).join('/');
      return params;
    }
    const part = parts[index];
    if (part === undefined) return null;
    if (segment.kind === 'literal') {
      if (segment.value !== part) return null;
    } else {
      if (part === '') return null;
      params[segment.name] = decodeSegment(part);
    }
  }
  return parts.length === segments.length ? params : null;
}

class PatternTable<R extends RouteMeta> {
  readonly #exact = new Map<string, R>();
  readonly #patterns: CompiledPattern<R>[] = [];

  add(keyPrefix: string, route: R): void {
    for (const pattern of route.paths) {
      const segments = compile(pattern);
      if (segments.every((segment) => segment.kind === 'literal')) {
        const key = `${keyPrefix} ${normalizePath(pattern)}`;
        if (this.#exact.has(key)) throw new Error(`Duplicate route: ${key}`);
        this.#exact.set(key, route);
      } else {
        this.#patterns.push({ segments, route });
      }
    }
  }

  match(keyPrefix: string, pathname: string, accept: (route: R) => boolean): RouteMatch<R> | null {
    const path = normalizePath(pathname);
    const exact = this.#exact.get(`${keyPrefix} ${path}`);
    if (exact) return { route: exact, params: {} };

    const parts = path.split('/').slice(1);
    for (const candidate of this.#patterns) {
      if (!accept(candidate.route)) continue;
      const params = matchSegments(candidate.segments, parts);
      if (params) return { route: candidate.route, params };
    }
    return null;
  }
}

export class RouteRegistry {
  readonly #http = new PatternTable<HttpRoute>();
  readonly #ws = new PatternTable<WsRoute>();
  readonly #httpRoutes: HttpRoute[] = [];
  readonly #wsRoutes: WsRoute[] = [];
  readonly #ids = new Set<string>();

  addHttp(route: HttpRoute): void {
    this.#claimId(route.id);
    this.#http.add(route.method, route);
    this.#httpRoutes.push(route);
  }

  addWs(route: WsRoute): void {
    this.#claimId(route.id);
    this.#ws.add('WS', route);
    this.#wsRoutes.push(route);
  }

  matchHttp(method: string, pathname: string): RouteMatch<HttpRoute> | null {
    return this.#http.match(method, pathname, (route) => route.method === method);
  }

  matchWs(pathname: string): RouteMatch<WsRoute> | null {
    return this.#ws.match('WS', pathname, () => true);
  }

  listHttp(): readonly HttpRoute[] {
    return this.#httpRoutes;
  }

  listWs(): readonly WsRoute[] {
    return this.#wsRoutes;
  }

  #claimId(id: string): void {
    if (this.#ids.has(id)) throw new Error(`Duplicate route id: ${id}`);
    this.#ids.add(id);
  }
}
