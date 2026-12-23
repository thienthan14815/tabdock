import type { Cookie, Page } from 'puppeteer-core';
import { sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadRequest, HttpError } from '../errors.ts';
import { bodySchema, schemaParts, type PageBody } from './body-schema.ts';
import { allHandled, attempt } from './browser-errors.ts';
import { registerRestEndpoint } from './endpoint.ts';
import { waitForSelector, withPreparedPage } from './prepare-page.ts';

interface ScrapeElement {
  selector: string;
  timeout?: number;
}

interface DebugOptions {
  console?: boolean;
  cookies?: boolean;
  html?: boolean;
  network?: boolean;
  screenshot?: boolean;
}

interface ScrapeBody extends PageBody {
  elements: ScrapeElement[];
  debugOpts?: DebugOptions;
}

interface ElementResult {
  attributes: Array<{ name: string; value: string }>;
  height: number;
  html: string;
  left: number;
  text: string;
  top: number;
  width: number;
}

interface NetworkLog {
  inbound: Array<{ url: string; status: number; headers: Record<string, string> }>;
  outbound: Array<{ url: string; method: string; headers: Record<string, string> }>;
}

interface DebugReport {
  console: string[];
  cookies: Cookie[];
  html: string | null;
  network: NetworkLog;
  screenshot: string | null;
}

const { record, NON_EMPTY_TEXT, FLAG, MILLISECONDS } = schemaParts;
const DEFAULT_ELEMENT_WAIT_MS = 30_000;
const MAX_DEBUG_ENTRIES = 1000;

/** Runs in the page: describes every element each selector matches, in document order. */
function collectElements(selectors: string[]): Array<{ selector: string; results: ElementResult[] | null }> {
  return selectors.map((selector) => {
    let matched: Element[];
    try {
      matched = [...document.querySelectorAll(selector)];
    } catch {
      return { selector, results: null };
    }
    const results = matched.map((element) => {
      const box = element.getBoundingClientRect();
      return {
        attributes: [...element.attributes].map(({ name, value }) => ({ name, value })),
        height: box.height,
        html: element.innerHTML,
        left: box.left,
        text: element instanceof HTMLElement ? element.innerText : (element.textContent ?? ''),
        top: box.top,
        width: box.width,
      };
    });
    return { selector, results };
  });
}

function keep<T>(list: T[], entry: T): void {
  if (list.length < MAX_DEBUG_ENTRIES) list.push(entry);
}

export function registerScrape(services: AppServices): void {
  registerRestEndpoint<ScrapeBody>(services, {
    name: 'scrape',
    summary: 'Load a URL or HTML and return the text, markup, attributes and position of elements matching selectors.',
    status: 'stable',
    notes:
      'A selector that matches nothing within its timeout yields an empty result list rather than an error. ' +
      'The debug object is always present; parts that were not requested are empty or null.',
    bodySchema: bodySchema({
      extra: {
        elements: { type: 'array', items: record({ selector: NON_EMPTY_TEXT, timeout: MILLISECONDS }, ['selector']) },
        debugOpts: record({ console: FLAG, cookies: FLAG, html: FLAG, network: FLAG, screenshot: FLAG }),
      },
      required: ['elements'],
    }),
    handle: async (request) => {
      const { elements, debugOpts = {}, ...pageBody } = request.body;
      const { ctx } = request;
      const debug: DebugReport = {
        console: [],
        cookies: [],
        html: null,
        network: { inbound: [], outbound: [] },
        screenshot: null,
      };

      const listen = (page: Page): void => {
        if (debugOpts.console) page.on('console', (message) => keep(debug.console, message.text()));
        if (!debugOpts.network) return;
        page.on('request', (outbound) =>
          keep(debug.network.outbound, {
            url: outbound.url(),
            method: outbound.method(),
            headers: outbound.headers(),
          }),
        );
        page.on('response', (inbound) =>
          keep(debug.network.inbound, { url: inbound.url(), status: inbound.status(), headers: inbound.headers() }),
        );
      };

      await withPreparedPage(request, pageBody, { onPage: listen }, async ({ page, responseHeaders }) => {
        // Each selector gets its own time to show up; one that never does is reported as no matches.
        await allHandled(
          elements.map(async ({ selector, timeout = DEFAULT_ELEMENT_WAIT_MS }) => {
            try {
              await waitForSelector(page, { selector, timeout }, ctx.signal);
            } catch (error) {
              if (ctx.signal.aborted || !(error instanceof HttpError) || error.status === 400) throw error;
            }
          }),
        );

        const collected = await attempt(ctx.signal, 'Reading the elements', () =>
          page.evaluate(
            collectElements,
            elements.map((element) => element.selector),
          ),
        );
        const data = collected.map(({ selector, results }) => {
          if (results === null) throw new BadRequest(`"${selector}" is not a valid selector.`);
          return { results, selector };
        });

        if (debugOpts.cookies) debug.cookies = await attempt(ctx.signal, 'Reading the cookies', () => page.cookies());
        if (debugOpts.html) debug.html = await attempt(ctx.signal, 'Reading the HTML', () => page.content());
        if (debugOpts.screenshot) {
          debug.screenshot = await attempt(ctx.signal, 'Taking the screenshot', () =>
            page.screenshot({ fullPage: true, type: 'jpeg', quality: 80, encoding: 'base64' }),
          );
        }
        sendJson(ctx.res, 200, { data, debug }, responseHeaders);
      });
    },
  });
}
