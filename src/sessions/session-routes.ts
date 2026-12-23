import type { IncomingMessage } from 'node:http';
import { LAUNCH_QUERY_PARAMS, parseLaunchQuery } from '../browsers/launch-options.ts';
import { MAX_KEEP_ALIVE_MS } from '../browsers/manager.ts';
import { runCdpSession } from '../cdp/proxy.ts';
import { tokenMatches } from '../core/auth.ts';
import { assertAllowedQuery, boolParam, parseJson, sendJson } from '../core/http.ts';
import type { RequestContext } from '../core/router.ts';
import type { AppServices, BqlRequest, PublicBase } from '../core/services.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest, NotFound, NotImplemented, Unauthorized } from '../errors.ts';
import type { ProfileStore } from './profile-store.ts';
import { assertProfileName } from './profile-state.ts';
import { MAX_SESSIONS, SESSION_ID, type Session, type SessionManager } from './session-manager.ts';
import { MAX_SESSION_TTL_MS, readSessionBody, SESSION_BODY_SCHEMA } from './session-settings.ts';

const TAG = 'Sessions';
const DAY_MS = 24 * 60 * 60 * 1000;
const LAUNCH_PARAMS = new Set<string>(LAUNCH_QUERY_PARAMS);
/** Parameters the server itself reads on a session-scoped route. */
const OWN_PARAMS = new Set(['token', 'timeout']);

const BQL_BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: { type: 'string', minLength: 1, description: 'The document to run.' },
    variables: { type: 'object', description: 'Values for the variables the document declares.' },
    operationName: { type: ['string', 'null'], description: 'Which operation to run when the document has several.' },
  },
};

const validateBqlBody = compileValidator<BqlRequest>(BQL_BODY_SCHEMA);

export interface SessionUrls {
  connect: string;
  stop: string;
  browserQL: string;
}

/** Addresses of a session for its client. They carry the session's own secret, never the API token. */
export function sessionUrls(base: PublicBase, id: string, secret: string): SessionUrls {
  const query = `?token=${encodeURIComponent(secret)}`;
  return {
    connect: `${base.ws}/session/connect/${id}${query}`,
    stop: `${base.http}/session/${id}${query}`,
    browserQL: `${base.http}/session/bql/${id}${query}`,
  };
}

/** The session each request was admitted to, handed from a route's admission check to its handler. */
const admitted = new WeakMap<IncomingMessage, Session>();

/**
 * Builds the admission check of a session-scoped route. These routes are registered with
 * `auth: false` because the server only knows how to check the API token; the server runs this
 * check before the call is queued, so a caller without the credential never takes or waits for a
 * slot. In order: the session must exist, the caller must hold its secret or the API token, and
 * the query must be one the route accepts.
 */
function admission(sessions: SessionManager, assertQuery: (query: URLSearchParams) => void) {
  return async (ctx: RequestContext): Promise<void> => {
    await sessions.ready();
    const { config } = ctx.services;
    const id = ctx.params.id ?? '';
    const session = SESSION_ID.test(id) ? sessions.get(id) : null;
    if (!session) throw new NotFound('No session has that id; it may have expired or been stopped.');
    const isOperator = config.token === null || tokenMatches(config.token, ctx.token);
    // The server counts this refusal in its metrics, as it does for a wrong API token.
    if (!isOperator && !sessions.secretMatches(session, ctx.token)) {
      throw new Unauthorized('Missing or invalid session token.');
    }
    assertQuery(ctx.query);
    admitted.set(ctx.req, session);
  };
}

/** The session this request was admitted to. A request that nothing admitted is refused, never served. */
function admittedSession(ctx: RequestContext): Session {
  const session = admitted.get(ctx.req);
  if (!session) throw new Unauthorized('Missing or invalid session token.');
  return session;
}

/**
 * A session's browser is described once, when the session is created, and may already be running
 * when a client arrives. Launch parameters on the URL could not be honoured, so they are refused.
 */
function assertNoLaunchParams(query: URLSearchParams, dataDir: string): void {
  for (const name of new Set(query.keys())) {
    if (OWN_PARAMS.has(name)) continue;
    if (LAUNCH_PARAMS.has(name) || name.startsWith('--')) {
      throw new BadRequest(
        `Query parameter "${name}" cannot be used on a session. Launch settings are fixed when the session is created; send them in the POST /session body.`,
      );
    }
    // Anything else is unknown or proprietary; the launch parser already has the wording for both.
    parseLaunchQuery(new URLSearchParams([[name, query.get(name) ?? '']]), {
      kind: 'chromium',
      protocol: 'cdp',
      dataDir,
    });
    throw new BadRequest(`Unknown query parameter "${name}".`);
  }
}

export function registerSessionRoutes(services: AppServices, sessions: SessionManager, profiles: ProfileStore): void {
  const { routes, config, browsers } = services;
  const assertNoLaunchQuery = (query: URLSearchParams): void => assertNoLaunchParams(query, config.dataDir);

  routes.addHttp({
    id: 'sessions.create',
    method: 'POST',
    paths: ['/session'],
    summary: 'Create a long-lived session with its own stored browser data and a lifetime.',
    tag: TAG,
    status: 'partial',
    notes:
      `At most ${MAX_SESSIONS} sessions exist at once; ttl may be up to ${MAX_SESSION_TTL_MS / DAY_MS} days and processKeepAlive up to ${MAX_KEEP_ALIVE_MS / DAY_MS} day. ` +
      'The returned addresses carry a secret that belongs to this session only. headless defaults to true. ' +
      'Only an external proxy is available. Fields that need a built-in proxy network, session replay, fingerprint emulation, ' +
      'stored extensions, certificate or secret stores, navigation allow-lists or a start URL answer 400. ' +
      'cloudEndpointId is always null and routingBase is the address of this server.',
    bodySchema: SESSION_BODY_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const settings = readSessionBody(parseJson(await ctx.body()));
      browsers.registry.require(settings.launch.browser);
      if (settings.profile !== null) {
        const profile = assertProfileName(settings.profile);
        if (!(await profiles.has(profile))) throw new NotFound(`No saved profile is named "${profile}".`);
      }
      const { session, secret } = await sessions.create(settings);
      const base = services.publicBase(ctx.req);
      const { connect, stop, browserQL } = sessionUrls(base, session.id, secret);
      sendJson(
        ctx.res,
        200,
        { id: session.id, connect, ttl: session.ttl, stop, browserQL, cloudEndpointId: null, routingBase: base.http },
        { 'Cache-Control': 'no-store' },
      );
    },
  });

  routes.addWs({
    id: 'sessions.connect',
    paths: ['/session/connect/:id'],
    summary: "Attach a DevTools-protocol client to a session's browser, starting the browser when needed.",
    tag: TAG,
    status: 'stable',
    notes:
      'One client at a time; a second one is refused with 429. Accepts the session secret or the API token. ' +
      'The only query parameters are token and timeout. Cookies and localStorage survive between connections; ' +
      'open pages survive only while processKeepAlive keeps the process running.',
    auth: false,
    session: true,
    authorize: admission(sessions, assertNoLaunchQuery),
    handler: async (ctx) => {
      const session = admittedSession(ctx);
      await sessions.withBrowser(session, { routePath: ctx.path, initialConnectUrl: ctx.path }, (browser) =>
        runCdpSession({ ctx, browser }),
      );
    },
  });

  routes.addHttp({
    id: 'sessions.stop',
    method: 'DELETE',
    paths: ['/session/:id'],
    summary: 'Stop a session: disconnect its client, close its browser and delete its stored data.',
    tag: TAG,
    status: 'stable',
    notes:
      'Accepts the session secret or the API token. A connected client is always disconnected; "force" is accepted for compatibility and changes nothing.',
    auth: false,
    authorize: admission(sessions, (query) => {
      assertAllowedQuery(query, ['token', 'force']);
      boolParam(query, 'force');
    }),
    handler: async (ctx) => {
      const session = admittedSession(ctx);
      const removed = await sessions.stop(session);
      sendJson(ctx.res, 200, {
        success: true,
        message: removed
          ? 'The session was stopped and its data was deleted.'
          : 'The session was stopped. Its data directory could not be removed yet; the server keeps retrying.',
        id: session.id,
      });
    },
  });

  routes.addHttp({
    id: 'sessions.bql',
    method: 'POST',
    paths: ['/session/bql/:id'],
    summary: "Run a query-language document against a session's browser.",
    tag: TAG,
    status: 'partial',
    notes:
      'Answers 501 when the query-language module is not loaded. Accepts the session secret or the API token. ' +
      'Refused with 429 while a client is attached to the session. Verified with a stand-in executor only.',
    auth: false,
    session: true,
    bodySchema: BQL_BODY_SCHEMA,
    authorize: admission(sessions, assertNoLaunchQuery),
    handler: async (ctx) => {
      const session = admittedSession(ctx);
      const executor = services.bql;
      if (!executor) throw new NotImplemented('The query language is not available on this server.');
      const request = validateBqlBody(parseJson(await ctx.body()));
      const result = await sessions.withBrowser(
        session,
        { routePath: ctx.path, initialConnectUrl: ctx.path },
        (browser) => executor.run(request, { browser, base: services.publicBase(ctx.req), signal: ctx.signal }),
      );
      sendJson(ctx.res, 200, result);
    },
  });
}
