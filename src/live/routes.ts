import type { WebSocket } from 'ws';
import type { ManagedBrowser } from '../browsers/manager.ts';
import {
  assertAllowedQuery,
  boolParam,
  numberParam,
  parseJson,
  sendEmpty,
  sendJson,
  sendStaticFile,
} from '../core/http.ts';
import { staticDir } from '../core/paths.ts';
import type { AppServices } from '../core/services.ts';
import { BadRequest, NotFound } from '../errors.ts';
import type { LiveManager } from './manager.ts';
import { LIVE_ID_PATTERN, LIVE_OPTIONS_SCHEMA, MAX_VIEWERS, parseLiveOptions } from './options.ts';
import { assertDevToolsBrowser, listPages } from './pages.ts';
import { MAX_MESSAGE_BYTES } from './viewer-input.ts';

/** The only files a client can ask the viewer route for. */
const VIEWER_FILES = new Set(['index.html', 'viewer.css', 'viewer.js']);
const LIVE_ID = new RegExp(LIVE_ID_PATTERN);
const GONE = 'This live view does not exist, has ended or has expired.';
const TAG = 'Live view';

export function registerLiveRoutes(services: AppServices, live: LiveManager): void {
  const { routes, browsers } = services;

  /**
   * The viewer is the one page here that must run script, so it replaces the server-wide sandbox
   * policy with one that allows exactly its own files and a socket back to this server.
   */
  const viewerPolicy = (wsBase: string): string =>
    [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      // Only the origin: a host source covers every path, and nothing else of the address ends up in the header.
      `connect-src 'self' ${new URL(wsBase).origin}`,
      "base-uri 'none'",
      "form-action 'none'",
      // Embedding is intended: the link is the credential, and whoever can frame it already holds it.
      'frame-ancestors *',
    ].join('; ');

  const runningBrowser = (id: string | undefined): ManagedBrowser => {
    const browser = browsers.get(id ?? '');
    if (!browser) throw new NotFound(`No running browser has the id "${id ?? ''}".`);
    assertDevToolsBrowser(browser);
    return browser;
  };

  routes.addHttp({
    id: 'live.viewer',
    method: 'GET',
    paths: ['/live/:file'],
    summary: 'The live viewer page and its stylesheet and script.',
    tag: TAG,
    status: 'stable',
    notes:
      'Open /live/index.html?i=<id>. The id in the link is the only credential; the API token is never part of it.',
    auth: false,
    handler: async ({ req, res, params, query }) => {
      const file = params.file ?? '';
      if (!VIEWER_FILES.has(file)) throw new NotFound();
      if (file === 'index.html') {
        assertAllowedQuery(query, ['i', 't', 'showBrowserInterface']);
        const id = query.get('i');
        if (id === null) throw new BadRequest('Query parameter "i" is required: it is the id of the live view.');
        numberParam(query, 't');
        boolParam(query, 'showBrowserInterface');
        if (!LIVE_ID.test(id) || !live.find(id)) throw new NotFound(GONE);
      } else {
        assertAllowedQuery(query, []);
      }
      await sendStaticFile(res, staticDir('live'), file, {
        'Content-Security-Policy': viewerPolicy(services.publicBase(req).ws),
        // The address of the page is a credential; it must not be stored or indexed.
        'Cache-Control': file === 'index.html' ? 'no-store' : 'no-cache',
        'X-Robots-Tag': 'noindex, nofollow',
      });
    },
  });

  routes.addWs({
    id: 'live.stream',
    paths: ['/live/:id'],
    summary: 'Frames of a live view for its viewer page, and the viewer input on interactable links.',
    tag: TAG,
    status: 'stable',
    notes:
      `At most ${MAX_VIEWERS} viewers per link; one more is answered with 429. A viewer message above ` +
      `${MAX_MESSAGE_BYTES / 1024} KiB closes that viewer's socket with code 1009. Used by the viewer page, not by ` +
      'automation clients.',
    auth: false,
    // The largest valid message is typed text of 2000 characters, which stays below this when encoded.
    maxPayload: MAX_MESSAGE_BYTES,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, []);
      const id = ctx.params.id ?? '';
      const view = LIVE_ID.test(id) ? live.find(id) : null;
      if (!view) throw new NotFound(GONE);
      const release = view.reserve();
      let socket: WebSocket;
      try {
        socket = await ctx.accept();
      } finally {
        release();
      }
      await view.attach(socket, ctx.signal);
    },
  });

  routes.addHttp({
    id: 'live.pages',
    method: 'GET',
    paths: ['/browser/:id/pages'],
    summary: 'The open pages of a running browser, optionally with a read-only live link for each.',
    tag: TAG,
    status: 'stable',
    notes: 'With mint=true every page gets a view-only link that stays on that page; an open one is reused.',
    handler: async ({ req, res, params, query }) => {
      assertAllowedQuery(query, ['token', 'mint']);
      const mint = boolParam(query, 'mint') ?? false;
      const browser = runningBrowser(params.id);
      const base = services.publicBase(req);
      const pages = await listPages(browsers, browser);
      const described = await Promise.all(
        pages.map(async (page) => {
          if (!mint) return page;
          try {
            const { liveURL, liveURLId, interactable } = await live.mint(browser, page.targetId, base);
            return { ...page, liveURL, liveURLId, interactable };
          } catch (error) {
            // A page that closed while the list was being built is still listed, without a link.
            if (error instanceof NotFound) return page;
            throw error;
          }
        }),
      );
      sendJson(res, 200, { pages: described });
    },
  });

  routes.addHttp({
    id: 'live.create',
    method: 'POST',
    paths: ['/browser/:id/live'],
    summary: 'Create a live link for a page of a running browser.',
    tag: TAG,
    status: 'partial',
    notes:
      'Read-only for 15 minutes by default. Without targetId the link starts on the visible page and follows the ' +
      'person (mode=follow): it moves to a pop-up or new tab of the same browser context and returns when that ' +
      'closes; with targetId it stays on that page (mode=tab). A page has one link at a time: creating another ends ' +
      'the first. resizable (default false here, true for the liveURL command) gives the page the size of the ' +
      'first interactable viewer, between 240 and 2560 CSS pixels a side at a pixel ratio of 1 to 3, and gives it ' +
      'back afterwards; read-only links never resize. Accepted without any effect, because the viewer ' +
      'has no such feature: fileUpload, emulateComponents, downloadToViewer, compressed, detached, and ' +
      'showBrowserInterface=true when no targetId is given. Refused with 400: allowCloseBrowser=true, ' +
      'allowUserNavigation=true, captureScale=2, and showBrowserInterface=true together with targetId or in the ' +
      'liveURL command. showTimer defaults to false. currentStep is a zero-based index.',
    bodySchema: LIVE_OPTIONS_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const browser = runningBrowser(ctx.params.id);
      const raw = await ctx.body();
      const options = parseLiveOptions(raw.toString('utf8').trim() === '' ? {} : parseJson(raw), 'http');
      const handle = await live.open(browser, options, services.publicBase(ctx.req));
      sendJson(ctx.res, 200, {
        liveURL: handle.liveURL,
        liveURLId: handle.liveURLId,
        timeout: handle.timeout,
        browserExpiresAt: browser.keepAliveUntil,
        targetId: handle.targetId,
      });
    },
  });

  routes.addHttp({
    id: 'live.status',
    method: 'GET',
    paths: ['/browser/:id/live/:liveId'],
    summary: 'Whether a live link is open, closed or expired, and how many viewers it has.',
    tag: TAG,
    status: 'stable',
    notes: 'Ended links stay known for as long as their browser runs (the most recent 100).',
    handler: async ({ res, params, query }) => {
      assertAllowedQuery(query, ['token']);
      const status = live.status(runningBrowser(params.id), params.liveId ?? '');
      if (!status) throw new NotFound('This browser has no live view with that id.');
      sendJson(res, 200, status);
    },
  });

  routes.addHttp({
    id: 'live.close',
    method: 'DELETE',
    paths: ['/browser/:id/live/:liveId'],
    summary: 'Close a live link and disconnect its viewers.',
    tag: TAG,
    status: 'stable',
    handler: async ({ res, params, query }) => {
      assertAllowedQuery(query, ['token']);
      const view = live.viewOf(runningBrowser(params.id), params.liveId ?? '');
      if (!view) throw new NotFound('This browser has no open live view with that id.');
      view.end('closed');
      sendEmpty(res, 204);
    },
  });
}
