import { mkdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { BrowserManager } from './browsers/manager.ts';
import { guardServerDrivenBrowsers } from './browsers/puppeteer-session.ts';
import { BrowserRegistry } from './browsers/registry.ts';
import { ExtensionRegistry } from './cdp/extensions.ts';
import type { Config } from './config.ts';
import { Alerts } from './core/alerts.ts';
import { Limiter } from './core/limiter.ts';
import { Metrics } from './core/metrics.ts';
import { Monitor } from './core/monitor.ts';
import { packageVersion } from './core/paths.ts';
import { RouteRegistry } from './core/router.ts';
import { Server } from './core/server.ts';
import type { AppServices, PublicBase } from './core/services.ts';
import { errorMessage } from './errors.ts';
import { createLogger, type Logger } from './logger.ts';
import { createLanguageModel } from './llm/index.ts';
import { UrlGuard } from './net/url-guard.ts';
import { registerRoutes } from './routes/index.ts';

export interface App {
  readonly services: AppServices;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
}

const GAUGE_INTERVAL_MS = 5000;
const HOST_HEADER = /^[A-Za-z0-9.\-:[\]]{1,255}$/;

export async function createApp(config: Config, overrides: { logger?: Logger } = {}): Promise<App> {
  const logger = overrides.logger ?? createLogger({ level: config.logLevel, format: config.logFormat });
  await mkdir(config.dataDir, { recursive: true });
  await mkdir(config.downloadDir, { recursive: true });

  const metrics = new Metrics({ jsonPath: config.metricsJsonPath, logger: logger.child('metrics') });
  await metrics.load();
  const monitor = new Monitor();
  const alerts = new Alerts(config.alerts, logger.child('alerts'));

  const limiter = new Limiter(
    { concurrent: config.concurrent, queued: config.queued },
    {
      onQueued: () => {
        metrics.recordQueued();
        alerts.fire('queue');
      },
      onRejected: () => {
        metrics.recordRejected();
        alerts.fire('reject');
      },
      onSettled: ({ outcome, durationMs, error }) => {
        if (outcome === 'success') {
          metrics.recordSession('successful', durationMs);
        } else if (outcome === 'timeout') {
          metrics.recordSession('timedout', durationMs);
          alerts.fire('timeout');
        } else {
          metrics.recordSession('error', durationMs);
          if (outcome === 'error') alerts.fire('error', { error: errorMessage(error).slice(0, 500) });
        }
      },
    },
  );

  const shutdownTasks: Array<() => Promise<void>> = [];
  let server: Server | null = null;

  const publicBase = (req: Parameters<AppServices['publicBase']>[0]): PublicBase => {
    if (config.external) {
      const http = config.external.href.replace(/\/+$/, '');
      return { http, ws: http.replace(/^http/, 'ws') };
    }
    const header = req.headers.host ?? '';
    const host = HOST_HEADER.test(header) ? header : `localhost:${server?.address.port ?? config.port}`;
    return { http: `http://${host}`, ws: `ws://${host}` };
  };

  const localBase = (): PublicBase => {
    const address = server?.address;
    if (!address) throw new Error('The server is not listening yet.');
    const wildcard = address.address === '0.0.0.0' || address.address === '::';
    const loopback = address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
    const host = wildcard ? loopback : address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return { http: `http://${host}:${address.port}`, ws: `ws://${host}:${address.port}` };
  };

  const services: AppServices = {
    config,
    logger,
    version: packageVersion(),
    startedAt: Date.now(),
    routes: new RouteRegistry(),
    limiter,
    metrics,
    monitor,
    alerts,
    urlGuard: new UrlGuard({
      blocklistDisabled: config.blocklistDisabled,
      allowFileProtocol: config.allowFileProtocol,
    }),
    browsers: new BrowserManager(config, new BrowserRegistry(config.executables), logger.child('browsers')),
    extensions: new ExtensionRegistry(),
    bql: null,
    live: null,
    llm: createLanguageModel(config.providers),
    publicBase,
    localBase,
    onShutdown: (task) => {
      shutdownTasks.push(task);
    },
  };
  guardServerDrivenBrowsers(services.browsers, services.urlGuard);

  registerRoutes(services);
  server = new Server(services);
  const listener = server;

  const gauges = setInterval(() => {
    const load = monitor.sample();
    metrics.setGauges({ running: limiter.running, cpu: load.cpu, memory: load.memory });
  }, GAUGE_INTERVAL_MS);
  gauges.unref();

  let closing: Promise<void> | null = null;

  return {
    services,
    listen: async () => {
      monitor.start();
      return listener.listen();
    },
    close: () => {
      closing ??= (async () => {
        clearInterval(gauges);
        await listener.close();
        for (const task of shutdownTasks.reverse()) {
          try {
            await task();
          } catch (error) {
            logger.warn('A shutdown task failed', { error });
          }
        }
        await services.browsers.shutdown();
        monitor.stop();
        await metrics.flush();
        await alerts.settle();
      })();
      return closing;
    },
  };
}
