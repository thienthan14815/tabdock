import { LAUNCH_QUERY_PARAMS, parseLaunchQuery } from '../browsers/launch-options.ts';
import type { BrowserKind } from '../browsers/registry.ts';
import { ExtensionError } from '../cdp/extensions.ts';
import { openUpstream, pipeSockets } from '../cdp/pipe.ts';
import { runCdpSession } from '../cdp/proxy.ts';
import { assertAllowedQuery } from '../core/http.ts';
import type { WsContext } from '../core/router.ts';
import type { AppServices } from '../core/services.ts';
import { Forbidden, NotFound } from '../errors.ts';

interface CdpLaunchRoute {
  paths: string[];
  kind: BrowserKind;
  stealth: boolean;
  label: string;
}

const CDP_LAUNCH_ROUTES: CdpLaunchRoute[] = [
  { paths: ['/', '/chromium'], kind: 'chromium', stealth: false, label: 'Chromium' },
  { paths: ['/chrome'], kind: 'chrome', stealth: false, label: 'Chrome' },
  { paths: ['/edge'], kind: 'edge', stealth: false, label: 'Edge' },
  { paths: ['/stealth', '/chromium/stealth'], kind: 'chromium', stealth: true, label: 'Chromium (stealth)' },
  { paths: ['/chrome/stealth'], kind: 'chrome', stealth: true, label: 'Chrome (stealth)' },
];

const PLAYWRIGHT_KINDS: BrowserKind[] = ['chromium', 'chrome', 'edge', 'firefox', 'webkit'];

const DEFAULT_RECONNECT_MS = 30_000;

const REDACTED = '<redacted>';

function withoutProxyCredentials(value: string): string {
  try {
    const proxy = new URL(value.includes('://') ? value : `http://${value}`);
    if (proxy.username === '' && proxy.password === '') return value;
    proxy.username = '';
    proxy.password = '';
    return proxy.toString().replace(/\/$/, '');
  } catch {
    return REDACTED;
  }
}

/** The request URL as shown in listings: no token, no proxy credentials, no reconnect secret. */
export function redactUrl(url: URL): string {
  const query = new URLSearchParams(url.search);
  for (const name of ['token', 'auth']) {
    if (query.has(name)) query.set(name, REDACTED);
  }
  const proxy = query.get('externalProxyServer');
  if (proxy !== null) query.set('externalProxyServer', withoutProxyCredentials(proxy));
  // The launch document can carry proxy credentials too, in either of its two encodings.
  const launch = query.get('launch');
  if (launch !== null && /proxy|password/i.test(`${launch} ${Buffer.from(launch, 'base64').toString('latin1')}`)) {
    query.set('launch', REDACTED);
  }
  const text = query.toString();
  return text ? `${url.pathname}?${text}` : url.pathname;
}

function leaseExisting(ctx: WsContext, id: string) {
  const browser = ctx.services.browsers.get(id);
  if (!browser) throw new NotFound(`No running browser has the id "${id}".`);
  if (browser.protocol !== 'cdp') throw new NotFound('That browser does not speak the DevTools protocol.');
  return ctx.services.browsers.lease(browser);
}

export function registerWsRoutes(services: AppServices): void {
  const { routes, browsers, config } = services;

  for (const entry of CDP_LAUNCH_ROUTES) {
    routes.addWs({
      id: `ws.cdp.${entry.kind}${entry.stealth ? '.stealth' : ''}`,
      summary: `Start ${entry.label} and connect with a DevTools-protocol client.`,
      tag: 'WebSocket',
      status: entry.stealth ? 'partial' : 'stable',
      ...(entry.stealth
        ? {
            notes:
              'Stealth hides the automation flag and the headless marker only. It is not an anti-detection system.',
          }
        : {}),
      paths: entry.paths,
      session: true,
      handler: async (ctx) => {
        const options = parseLaunchQuery(ctx.query, {
          kind: entry.kind,
          protocol: 'cdp',
          dataDir: config.dataDir,
          stealthByDefault: entry.stealth,
        });
        const lease = await browsers.acquire(options, { routePath: ctx.path, initialConnectUrl: redactUrl(ctx.url) });
        try {
          await runCdpSession({ ctx, browser: lease.browser });
        } finally {
          await lease.release();
        }
      },
    });
  }

  for (const kind of PLAYWRIGHT_KINDS) {
    routes.addWs({
      id: `ws.playwright.${kind}`,
      summary: `Start ${kind} and connect with Playwright's own protocol (browserType.connect).`,
      tag: 'WebSocket',
      status: 'stable',
      notes: 'The client must use the same Playwright minor version as the server; see /meta.',
      paths: [`/${kind}/playwright`],
      session: true,
      handler: async (ctx) => {
        const options = parseLaunchQuery(ctx.query, { kind, protocol: 'playwright', dataDir: config.dataDir });
        const lease = await browsers.acquire(options, { routePath: ctx.path, initialConnectUrl: redactUrl(ctx.url) });
        try {
          const userAgent = ctx.req.headers['user-agent'];
          const upstream = await openUpstream(lease.browser.wsEndpoint, userAgent ? { 'User-Agent': userAgent } : {});
          let client;
          try {
            client = await ctx.accept();
          } catch (error) {
            upstream.terminate();
            throw error;
          }
          await pipeSockets({ client, upstream, signal: ctx.signal, heartbeatMs: config.heartbeatIntervalMs });
        } finally {
          await lease.release();
        }
      },
    });
  }

  routes.addWs({
    id: 'ws.devtools.browser',
    summary: 'Connect to a browser that is already running, by its id.',
    tag: 'WebSocket',
    status: 'stable',
    paths: ['/devtools/browser/:id'],
    session: true,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, LAUNCH_QUERY_PARAMS);
      const lease = leaseExisting(ctx, ctx.params.id ?? '');
      try {
        await runCdpSession({ ctx, browser: lease.browser });
      } finally {
        await lease.release();
      }
    },
  });

  routes.addWs({
    id: 'ws.devtools.page',
    summary: 'Connect to a single page of a running browser, by its target id.',
    tag: 'WebSocket',
    status: 'stable',
    paths: ['/devtools/page/:id'],
    session: true,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, LAUNCH_QUERY_PARAMS);
      const targetId = ctx.params.id ?? '';
      const found = await browsers.findPage(targetId);
      if (!found) throw new NotFound(`No open page has the id "${targetId}".`);
      const lease = browsers.lease(found.browser);
      try {
        await runCdpSession({
          ctx,
          browser: lease.browser,
          upstreamUrl: `ws://127.0.0.1:${found.browser.port}/devtools/page/${encodeURIComponent(targetId)}`,
        });
      } finally {
        await lease.release();
      }
    },
  });

  routes.addWs({
    id: 'ws.reconnect',
    summary: 'Reconnect to a browser that was kept alive with the reconnect command.',
    tag: 'WebSocket',
    status: 'stable',
    paths: ['/reconnect/:id', '/chromium/stealth/reconnect/:id'],
    session: true,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, [...LAUNCH_QUERY_PARAMS, 'auth']);
      const id = ctx.params.id ?? '';
      const browser = browsers.get(id);
      if (!browser || browser.protocol !== 'cdp' || browser.keepAliveUntil === null) {
        throw new NotFound(`No browser is waiting for a reconnect under the id "${id}".`);
      }
      if (browser.reconnectAuth !== null && ctx.query.get('auth') !== browser.reconnectAuth) {
        throw new Forbidden('The "auth" value does not match the one given to the reconnect command.');
      }
      const lease = browsers.lease(browser);
      try {
        await runCdpSession({ ctx, browser: lease.browser });
      } finally {
        await lease.release();
      }
    },
  });

  services.extensions.register('solveCaptcha', async () => ({
    ok: false,
    captchaFound: false,
    solveAttempted: false,
    solved: false,
    message: 'CAPTCHA solving is not part of this server.',
    error: 'NotSupported',
  }));

  services.extensions.register('reconnect', async ({ browser, params, connection }) => {
    const fallback = config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_RECONNECT_MS;
    const timeout = params.timeout === undefined ? fallback : params.timeout;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      throw new ExtensionError('"timeout" must be a positive number of milliseconds.', -32602);
    }
    if (params.auth !== undefined && typeof params.auth !== 'string') {
      throw new ExtensionError('"auth" must be a string.', -32602);
    }
    const auth = params.auth ?? null;
    if (!browsers.keepAlive(browser, timeout)) {
      return { error: 'Too many browsers are already being kept alive.', browserWSEndpoint: null, auth };
    }
    browser.reconnectAuth = auth;
    // No query string here: clients append `?token=...` (and `&auth=...` when they set one).
    return { error: null, auth, browserWSEndpoint: `${connection.wsBase}/reconnect/${browser.id}` };
  });
}
