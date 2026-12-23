import { defaultLaunchOptions, describeLaunchOptions, parseLaunchQuery } from '../browsers/launch-options.ts';
import type { ManagedBrowser, PageTarget } from '../browsers/manager.ts';
import { sendEmpty, sendJson } from '../core/http.ts';
import { dependencyVersion } from '../core/paths.ts';
import type { AppServices, PublicBase } from '../core/services.ts';
import { NotFound, ServerError } from '../errors.ts';
import { redactUrl } from './ws.ts';

const NEW_TAB_GRACE_MS = 30_000;

function withoutQuery(url: string | null): string | null {
  if (!url) return null;
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

function describePage(page: PageTarget, browser: ManagedBrowser, base: PublicBase) {
  const host = base.ws.replace(/^wss?:\/\//, '');
  const scheme = base.ws.startsWith('wss:') ? 'wss' : 'ws';
  return {
    description: page.description,
    devtoolsFrontendUrl: page.devtoolsFrontendUrl.replace(/\bwss?=[^&]+/, `${scheme}=${host}/devtools/page/${page.id}`),
    id: page.id,
    title: page.title,
    type: 'page',
    url: page.url,
    webSocketDebuggerUrl: `${base.ws}/devtools/page/${page.id}`,
    browserId: browser.id,
    browserWSEndpoint: `${base.ws}/devtools/browser/${browser.id}`,
    port: new URL(base.http).port,
    trackingId: browser.options.trackingId,
  };
}

function describeBrowser(browser: ManagedBrowser, base: PublicBase) {
  const now = Date.now();
  return {
    id: browser.id,
    browserId: browser.id,
    type: 'browser',
    browser: browser.kind,
    protocol: browser.protocol,
    initialConnectURL: browser.initialConnectUrl,
    routePath: browser.routePath,
    launchOptions: describeLaunchOptions(browser.options),
    numbConnected: browser.connections,
    running: browser.connections > 0,
    startedOn: browser.startedAt,
    timeAliveMs: now - browser.startedAt,
    ttl: browser.keepAliveUntil === null ? 0 : Math.max(0, browser.keepAliveUntil - now),
    isTempDataDir: browser.isTempDataDir,
    userDataDir: browser.userDataDir,
    trackingId: browser.options.trackingId,
    killURL: `${base.http}/kill/${browser.id}`,
  };
}

export function registerManagementRoutes(services: AppServices): void {
  const { routes, browsers, config, metrics, limiter, monitor } = services;
  const tag = 'Management';

  let cachedVersion: Promise<Record<string, unknown>> | null = null;
  let cachedProtocol: Promise<unknown> | null = null;

  /** Reads a loopback DevTools HTTP endpoint from a running browser, or from a short-lived one. */
  const fromAnyBrowser = async <T>(path: string): Promise<T> => {
    const read = async (browser: ManagedBrowser): Promise<T> => {
      const response = await fetch(`http://127.0.0.1:${browser.port}${path}`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new ServerError('The browser did not answer.');
      return (await response.json()) as T;
    };
    const running = browsers.list().find((browser) => browser.protocol === 'cdp' && !browser.isClosed);
    if (running) return read(running);
    const lease = await browsers.acquire(defaultLaunchOptions('chromium'), {
      routePath: path,
      initialConnectUrl: path,
    });
    try {
      return await read(lease.browser);
    } finally {
      await lease.release();
    }
  };

  const versionInfo = (): Promise<Record<string, unknown>> => {
    if (!cachedVersion) {
      const pending = fromAnyBrowser<Record<string, unknown>>('/json/version');
      cachedVersion = pending;
      pending.catch(() => {
        if (cachedVersion === pending) cachedVersion = null;
      });
    }
    return cachedVersion;
  };

  routes.addHttp({
    id: 'management.active',
    method: 'GET',
    paths: ['/active'],
    summary: 'Liveness check. Answers 204 while the server is running.',
    tag,
    status: 'stable',
    auth: false,
    handler: async ({ res }) => sendEmpty(res, 204),
  });

  routes.addHttp({
    id: 'management.config',
    method: 'GET',
    paths: ['/config'],
    summary: 'The effective configuration. The token is never included.',
    tag,
    status: 'stable',
    handler: async ({ res }) =>
      sendJson(res, 200, {
        allowCORS: config.cors.enabled,
        allowFileProtocol: config.allowFileProtocol,
        allowGetCalls: config.allowGet,
        concurrent: config.concurrent,
        data: config.dataDir,
        downloads: config.downloadDir,
        debug: config.logLevel,
        disableBlocklist: config.blocklistDisabled,
        external: config.external?.href ?? null,
        healthCheck: config.healthCheck,
        host: config.host,
        maxCPU: config.maxCpuPercent,
        maxMemory: config.maxMemoryPercent,
        maxPayloadSize: config.maxPayloadBytes,
        metricsJSONPath: config.metricsJsonPath,
        port: config.port,
        queued: config.queued,
        retries: 0,
        timeout: config.timeoutMs,
        token: config.token === null ? null : '<redacted>',
        errorAlertURL: withoutQuery(config.alerts.error),
        healthFailureURL: withoutQuery(config.alerts.failedHealth),
        queuedAlertURL: withoutQuery(config.alerts.queue),
        rejectAlertURL: withoutQuery(config.alerts.reject),
        timeoutAlertURL: withoutQuery(config.alerts.timeout),
      }),
  });

  routes.addHttp({
    id: 'management.metrics',
    method: 'GET',
    paths: ['/metrics'],
    summary: 'Session statistics in five-minute periods for the last seven days.',
    tag,
    status: 'stable',
    handler: async ({ res }) => sendJson(res, 200, metrics.snapshot()),
  });

  routes.addHttp({
    id: 'management.metrics-total',
    method: 'GET',
    paths: ['/metrics/total'],
    summary: 'Session statistics summed over every stored period.',
    tag,
    status: 'stable',
    handler: async ({ res }) => sendJson(res, 200, metrics.total()),
  });

  routes.addHttp({
    id: 'management.pressure',
    method: 'GET',
    paths: ['/pressure'],
    summary: 'Current load and whether the server can take another session.',
    tag,
    status: 'stable',
    handler: async ({ res }) => {
      const load = monitor.sample();
      const cpu = load.cpu === null ? null : Math.round(load.cpu * 100);
      const memory = load.memory === null ? null : Math.round(load.memory * 100);
      let reason = '';
      if (!limiter.hasCapacity) reason = 'full';
      else if (config.healthCheck && cpu !== null && cpu > config.maxCpuPercent) reason = 'cpu';
      else if (config.healthCheck && memory !== null && memory > config.maxMemoryPercent) reason = 'memory';
      const periods = metrics.snapshot();
      sendJson(res, 200, {
        pressure: {
          date: Date.now(),
          cpu,
          memory,
          isAvailable: reason === '',
          maxConcurrent: limiter.concurrent,
          maxQueued: limiter.maxQueued,
          queued: limiter.waiting,
          running: limiter.running,
          recentlyRejected: periods[periods.length - 1]?.rejected ?? 0,
          reason,
          message: reason === '' ? '' : `The server is not accepting new sessions (${reason}).`,
        },
      });
    },
  });

  routes.addHttp({
    id: 'management.sessions',
    method: 'GET',
    paths: ['/sessions'],
    summary: 'Running browsers and their open pages.',
    tag,
    status: 'stable',
    handler: async ({ req, res }) => {
      const base = services.publicBase(req);
      const entries: unknown[] = [];
      for (const browser of browsers.list()) {
        entries.push(describeBrowser(browser, base));
        for (const page of await browsers.pages(browser)) entries.push(describePage(page, browser, base));
      }
      sendJson(res, 200, entries);
    },
  });

  const kill = async (idOrTracking: string): Promise<number> => {
    const targets =
      idOrTracking === 'all'
        ? browsers.list()
        : [browsers.get(idOrTracking), ...browsers.findByTrackingId(idOrTracking)].filter(
            (browser): browser is ManagedBrowser => browser !== null,
          );
    await Promise.all(targets.map((browser) => browsers.close(browser)));
    return targets.length;
  };

  routes.addHttp({
    id: 'management.kill',
    method: 'GET',
    paths: ['/kill/:id'],
    summary: 'Close browsers by browser id or tracking id; "all" closes every browser.',
    tag,
    status: 'stable',
    handler: async ({ res, params }) => {
      const closed = await kill(params.id ?? '');
      if (closed === 0 && params.id !== 'all') throw new NotFound(`No browser matches "${params.id}".`);
      sendJson(res, 200, `Closed ${closed} browser${closed === 1 ? '' : 's'}.`);
    },
  });

  routes.addHttp({
    id: 'management.browser-delete',
    method: 'DELETE',
    paths: ['/browser/:id'],
    summary: 'Close one browser by its id.',
    tag,
    status: 'stable',
    handler: async ({ res, params }) => {
      const browser = browsers.get(params.id ?? '');
      if (!browser) throw new NotFound(`No browser has the id "${params.id}".`);
      await browsers.close(browser);
      sendEmpty(res, 204);
    },
  });

  routes.addHttp({
    id: 'management.meta',
    method: 'GET',
    paths: ['/meta'],
    summary: 'Versions of the server, the browsers it can start and the bundled drivers.',
    tag,
    status: 'stable',
    handler: async ({ res }) => {
      const available = browsers.registry.available();
      let chromium: string | null = null;
      if (available.chromium) {
        const browserField = (await versionInfo().catch(() => ({}) as Record<string, unknown>)).Browser;
        chromium = typeof browserField === 'string' ? (browserField.split('/')[1] ?? browserField) : null;
      }
      sendJson(res, 200, {
        version: services.version,
        chromium,
        chrome: available.chrome,
        edge: available.edge,
        firefox: available.firefox,
        webkit: available.webkit,
        playwright: [dependencyVersion('playwright-core')].filter(Boolean),
        puppeteer: [dependencyVersion('puppeteer-core')].filter(Boolean),
      });
    },
  });

  routes.addHttp({
    id: 'management.json-version',
    method: 'GET',
    paths: ['/json/version'],
    summary: 'DevTools version document, with the WebSocket address pointing at this server.',
    tag,
    status: 'stable',
    handler: async ({ req, res }) => {
      sendJson(res, 200, { ...(await versionInfo()), webSocketDebuggerUrl: services.publicBase(req).ws });
    },
  });

  routes.addHttp({
    id: 'management.json-protocol',
    method: 'GET',
    paths: ['/json/protocol'],
    summary: 'The DevTools protocol description of the default browser.',
    tag,
    status: 'stable',
    handler: async ({ res }) => {
      if (!cachedProtocol) {
        const pending = fromAnyBrowser<unknown>('/json/protocol');
        cachedProtocol = pending;
        pending.catch(() => {
          if (cachedProtocol === pending) cachedProtocol = null;
        });
      }
      sendJson(res, 200, await cachedProtocol);
    },
  });

  routes.addHttp({
    id: 'management.json-list',
    method: 'GET',
    paths: ['/json/list', '/json'],
    summary: 'Open pages across every running browser.',
    tag,
    status: 'stable',
    handler: async ({ req, res }) => {
      const base = services.publicBase(req);
      const pages: unknown[] = [];
      for (const browser of browsers.list()) {
        for (const page of await browsers.pages(browser)) pages.push(describePage(page, browser, base));
      }
      sendJson(res, 200, pages);
    },
  });

  routes.addHttp({
    id: 'management.json-new',
    method: 'PUT',
    paths: ['/json/new'],
    summary: 'Start a browser with one blank page and return the page target to connect to.',
    tag,
    status: 'stable',
    notes: `The browser is closed if no client connects within ${NEW_TAB_GRACE_MS / 1000} seconds.`,
    handler: async ({ req, res, query, url }) => {
      const options = parseLaunchQuery(query, { kind: 'chromium', protocol: 'cdp', dataDir: config.dataDir });
      const lease = await browsers.acquire(options, { routePath: '/json/new', initialConnectUrl: redactUrl(url) });
      try {
        browsers.keepAlive(lease.browser, NEW_TAB_GRACE_MS);
        const response = await fetch(`http://127.0.0.1:${lease.browser.port}/json/new?about:blank`, {
          method: 'PUT',
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new ServerError('The browser could not open a new page.');
        const page = (await response.json()) as PageTarget;
        sendJson(res, 200, describePage(page, lease.browser, services.publicBase(req)));
      } catch (error) {
        await browsers.close(lease.browser);
        throw error;
      } finally {
        await lease.release();
      }
    },
  });
}
