import { sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadRequest, NotImplemented, ServerError } from '../errors.ts';
import { schemaParts } from './body-schema.ts';
import { untilAborted } from './browser-errors.ts';
import { registerRestEndpoint, withRestBrowser } from './endpoint.ts';
import { guardBrowser } from './page-guard.ts';

interface PerformanceBody {
  url: string;
  config?: { extends?: 'lighthouse:default'; settings?: Record<string, unknown> };
  budgets?: unknown[];
}

type RunAudit = (
  url: string,
  flags: Record<string, unknown>,
  config?: Record<string, unknown>,
) => Promise<{ lhr?: unknown } | undefined>;

export interface Auditor {
  run: RunAudit;
  /** Category ids of the default configuration, for checking `onlyCategories`. */
  categories: string[];
}

const { record, TEXT, NON_EMPTY_TEXT, FLAG, MILLISECONDS, TEXT_MAP } = schemaParts;
const NUMBER = { type: 'number', minimum: 0 };
const TEXT_LIST = { type: 'array', items: TEXT };
const AUDIT_PACKAGE = 'lighthouse';

/**
 * Only data-valued settings are accepted. A full audit configuration can also name gatherers,
 * audits and plugins, which the audit tool loads as modules into the server process, and settings
 * that read or write files on the server; none of those may come from a request.
 */
const SETTINGS = record({
  onlyCategories: TEXT_LIST,
  onlyAudits: TEXT_LIST,
  skipAudits: TEXT_LIST,
  formFactor: { enum: ['mobile', 'desktop'] },
  throttlingMethod: { enum: ['devtools', 'simulate', 'provided'] },
  throttling: record({
    rttMs: NUMBER,
    throughputKbps: NUMBER,
    requestLatencyMs: NUMBER,
    downloadThroughputKbps: NUMBER,
    uploadThroughputKbps: NUMBER,
    cpuSlowdownMultiplier: NUMBER,
  }),
  screenEmulation: record({ mobile: FLAG, width: NUMBER, height: NUMBER, deviceScaleFactor: NUMBER, disabled: FLAG }),
  emulatedUserAgent: { type: ['string', 'boolean'] },
  locale: TEXT,
  maxWaitForFcp: MILLISECONDS,
  maxWaitForLoad: MILLISECONDS,
  pauseAfterFcpMs: MILLISECONDS,
  pauseAfterLoadMs: MILLISECONDS,
  networkQuietThresholdMs: MILLISECONDS,
  cpuQuietThresholdMs: MILLISECONDS,
  disableStorageReset: FLAG,
  disableFullPageScreenshot: FLAG,
  extraHeaders: TEXT_MAP,
  blockedUrlPatterns: TEXT_LIST,
});

const PERFORMANCE_SCHEMA = record(
  {
    url: NON_EMPTY_TEXT,
    config: record({ extends: { enum: ['lighthouse:default'] }, settings: SETTINGS }),
    budgets: { type: 'array', items: { type: 'object' } },
  },
  ['url'],
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Loads the optional audit package by name. The name always comes from this module; it is a
 * parameter so the "not installed" answer can be exercised.
 */
export async function loadAuditor(packageName: string = AUDIT_PACKAGE): Promise<Auditor> {
  let loaded: unknown;
  try {
    // Named through a variable so type checking does not depend on an optional package.
    loaded = await import(packageName);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new NotImplemented(
      `This operation needs the optional "${packageName}" package, which is not installed on this server.`,
    );
  }
  if (!isRecord(loaded) || typeof loaded.default !== 'function') {
    throw new NotImplemented(`The installed "${packageName}" package does not have the expected interface.`);
  }
  const defaults = isRecord(loaded.defaultConfig) ? loaded.defaultConfig.categories : null;
  return { run: loaded.default as RunAudit, categories: isRecord(defaults) ? Object.keys(defaults) : [] };
}

function checkRequest(body: PerformanceBody, auditor: Auditor): void {
  if ((body.budgets ?? []).length > 0) {
    throw new BadRequest('"budgets" is not supported: the audit tool this server uses no longer evaluates budgets.');
  }
  const wanted = body.config?.settings?.onlyCategories;
  if (!Array.isArray(wanted) || auditor.categories.length === 0) return;
  const unknown = wanted.filter((category) => !auditor.categories.includes(String(category)));
  if (unknown.length > 0) {
    throw new BadRequest(
      `Unknown categories in config.settings.onlyCategories: ${unknown.join(', ')}. Available: ${auditor.categories.join(', ')}.`,
    );
  }
}

export function registerPerformance(services: AppServices): void {
  registerRestEndpoint<PerformanceBody>(services, {
    name: 'performance',
    summary: 'Audit a URL with Lighthouse and return the result as JSON.',
    status: 'partial',
    notes:
      'Needs the optional lighthouse package (501 without it). "config" accepts "extends": "lighthouse:default" and ' +
      'a fixed set of "settings"; custom gatherers, audits, plugins and file-based settings are refused because ' +
      'they would load code or touch files in the server process. "budgets" is refused. The audit opens its own ' +
      'page, so the destination check on its sub-requests is best effort.',
    bodySchema: PERFORMANCE_SCHEMA,
    handle: async (request) => {
      const { ctx, body } = request;
      const auditor = await loadAuditor();
      checkRequest(body, auditor);
      await services.urlGuard.assertNavigable(body.url);

      await withRestBrowser(request, async ({ browser, managed }) => {
        guardBrowser(browser, services.urlGuard);
        const audit = auditor.run(
          body.url,
          { port: managed.port, hostname: '127.0.0.1', output: 'json', logLevel: 'silent' },
          // The accepted settings only make sense on top of the default set of audits.
          body.config ? { extends: 'lighthouse:default', settings: body.config.settings ?? {} } : undefined,
        );
        let result: Awaited<ReturnType<RunAudit>>;
        try {
          // The audit cannot be cancelled; leaving here closes the browser, which ends it.
          result = await untilAborted(audit, ctx.signal);
        } catch (error) {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          const detail = error instanceof Error ? (error.message.split('\n')[0] ?? '').slice(0, 300) : 'unknown error';
          throw new ServerError(`The audit could not be completed: ${detail}`);
        }
        if (!result?.lhr) throw new ServerError('The audit finished without a result.');
        sendJson(ctx.res, 200, { data: result.lhr });
      });
    },
  });
}
