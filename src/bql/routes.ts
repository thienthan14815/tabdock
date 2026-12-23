import { LAUNCH_QUERY_PARAMS, parseLaunchQuery } from '../browsers/launch-options.ts';
import type { BrowserKind } from '../browsers/registry.ts';
import { assertAllowedQuery, boolParam, parseJson, sendJson } from '../core/http.ts';
import type { HttpContext } from '../core/router.ts';
import type { AppServices, BqlRequest } from '../core/services.ts';
import { BadRequest, Forbidden, HttpError, NotFound } from '../errors.ts';
import { prepare, type PreparedDocument } from './engine/prepare.ts';
import { requestError, type ResultError } from './errors.ts';
import type { DocumentExecutor } from './executor.ts';
import { MAX_DOCUMENT_CHARS } from './limits.ts';
import { UNSUPPORTED_STEPS } from './resolvers/unsupported.ts';

const TAG = 'Query language';

const BODY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['query'],
  properties: {
    query: {
      type: 'string',
      maxLength: MAX_DOCUMENT_CHARS,
      description: 'A GraphQL document with a mutation or a query.',
    },
    variables: {
      type: ['object', 'null'],
      description: 'Values for the variables the document declares.',
    },
    operationName: {
      type: ['string', 'null'],
      description: 'Which operation to run when the document holds more than one.',
    },
  },
};

const GAPS =
  'Subscriptions are declared but cannot be run: they need a streaming transport. ' +
  `Steps that depend on an outside service are part of the schema and fail on their own with a reason: ${Object.keys(UNSUPPORTED_STEPS).join(', ')}. ` +
  'The "regex" filters of reject and fulfill, and the "origin" of authenticate, are refused. ' +
  'liveURL needs the live-view module. ' +
  'A document that cannot be run at all (bad JSON, syntax or validation error, too large) is answered with status 400 and an "errors" list.';

interface BqlRoute {
  name: string;
  summary: string;
  paths: string[];
  kind: BrowserKind;
  stealthByDefault: boolean;
}

const LAUNCHING_ROUTES: BqlRoute[] = [
  {
    name: 'chromium',
    summary: 'Run a browser-automation document in a new Chromium.',
    paths: ['/chromium/bql', '/bql'],
    kind: 'chromium',
    stealthByDefault: false,
  },
  {
    name: 'chrome',
    summary: 'Run a browser-automation document in a new Chrome.',
    paths: ['/chrome/bql'],
    kind: 'chrome',
    stealthByDefault: false,
  },
  {
    name: 'edge',
    summary: 'Run a browser-automation document in a new Edge.',
    paths: ['/edge/bql'],
    kind: 'edge',
    stealthByDefault: false,
  },
  {
    name: 'stealth',
    summary: 'Run a browser-automation document in a new Chromium with stealth on unless turned off.',
    paths: ['/stealth/bql'],
    kind: 'chromium',
    stealthByDefault: true,
  },
];

type ReadOutcome = { ok: true; request: BqlRequest } | { ok: false; errors: ResultError[] };

function refuse(message: string): ReadOutcome {
  return { ok: false, errors: [requestError('BAD_REQUEST', message)] };
}

/** Reads the JSON body of a request. What is wrong with it is said in the form a GraphQL client expects. */
function readRequest(raw: Buffer): ReadOutcome {
  let body: unknown;
  try {
    body = parseJson(raw);
  } catch (error) {
    if (error instanceof HttpError) return refuse(error.message);
    throw error;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return refuse('The request body must be a JSON object with a "query" string.');
  }
  const { query, variables, operationName } = body as Record<string, unknown>;
  if (typeof query !== 'string') {
    return refuse('"query" is required and must be a string holding a GraphQL document.');
  }
  // Some clients send an empty string where they have no variables or operation name.
  const hasVariables = variables !== undefined && variables !== null && variables !== '';
  if (hasVariables && (typeof variables !== 'object' || Array.isArray(variables))) {
    return refuse('"variables" must be a JSON object.');
  }
  const hasOperationName = operationName !== undefined && operationName !== null && operationName !== '';
  if (hasOperationName && typeof operationName !== 'string') {
    return refuse('"operationName" must be a string.');
  }
  return {
    ok: true,
    request: {
      query,
      ...(hasVariables ? { variables: variables as Record<string, unknown> } : {}),
      operationName: hasOperationName ? (operationName as string) : null,
    },
  };
}

/** Reads and checks the document of a request. Answers 400 itself and returns null when it cannot be run. */
async function readDocument(ctx: HttpContext): Promise<PreparedDocument | null> {
  const read = readRequest(await ctx.body());
  if (!read.ok) {
    sendJson(ctx.res, 400, { errors: read.errors });
    return null;
  }
  const outcome = prepare(read.request);
  if (!outcome.ok) {
    sendJson(ctx.res, 400, { errors: outcome.errors });
    return null;
  }
  return outcome.prepared;
}

export function registerBqlRoutes(services: AppServices, executor: DocumentExecutor): void {
  for (const route of LAUNCHING_ROUTES) {
    services.routes.addHttp({
      id: `bql.${route.name}`,
      method: 'POST',
      paths: route.paths,
      summary: route.summary,
      tag: TAG,
      status: 'partial',
      notes: GAPS,
      session: true,
      bodySchema: BODY_SCHEMA,
      handler: async (ctx) => {
        const launch = parseLaunchQuery(ctx.query, {
          kind: route.kind,
          protocol: 'cdp',
          dataDir: services.config.dataDir,
          stealthByDefault: route.stealthByDefault,
          extraParams: ['blockConsentModals'],
        });
        if (boolParam(ctx.query, 'blockConsentModals') === true) {
          throw new BadRequest(
            'Query parameter "blockConsentModals" cannot be turned on: this server has no consent-dialog blocker. Leave it out or set it to false.',
          );
        }
        const prepared = await readDocument(ctx);
        if (!prepared) return;
        const result = await executor.runFresh(
          prepared,
          launch,
          // The path alone: the query can carry a token or proxy credentials.
          { routePath: ctx.path, initialConnectUrl: ctx.path },
          { base: services.publicBase(ctx.req), signal: ctx.signal },
        );
        sendJson(ctx.res, 200, result);
      },
    });
  }

  services.routes.addHttp({
    id: 'bql.reconnect',
    method: 'POST',
    paths: ['/chromium/bql/reconnect/:id'],
    summary: 'Run a browser-automation document in a browser that an earlier document kept with its reconnect step.',
    tag: TAG,
    status: 'partial',
    notes:
      'The document continues on the page the earlier one ended on. Launch parameters are accepted and have no effect, because the browser is already running. ' +
      GAPS,
    session: true,
    bodySchema: BODY_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, [...LAUNCH_QUERY_PARAMS, 'auth']);
      const id = ctx.params.id ?? '';
      const browser = services.browsers.get(id);
      if (!browser || browser.protocol !== 'cdp' || browser.keepAliveUntil === null) {
        throw new NotFound(`No browser is waiting for a reconnect under the id "${id.slice(0, 100)}".`);
      }
      if (browser.reconnectAuth !== null && ctx.query.get('auth') !== browser.reconnectAuth) {
        throw new Forbidden('The "auth" value does not match the one this browser was kept with.');
      }
      const prepared = await readDocument(ctx);
      if (!prepared) return;
      const result = await executor.runExisting(prepared, browser, {
        base: services.publicBase(ctx.req),
        signal: ctx.signal,
      });
      sendJson(ctx.res, 200, result);
    },
  });
}
