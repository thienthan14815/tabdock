import { createServer, STATUS_CODES, type IncomingMessage, ServerResponse, type Server as NodeServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { WS_MAX_PAYLOAD_BYTES } from '../cdp/client.ts';
import { CLOSE_ERROR, CLOSE_POLICY } from '../cdp/pipe.ts';
import {
  BadRequest,
  HttpError,
  isAbortError,
  NotFound,
  RequestTimeout,
  ServiceUnavailable,
  Unauthorized,
} from '../errors.ts';
import { extractToken, tokenMatches } from './auth.ts';
import { numberParam, readBody, sendEmpty, sendText, sendJson } from './http.ts';
import type { HttpContext, HttpRoute, RequestContext, WsContext, WsRoute } from './router.ts';
import type { AppServices } from './services.ts';

const METHODS = ['GET', 'POST', 'PUT', 'DELETE'] as const;

/** Applied to every response; pages this server authors replace the policy with their own. */
const DEFAULT_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'sandbox',
  'Referrer-Policy': 'no-referrer',
};

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed || !socket.writable) return;
  const body = Buffer.from(message, 'utf8');
  socket.end(
    Buffer.concat([
      Buffer.from(
        `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\n` +
          'Content-Type: text/plain; charset=utf-8\r\n' +
          `Content-Length: ${body.length}\r\n` +
          'Connection: close\r\n\r\n',
        'latin1',
      ),
      body,
    ]),
  );
}

export class Server {
  readonly #services: AppServices;
  readonly #http: NodeServer;
  readonly #wss: WebSocketServer;
  /** Handshake servers for routes with their own message size limit, by limit. */
  readonly #sizedWss = new Map<number, WebSocketServer>();
  readonly #shutdown = new AbortController();
  readonly #sockets = new Set<Duplex>();
  readonly #active = new Set<Promise<unknown>>();
  #address: AddressInfo | null = null;

  constructor(services: AppServices) {
    this.#services = services;
    this.#wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: WS_MAX_PAYLOAD_BYTES });
    this.#http = createServer((req, res) => {
      this.#track(this.#onRequest(req, res));
    });
    this.#http.on('upgrade', (req, socket, head) => {
      this.#track(this.#onUpgrade(req, socket, head));
    });
    this.#http.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
    });
    // Sessions can legitimately outlast Node's default request timeout.
    this.#http.requestTimeout = 0;
    this.#http.headersTimeout = 30_000;
  }

  get address(): AddressInfo {
    if (!this.#address) throw new Error('The server is not listening.');
    return this.#address;
  }

  listen(): Promise<AddressInfo> {
    const { host, port } = this.#services.config;
    return new Promise<AddressInfo>((resolve, reject) => {
      this.#http.once('error', reject);
      this.#http.listen(port, host, () => {
        this.#http.off('error', reject);
        this.#address = this.#http.address() as AddressInfo;
        resolve(this.#address);
      });
    });
  }

  /** Stops accepting work, ends running sessions and waits for their handlers to unwind. */
  async close(): Promise<void> {
    this.#shutdown.abort(new Error('The server is shutting down.'));
    const closed = new Promise<void>((resolve) => this.#http.close(() => resolve()));
    await Promise.race([
      Promise.allSettled([...this.#active]),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref()),
    ]);
    for (const socket of this.#sockets) socket.destroy();
    this.#wss.close();
    for (const sized of this.#sizedWss.values()) sized.close();
    await closed;
  }

  #track(work: Promise<unknown>): void {
    this.#active.add(work);
    void work.finally(() => this.#active.delete(work));
  }

  /**
   * A signal that fires when this client goes away or the server stops. For HTTP it follows the
   * response rather than the socket, because one keep-alive socket serves many requests.
   */
  /**
   * Aborts when the client goes away. For an HTTP request that means the connection closed before
   * the answer was sent in full: a response also reports "close" after it finished normally, and a
   * handler that is still cleaning up at that point has not lost its client.
   */
  #clientSignal(source: ServerResponse | Duplex): AbortSignal {
    const controller = new AbortController();
    const abort = (): void => controller.abort(new Error('The client closed the connection.'));
    if (source.destroyed) abort();
    else if (source instanceof ServerResponse)
      source.once('close', () => (source.writableFinished ? undefined : abort()));
    else source.once('close', abort);
    return AbortSignal.any([controller.signal, this.#shutdown.signal]);
  }

  #authorize(route: HttpRoute | WsRoute, token: string | null): void {
    const expected = this.#services.config.token;
    if (route.auth === false || expected === null) return;
    if (!tokenMatches(expected, token)) {
      this.#services.metrics.recordUnauthorized();
      throw new Unauthorized();
    }
  }

  #handshaker(route: WsRoute): WebSocketServer {
    if (route.maxPayload === undefined) return this.#wss;
    let sized = this.#sizedWss.get(route.maxPayload);
    if (!sized) {
      sized = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: route.maxPayload });
      this.#sizedWss.set(route.maxPayload, sized);
    }
    return sized;
  }

  /** Runs the route's own admission check, counting a refusal like a failed token check. */
  async #admit(route: HttpRoute | WsRoute, ctx: RequestContext): Promise<void> {
    if (!route.authorize) return;
    try {
      await route.authorize(ctx);
    } catch (error) {
      if (error instanceof Unauthorized) this.#services.metrics.recordUnauthorized();
      throw error;
    }
  }

  /** The per-request `timeout` can shorten the server's limit but never extend it. */
  #sessionTimeout(query: URLSearchParams): number {
    const limit = this.#services.config.timeoutMs;
    const requested = numberParam(query, 'timeout');
    if (requested === undefined) return limit;
    if (!Number.isInteger(requested) || (requested < 1 && requested !== -1)) {
      throw new BadRequest('Query parameter "timeout" must be a positive number of milliseconds, or -1.');
    }
    if (limit === -1) return requested;
    return requested === -1 ? limit : Math.min(requested, limit);
  }

  async #runSession(
    query: URLSearchParams,
    clientSignal: AbortSignal,
    job: (signal: AbortSignal) => Promise<void>,
    endsWithClient = false,
  ): Promise<void> {
    const { config, monitor, metrics, alerts, limiter } = this.#services;
    const timeoutMs = this.#sessionTimeout(query);
    if (config.healthCheck) {
      const load = monitor.sample();
      const cpu = load.cpu === null ? 0 : load.cpu * 100;
      const memory = load.memory === null ? 0 : load.memory * 100;
      if (cpu > config.maxCpuPercent || memory > config.maxMemoryPercent) {
        metrics.recordUnhealthy();
        alerts.fire('failedHealth');
        throw new ServiceUnavailable();
      }
    }
    await limiter.run(job, { timeoutMs, signal: clientSignal, endsWithClient });
  }

  #applyCors(res: ServerResponse): void {
    const { cors } = this.#services.config;
    if (!cors.enabled) return;
    res.setHeader('Access-Control-Allow-Origin', cors.allowOrigin);
    res.setHeader('Access-Control-Allow-Methods', cors.allowMethods);
    res.setHeader('Access-Control-Allow-Headers', cors.allowHeaders);
    res.setHeader('Access-Control-Max-Age', String(cors.maxAgeSeconds));
  }

  async #onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { config, routes, logger } = this.#services;
    for (const [name, value] of Object.entries(DEFAULT_HEADERS)) res.setHeader(name, value);
    this.#applyCors(res);

    let matched: HttpRoute | null = null;
    try {
      const url = new URL(req.url ?? '/', 'http://internal');
      const method = (req.method ?? 'GET').toUpperCase();

      if (method === 'OPTIONS' && config.cors.enabled) {
        sendEmpty(res, 204);
        return;
      }

      let match = routes.matchHttp(method, url.pathname);
      let bodyFromQuery = false;
      if (!match && method === 'GET' && config.allowGet) {
        match = routes.matchHttp('POST', url.pathname);
        bodyFromQuery = match !== null;
      }
      if (!match) {
        const allowed = METHODS.filter((candidate) => routes.matchHttp(candidate, url.pathname) !== null);
        if (allowed.length === 0) throw new NotFound(`No route matches ${method} ${url.pathname}.`);
        throw new HttpError(405, `${method} is not allowed on ${url.pathname}.`, { Allow: allowed.join(', ') });
      }

      const { route, params } = match;
      matched = route;
      const token = extractToken(req, url);
      this.#authorize(route, token);

      let cachedBody: Promise<Buffer> | null = null;
      const body = (): Promise<Buffer> => {
        cachedBody ??= bodyFromQuery
          ? Promise.resolve(Buffer.from(url.searchParams.get('body') ?? '', 'utf8'))
          : readBody(req, config.maxPayloadBytes);
        return cachedBody;
      };
      const clientSignal = this.#clientSignal(res);
      const context = (signal: AbortSignal): HttpContext => ({
        req,
        res,
        url,
        query: url.searchParams,
        path: url.pathname,
        params,
        token,
        services: this.#services,
        signal,
        route,
        body,
      });

      await this.#admit(route, context(clientSignal));
      if (route.session) {
        await this.#runSession(url.searchParams, clientSignal, (signal) => route.handler(context(signal)));
      } else {
        await route.handler(context(clientSignal));
      }
      if (!res.writableEnded && !res.headersSent) {
        logger.error('A route finished without answering', { route: route.id });
        sendText(res, 500, 'Internal server error.');
      }
    } catch (error) {
      this.#sendError(res, error, matched);
    }
  }

  #sendError(res: ServerResponse, error: unknown, route: HttpRoute | null): void {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const answer = (status: number, message: string, headers: Record<string, string> = {}): void => {
      if (route?.errorBody) sendJson(res, status, route.errorBody(status, message), headers);
      else sendText(res, status, message, headers);
    };
    if (error instanceof HttpError) {
      answer(error.status, error.message, error.headers);
      return;
    }
    if (isAbortError(error)) {
      res.destroy();
      return;
    }
    this.#services.logger.error('Unhandled error while serving a request', { error });
    answer(500, 'Internal server error.');
  }

  async #onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const { routes, logger } = this.#services;
    socket.on('error', () => undefined);
    let accepted: WebSocket | null = null;
    let answered = false;

    const reject = (status: number, message: string): void => {
      if (answered || accepted) return;
      answered = true;
      rejectUpgrade(socket, status, message);
    };

    try {
      const url = new URL(req.url ?? '/', 'http://internal');
      const match = routes.matchWs(url.pathname);
      if (!match) throw new NotFound(`No WebSocket route matches ${url.pathname}.`);
      const { route, params } = match;
      const token = extractToken(req, url);
      this.#authorize(route, token);

      const clientSignal = this.#clientSignal(socket);
      const context = (signal: AbortSignal): WsContext => ({
        req,
        url,
        query: url.searchParams,
        path: url.pathname,
        params,
        token,
        services: this.#services,
        signal,
        socket,
        route,
        get accepted() {
          return accepted !== null;
        },
        reject,
        accept: () => {
          if (accepted) return Promise.resolve(accepted);
          if (answered || socket.destroyed) return Promise.reject(new Error('The client closed the connection.'));
          return new Promise<WebSocket>((resolve) => {
            this.#handshaker(route).handleUpgrade(req, socket, head, (ws) => {
              accepted = ws;
              ws.on('error', () => undefined);
              resolve(ws);
            });
          });
        },
      });

      await this.#admit(route, context(clientSignal));
      if (route.session) {
        await this.#runSession(url.searchParams, clientSignal, (signal) => route.handler(context(signal)), true);
      } else {
        await route.handler(context(clientSignal));
      }
      if (!accepted) reject(500, 'Internal server error.');
    } catch (error) {
      const ws = accepted as WebSocket | null;
      if (ws) {
        if (error instanceof RequestTimeout) ws.close(CLOSE_POLICY, 'Session time limit reached.');
        else if (!isAbortError(error)) {
          if (!(error instanceof HttpError)) logger.error('Unhandled error in a WebSocket session', { error });
          ws.close(CLOSE_ERROR, error instanceof HttpError ? error.message.slice(0, 120) : 'Internal server error.');
        }
        setTimeout(() => ws.terminate(), 3000).unref();
      } else if (error instanceof HttpError) {
        reject(error.status, error.message);
      } else if (isAbortError(error)) {
        socket.destroy();
      } else {
        logger.error('Unhandled error while starting a WebSocket session', { error });
        reject(500, 'Internal server error.');
      }
    }
  }
}
