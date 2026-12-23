import type { LaunchOptions } from '../browsers/launch-options.ts';
import { parseLaunchQuery } from '../browsers/launch-options.ts';
import { withPuppeteerBrowser, type PuppeteerSession } from '../browsers/puppeteer-session.ts';
import type { BrowserKind } from '../browsers/registry.ts';
import { parseJson } from '../core/http.ts';
import type { HttpContext, RouteStatus } from '../core/router.ts';
import type { AppServices } from '../core/services.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { DownloadControl } from './download-control.ts';

/** Browsers a REST call can ask for with a path prefix; no prefix means Chromium. */
const PREFIXED_KINDS: readonly BrowserKind[] = ['chromium', 'chrome', 'edge'];

export interface RestRequest<B> {
  ctx: HttpContext;
  launch: LaunchOptions;
  body: B;
}

export interface RestEndpoint<B> {
  /** Last path segment, and the route id after `rest.`. */
  name: string;
  summary: string;
  status: RouteStatus;
  notes?: string;
  bodySchema: JsonSchema;
  stealthByDefault?: boolean;
  /** Replaces the default body reader, which expects a JSON document matching `bodySchema`. */
  readBody?: (ctx: HttpContext) => Promise<B>;
  handle(request: RestRequest<B>): Promise<void>;
}

export function restPaths(name: string): string[] {
  return [`/${name}`, ...PREFIXED_KINDS.map((kind) => `/${kind}/${name}`)];
}

function kindOf(path: string): BrowserKind {
  const prefix = path.split('/').find((segment) => segment !== '');
  return PREFIXED_KINDS.find((kind) => kind === prefix) ?? 'chromium';
}

/** Registers one REST operation at its four paths, with the query and body checks every operation shares. */
export function registerRestEndpoint<B>(services: AppServices, endpoint: RestEndpoint<B>): void {
  const validate = compileValidator<B>(endpoint.bodySchema);

  services.routes.addHttp({
    id: `rest.${endpoint.name}`,
    method: 'POST',
    paths: restPaths(endpoint.name),
    summary: endpoint.summary,
    tag: 'REST',
    status: endpoint.status,
    ...(endpoint.notes ? { notes: endpoint.notes } : {}),
    session: true,
    bodySchema: endpoint.bodySchema,
    handler: async (ctx) => {
      const launch = parseLaunchQuery(ctx.query, {
        kind: kindOf(ctx.path),
        protocol: 'cdp',
        dataDir: services.config.dataDir,
        stealthByDefault: endpoint.stealthByDefault ?? false,
        // With ALLOW_GET the server reads the body from this parameter, so it is not a stray one.
        extraParams: ctx.req.method === 'GET' ? ['body'] : [],
      });
      const body = endpoint.readBody ? await endpoint.readBody(ctx) : validate(parseJson(await ctx.body()));
      await endpoint.handle({ ctx, launch, body });
    },
  });
}

export interface RestSession extends PuppeteerSession {
  /** The browser refuses downloads unless the operation asks for them through this. */
  downloads: DownloadControl;
}

/**
 * Launches the browser for a REST call and closes it afterwards. The session time limit and a
 * client that hangs up both end the driver connection through `ctx.signal`.
 */
export function withRestBrowser<T>(
  request: RestRequest<unknown>,
  work: (session: RestSession) => Promise<T>,
): Promise<T> {
  const { ctx, launch } = request;
  const limit = ctx.services.config.timeoutMs;
  return withPuppeteerBrowser(
    ctx.services.browsers,
    launch,
    // The path alone: the query can carry a token, proxy credentials or a whole request body.
    { routePath: ctx.path, initialConnectUrl: ctx.path },
    async (session) => work({ ...session, downloads: await DownloadControl.refusing(session.managed) }),
    // A single protocol call may legitimately last as long as the session is allowed to.
    { signal: ctx.signal, protocolTimeoutMs: limit > 0 ? limit + 5000 : 0 },
  );
}
