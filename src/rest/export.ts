import { TimeoutError, type HTTPResponse, type Page } from 'puppeteer-core';
import { sendBytes, type Headers } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadGateway } from '../errors.ts';
import { guardedFetch } from '../net/guarded-fetch.ts';
import { Archive, archiveEntryName } from './archive.ts';
import { attachment } from './attachment.ts';
import { bodySchema, NAVIGATION_FIELDS, schemaParts, type PageBody } from './body-schema.ts';
import { attempt, NotAPage, within } from './browser-errors.ts';
import { registerRestEndpoint, type RestRequest } from './endpoint.ts';
import { describeResponse, withPreparedPage } from './prepare-page.ts';

type NavigationBody = Pick<PageBody, (typeof NAVIGATION_FIELDS)[number]>;

interface ExportBody extends NavigationBody {
  url: string;
  headers?: Record<string, string>;
  includeResources?: boolean;
}

const MIB = 1024 * 1024;
const MAX_RESOURCE_BYTES = 256 * MIB;
const MAX_ARCHIVE_BYTES = 128 * MIB;
const MAX_ARCHIVE_FILES = 2000;
/** How long to wait for responses and bodies that are still arriving once the page is ready. */
const CAPTURE_GRACE_MS = 5000;
const NETWORK_QUIET_MS = 300;
/** The session time limit ends a slow transfer; this only stops one from outliving a disabled limit. */
const FETCH_TIMEOUT_MS = 10 * 60 * 1000;
const HTML_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i;

/** Gathers the sub-resources a page loads, for the archive form of an export. */
class ResourceCollector {
  readonly archive = new Archive();
  /** Absolute URL of each stored resource, mapped to its path inside the archive. */
  readonly stored = new Map<string, string>();
  readonly #pending = new Set<Promise<void>>();
  /** Resources left out because a limit was reached or their body did not arrive in time. */
  skipped = 0;
  #closed = false;

  watch(page: Page): void {
    page.on('response', (response) => {
      if (this.#closed) return;
      const capture = this.#capture(page, response);
      this.#pending.add(capture);
      void capture.finally(() => this.#pending.delete(capture));
    });
  }

  /** Stops collecting. Responses and bodies that have not arrived within the grace period are left out. */
  async close(page: Page, signal: AbortSignal): Promise<void> {
    try {
      // The driver can report a response after the page's load event has fired. Once no request
      // it knows of is still open, every response has been seen.
      await page.waitForNetworkIdle({ idleTime: NETWORK_QUIET_MS, timeout: CAPTURE_GRACE_MS, signal });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // A page that never goes quiet is archived with what has arrived so far.
      if (!(error instanceof TimeoutError)) throw error;
    }
    await within(Promise.allSettled([...this.#pending]), CAPTURE_GRACE_MS);
    this.#closed = true;
    this.skipped += this.#pending.size;
  }

  async #capture(page: Page, response: HTTPResponse): Promise<void> {
    const request = response.request();
    const url = response.url();
    if (request.method() !== 'GET' || !/^https?:/i.test(url) || !response.ok()) return;
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) return;
    if (this.stored.has(url)) return;
    if (this.archive.size >= MAX_ARCHIVE_FILES || this.archive.bytes >= MAX_ARCHIVE_BYTES) {
      this.skipped += 1;
      return;
    }

    let content: Uint8Array;
    try {
      content = await response.buffer();
    } catch {
      // The browser no longer has the body, e.g. because the page moved on.
      return;
    }
    if (this.#closed || this.stored.has(url)) return;
    if (this.archive.bytes + content.byteLength > MAX_ARCHIVE_BYTES) {
      this.skipped += 1;
      return;
    }
    this.stored.set(url, this.archive.add(archiveEntryName(new URL(url)), content));
  }
}

/**
 * Runs in the page: serialises the document with stored resources pointed at their archive paths
 * and everything else made absolute. It works on a copy in a document that loads nothing, so the
 * live page does not try to fetch the rewritten addresses.
 */
function serialiseForArchive(stored: Record<string, string>): string {
  const copy = document.implementation.createHTMLDocument('');
  const root = copy.importNode(document.documentElement, true);
  copy.replaceChild(root, copy.documentElement);

  for (const element of root.querySelectorAll('[src], [href]')) {
    for (const attribute of ['src', 'href']) {
      const value = element.getAttribute(attribute);
      if (value === null || value.startsWith('#')) continue;
      let absolute: string;
      try {
        absolute = new URL(value, document.baseURI).href;
      } catch {
        continue;
      }
      const key = absolute.split('#')[0] ?? absolute;
      // Only what the page itself loads is repointed; links a reader follows stay on the web.
      const loaded = attribute === 'src' || element.localName === 'link';
      const local = loaded && Object.hasOwn(stored, key) ? stored[key] : undefined;
      element.setAttribute(attribute, local ?? absolute);
      if (local !== undefined) element.removeAttribute('srcset');
    }
  }
  // A base element would send the archive-relative paths back to the original site.
  for (const base of root.querySelectorAll('base')) base.remove();

  const doctype = document.doctype ? `${new XMLSerializer().serializeToString(document.doctype)}\n` : '';
  return doctype + root.outerHTML;
}

function fileNameFor(url: URL): string {
  const last = url.pathname.split('/').findLast((segment) => segment !== '') ?? url.hostname;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function htmlFileName(url: URL): string {
  const name = fileNameFor(url);
  return /\.x?html?$/i.test(name) ? name : `${name}.html`;
}

/** Answers with the bytes the site serves for the URL, untouched, under the site's content type. */
async function sendResourceAsIs(request: RestRequest<ExportBody>): Promise<void> {
  const { ctx, body } = request;
  const fetched = await guardedFetch(ctx.services.urlGuard, body.url, {
    ...(body.headers ? { headers: body.headers } : {}),
    timeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_RESOURCE_BYTES,
    signal: ctx.signal,
  });
  if (fetched.truncated) {
    throw new BadGateway(`The resource is larger than the ${MAX_RESOURCE_BYTES / MIB} MiB that can be exported.`);
  }
  const type = (fetched.headers.get('content-type') ?? '').replace(/[^\x20-\x7e]/g, '');
  sendBytes(ctx.res, 200, fetched.body, type || 'application/octet-stream', {
    ...describeResponse({ status: fetched.status, url: fetched.url }),
    'Content-Disposition': attachment(fileNameFor(new URL(fetched.url))),
  });
}

export function registerExport(services: AppServices): void {
  registerRestEndpoint<ExportBody>(services, {
    name: 'export',
    summary: 'Fetch a URL in its native form: a file as it is, a page as HTML, or a page with its resources as a zip.',
    status: 'stable',
    notes:
      'Files are returned byte for byte, fetched by the server with the request\'s "headers" after the browser ' +
      'has shown that the URL is not a page. In the zip, stylesheets keep their own internal references, and ' +
      'X-Export-Skipped-Resources counts resources left out for size or time.',
    bodySchema: bodySchema({
      fields: NAVIGATION_FIELDS,
      extra: { headers: schemaParts.TEXT_MAP, includeResources: schemaParts.FLAG },
      required: ['url'],
    }),
    handle: async (request) => {
      const { headers, includeResources, ...navigation } = request.body;
      const { ctx } = request;
      const pageBody: PageBody = { ...navigation, ...(headers ? { setExtraHTTPHeaders: headers } : {}) };
      const collector = includeResources ? new ResourceCollector() : null;

      let isFile: boolean;
      try {
        isFile = await withPreparedPage(
          request,
          pageBody,
          { onPage: (page) => collector?.watch(page) },
          async ({ page, response, responseHeaders }) => {
            if (response && !HTML_TYPE.test(response.headers()['content-type'] ?? 'text/html')) return true;
            const pageUrl = new URL(response?.url() ?? request.body.url);

            if (!collector) {
              const html = await page.content();
              sendBytes(ctx.res, 200, Buffer.from(html, 'utf8'), 'text/html; charset=utf-8', {
                ...responseHeaders,
                'Content-Disposition': attachment(htmlFileName(pageUrl)),
              });
              return false;
            }

            await collector.close(page, ctx.signal);
            const html = await attempt(ctx.signal, 'Reading the page', () =>
              page.evaluate(serialiseForArchive, Object.fromEntries(collector.stored)),
            );
            collector.archive.add('index.html', Buffer.from(html, 'utf8'));
            const archive = await collector.archive.build();
            const extra: Headers = collector.skipped > 0 ? { 'X-Export-Skipped-Resources': collector.skipped } : {};
            sendBytes(ctx.res, 200, archive, 'application/zip', {
              ...responseHeaders,
              ...extra,
              'Content-Disposition': attachment(htmlFileName(pageUrl).replace(/\.x?html?$/i, '.zip')),
            });
            return false;
          },
        );
      } catch (error) {
        // The browser saved the URL as a download instead of showing it, so it is a file too.
        if (!(error instanceof NotAPage)) throw error;
        isFile = true;
      }
      if (isFile) await sendResourceAsIs(request);
    },
  });
}
