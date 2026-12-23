import type { IncomingMessage } from 'node:http';
import type { BrowserManager, ManagedBrowser } from '../browsers/manager.ts';
import type { ExtensionRegistry } from '../cdp/extensions.ts';
import type { Config } from '../config.ts';
import type { LanguageModel } from '../llm/types.ts';
import type { Logger } from '../logger.ts';
import type { UrlGuard } from '../net/url-guard.ts';
import type { Alerts } from './alerts.ts';
import type { Limiter } from './limiter.ts';
import type { Metrics } from './metrics.ts';
import type { Monitor } from './monitor.ts';
import type { RouteRegistry } from './router.ts';

/** Public origin of the server as a given client reached it. No trailing slash. */
export interface PublicBase {
  http: string;
  ws: string;
}

export interface BqlRequest {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string | null;
}

export interface BqlResult {
  data: Record<string, unknown> | null;
  errors?: Array<{ message: string; path?: Array<string | number>; [key: string]: unknown }>;
}

/** Provided by the query-language module so other modules can run documents on a browser they own. */
export interface BqlExecutor {
  run(
    request: BqlRequest,
    target: { browser: ManagedBrowser; base: PublicBase; signal: AbortSignal },
  ): Promise<BqlResult>;
}

/** Provided by the live-view module so other modules can share a page with a person. */
export interface LiveService {
  /**
   * Creates a shareable live view of a page. `options` uses the same names as the `liveURL`
   * protocol command and is validated by the live-view module.
   */
  create(
    browser: ManagedBrowser,
    targetId: string,
    options: Record<string, unknown>,
    base: PublicBase,
  ): Promise<{ liveURL: string; liveURLId: string }>;
  close(liveURLId: string): Promise<boolean>;
}

export interface AppServices {
  readonly config: Config;
  readonly logger: Logger;
  readonly version: string;
  readonly startedAt: number;
  readonly routes: RouteRegistry;
  readonly limiter: Limiter;
  readonly metrics: Metrics;
  readonly monitor: Monitor;
  readonly alerts: Alerts;
  readonly urlGuard: UrlGuard;
  readonly browsers: BrowserManager;
  readonly extensions: ExtensionRegistry;
  /** Set by the query-language module during registration. */
  bql: BqlExecutor | null;
  /** Set by the live-view module during registration. */
  live: LiveService | null;
  /**
   * The language model the operator configured, or null. A feature that needs one refuses the
   * request when this is null.
   */
  llm: LanguageModel | null;
  publicBase(req: IncomingMessage): PublicBase;
  /**
   * Address of this server as seen from the machine it runs on. Use it when a browser the server
   * started has to call back into the server; never return it to a client.
   */
  localBase(): PublicBase;
  /** Registers cleanup that runs when the server stops, before the remaining browsers are closed. */
  onShutdown(task: () => Promise<void>): void;
}

/** Every feature module exports a function of this shape from its `index.ts`. */
export type RegisterModule = (services: AppServices) => void;
