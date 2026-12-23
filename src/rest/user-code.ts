import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'puppeteer-core';
import type { ManagedBrowser } from '../browsers/manager.ts';
import { contentTypeOf, parseJson } from '../core/http.ts';
import { staticDir } from '../core/paths.ts';
import type { HttpContext } from '../core/router.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest, ServerError, type HttpError } from '../errors.ts';
import { attempt } from './browser-errors.ts';
import type { DownloadControl } from './download-control.ts';
import { withRestBrowser, type RestRequest } from './endpoint.ts';
import { guardBrowser } from './page-guard.ts';

export interface UserCode {
  code: string;
  context?: Record<string, unknown>;
}

/** What the caller's function returned, already moved out of the browser. */
export type CodeOutcome =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'json'; json: string }
  | { kind: 'bytes'; bytes: Buffer };

export interface CodeSession {
  /** The server's own driver connection to the browser the code runs in. */
  browser: Browser;
  managed: ManagedBrowser;
  downloads: DownloadControl;
  /** Runs the caller's code in the browser. Throws an HTTP error when it cannot load or it fails. */
  run(): Promise<CodeOutcome>;
}

export const USER_CODE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['code'],
  properties: { code: { type: 'string', minLength: 1 }, context: { type: 'object' } },
};

const SCRIPT_TYPES = new Set([
  'application/javascript',
  'text/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/ecmascript',
]);
const PUPPETEER_BROWSER_BUILD = 'puppeteer-core/lib/es5-iife/puppeteer-core-browser.js';
const MAX_FAILURE_LENGTH = 1000;

const validateUserCode = compileValidator<UserCode>(USER_CODE_SCHEMA);

/** Reads the code from a raw script body, or from a JSON body with `code` and `context`. */
export async function readUserCode(ctx: HttpContext): Promise<UserCode> {
  const raw = await ctx.body();
  const type = contentTypeOf(ctx.req);
  if (SCRIPT_TYPES.has(type)) {
    const code = raw.toString('utf8');
    if (code.trim() === '') throw new BadRequest('The request body is empty; send the source of an ES module.');
    return { code };
  }
  // A GET request (ALLOW_GET) has no content type; its body parameter is read as JSON like everywhere else.
  if (type === 'application/json' || ctx.req.method === 'GET') return validateUserCode(parseJson(raw));
  throw new BadRequest(
    'Send the code with Content-Type application/javascript, or as application/json with "code" and an optional "context".',
  );
}

/**
 * Single-use passes that let the in-browser runner of one request attach to that request's
 * browser. A pass is the only credential of the callback route, so it is long, random, valid for
 * one connection and withdrawn when its request ends.
 */
export class ConnectTickets {
  readonly #open = new Map<string, ManagedBrowser>();

  issue(browser: ManagedBrowser): string {
    const id = randomBytes(32).toString('base64url');
    this.#open.set(id, browser);
    return id;
  }

  /** Returns the browser for a pass and invalidates the pass. */
  redeem(id: string): ManagedBrowser | null {
    const browser = this.#open.get(id) ?? null;
    this.#open.delete(id);
    return browser;
  }

  revoke(id: string): void {
    this.#open.delete(id);
  }
}

let runnerSource: Promise<string> | null = null;

/** The scripts injected into the runner page: the driver's browser build, then the runner itself. */
function loadRunnerSource(): Promise<string> {
  runnerSource ??= Promise.all([
    readFile(fileURLToPath(import.meta.resolve(PUPPETEER_BROWSER_BUILD)), 'utf8'),
    readFile(join(staticDir('function'), 'runner.js'), 'utf8'),
  ]).then(
    ([driver, runner]) => `${driver}\n;${runner}\n;undefined;`,
    (error: unknown) => {
      runnerSource = null;
      throw error;
    },
  );
  return runnerSource;
}

async function targetIdOf(page: Page): Promise<string> {
  const session = await page.createCDPSession();
  try {
    return (await session.send('Target.getTargetInfo')).targetInfo.targetId;
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** Runs in the runner page: hands the request to the injected runner. */
function callRunner(input: unknown): Promise<unknown> {
  return (globalThis as unknown as { __tabdockRunCode(input: unknown): Promise<unknown> }).__tabdockRunCode(input);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codeFailure(report: Record<string, unknown>, hidden: string): HttpError {
  const name = typeof report.name === 'string' ? report.name : 'Error';
  const message = typeof report.message === 'string' ? report.message : '';
  // The callback address is of no use to a caller and names a loopback port; keep it out of replies.
  const detail = `${name}: ${message}`.replaceAll(hidden, '<browser>').slice(0, MAX_FAILURE_LENGTH);
  switch (report.stage) {
    case 'load':
      return new BadRequest(
        `The code could not be loaded. It must be an ES module whose default export is a function. ${detail}`,
      );
    case 'run':
      return new ServerError(`The code threw an error. ${detail}`);
    case 'result':
      return new ServerError(`The value the code returned could not be sent. ${detail}`);
    default:
      return new ServerError('The code runner could not attach to the browser.');
  }
}

/** Checks the runner's report. It comes from a page the caller's code ran in, so nothing is assumed. */
function readOutcome(report: unknown, hidden: string): CodeOutcome {
  if (isRecord(report) && report.ok === true) {
    if (report.kind === 'empty') return { kind: 'empty' };
    if (report.kind === 'text' && typeof report.text === 'string') return { kind: 'text', text: report.text };
    if (report.kind === 'json' && typeof report.json === 'string') return { kind: 'json', json: report.json };
    if (report.kind === 'bytes' && typeof report.base64 === 'string') {
      return { kind: 'bytes', bytes: Buffer.from(report.base64, 'base64') };
    }
  }
  if (isRecord(report) && report.ok === false) throw codeFailure(report, hidden);
  throw new ServerError('The code runner did not report a result.');
}

/**
 * Launches a browser for a request that carries code and gives `work` a way to run that code.
 *
 * The code never runs in this process. It runs in a blank page of the launched browser, where the
 * driver's browser build connects back to this server through the single-use callback route and
 * drives a second page, which is the `page` the code receives.
 */
export function withUserCode<T>(
  request: RestRequest<UserCode>,
  tickets: ConnectTickets,
  work: (session: CodeSession) => Promise<T>,
): Promise<T> {
  const { ctx, launch, body } = request;
  const { services, signal } = ctx;

  return withRestBrowser(request, ({ browser, managed, downloads }) =>
    attempt(signal, 'Driving the browser', async () => {
      const source = await loadRunnerSource();
      const policy = guardBrowser(browser, services.urlGuard);
      const runnerPage = await browser.newPage();
      await policy.attach(runnerPage);
      // Opened last so it is the visible tab, which screenshots and timers in the code rely on.
      const codePage = await browser.newPage();
      await policy.attach(codePage);
      const targetId = await targetIdOf(codePage);
      await runnerPage.evaluate(source);

      const run = async (): Promise<CodeOutcome> => {
        const ticket = tickets.issue(managed);
        const endpoint = `${services.localBase().ws}/function/connect/${ticket}`;
        const input = {
          code: body.code,
          context: body.context ?? {},
          targetId,
          connect: {
            browserWSEndpoint: endpoint,
            acceptInsecureCerts: launch.acceptInsecureCerts,
            ...(launch.defaultViewport === undefined ? {} : { defaultViewport: launch.defaultViewport }),
          },
        };
        try {
          const report = await attempt(signal, 'Running the code', () => runnerPage.evaluate(callRunner, input));
          return readOutcome(report, endpoint);
        } finally {
          tickets.revoke(ticket);
        }
      };
      return work({ browser, managed, downloads, run });
    }),
  );
}
