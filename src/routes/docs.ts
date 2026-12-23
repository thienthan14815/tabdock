import { sendJson, sendStaticFile } from '../core/http.ts';
import { staticDir } from '../core/paths.ts';
import type { AppServices } from '../core/services.ts';
import { HttpError, NotFound } from '../errors.ts';
import { buildOpenApi } from './openapi.ts';

/** Policy for the pages this server authors: own scripts and styles only, no framing, no forms. */
const PAGE_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
};

const ASSETS = new Set(['app.js', 'style.css']);

export function registerDocsRoutes(services: AppServices): void {
  const { routes, config } = services;
  const tag = 'Documentation';
  let document: Record<string, unknown> | null = null;

  routes.addHttp({
    id: 'docs.openapi',
    method: 'GET',
    paths: ['/openapi.json'],
    summary: 'Machine-readable description of every route, generated from the running server.',
    tag,
    status: 'stable',
    handler: async ({ res }) => {
      // Routes are fixed once the server is listening, so the document is built once.
      document ??= buildOpenApi(services);
      sendJson(res, 200, document);
    },
  });

  routes.addHttp({
    id: 'docs.page',
    method: 'GET',
    paths: ['/docs'],
    summary: 'Browsable API reference. The page is a static shell; it loads /openapi.json with your token.',
    tag,
    status: 'stable',
    auth: false,
    handler: async ({ res }) => sendStaticFile(res, staticDir('docs'), 'index.html', PAGE_HEADERS),
  });

  routes.addHttp({
    id: 'docs.assets',
    method: 'GET',
    paths: ['/docs/:file'],
    summary: 'Script and stylesheet of the API reference.',
    tag,
    status: 'stable',
    auth: false,
    handler: async ({ res, params }) => {
      const file = params.file ?? '';
      if (!ASSETS.has(file)) throw new NotFound();
      await sendStaticFile(res, staticDir('docs'), file, PAGE_HEADERS);
    },
  });

  routes.addHttp({
    id: 'docs.root',
    method: 'GET',
    paths: ['/'],
    summary: 'Sends a browser to the API reference. Off when ENABLE_DEBUGGER is false.',
    tag,
    status: 'stable',
    auth: false,
    handler: async ({ url }) => {
      if (!config.enableDebugger) throw new NotFound();
      throw new HttpError(302, 'See /docs.', { Location: `/docs${url.search}` });
    },
  });
}
