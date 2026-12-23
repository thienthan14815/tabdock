import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FixtureHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  headers: IncomingMessage['headers'];
}

export interface FixtureSite {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  port: number;
  /** Every request received so far, oldest first. */
  requests: RecordedRequest[];
  /** Adds or replaces a handler for an exact path. */
  route(path: string, handler: FixtureHandler): void;
  url(path: string): string;
  close(): Promise<void>;
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg6Pj/HwAEmgKHIN7SxQAAAABJRU5ErkJggg==',
  'base64',
);

function html(title: string, body: string, head = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;
}

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

/**
 * A small local website for integration tests. Pages:
 * `/` home with links, a late element and a stylesheet, script and image;
 * `/plain`, `/json`, `/headers` (echoes request headers), `/cookies`;
 * `/slow?ms=N`, `/status/<code>`, `/redirect?to=<path>`, `/auth` (Basic user:pass);
 * `/form`, `/iframe` + `/inner`, `/shadow`, `/tall`, `/console`, `/timezone`;
 * `/download` (attachment), `/article` (long-form text), `/page/<n>` (link graph 1..5);
 * `/robots.txt`, `/sitemap.xml`, `/style.css`, `/script.js`, `/pixel.png`.
 */
export async function startFixtureSite(): Promise<FixtureSite> {
  const custom = new Map<string, FixtureHandler>();
  const requests: RecordedRequest[] = [];
  let origin = '';

  const builtin: Record<string, FixtureHandler> = {
    '/': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html(
          'Fixture Home',
          `<h1 id="title">Hello from the fixture</h1>
           <p class="lead">A paragraph with <a id="plain-link" href="/plain">a link</a>.</p>
           <ul><li><a href="/page/1">Page one</a></li><li><a href="/article">Article</a></li></ul>
           <img id="pixel" src="/pixel.png" alt="pixel">
           <script src="/script.js"></script>
           <script>setTimeout(() => { const el = document.createElement('div'); el.id = 'late'; el.textContent = 'late content'; document.body.append(el); }, 300);</script>`,
          '<link rel="stylesheet" href="/style.css"><meta name="description" content="Fixture home page">',
        ),
      ),
    '/plain': (_req, res) => send(res, 200, 'text/plain; charset=utf-8', 'plain text body'),
    '/json': (_req, res) => send(res, 200, 'application/json', JSON.stringify({ ok: true, items: [1, 2, 3] })),
    '/headers': (req, res) => send(res, 200, 'application/json', JSON.stringify(req.headers)),
    '/cookies': (req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html('Cookies', `<pre id="cookies">${req.headers.cookie ?? ''}</pre>`),
        {
          'Set-Cookie': 'fixture=1; Path=/',
        },
      ),
    '/slow': async (_req, res, url) => {
      const ms = Math.min(Number(url.searchParams.get('ms') ?? '1000'), 60_000);
      await new Promise((resolve) => setTimeout(resolve, ms));
      if (!res.destroyed) send(res, 200, 'text/html; charset=utf-8', html('Slow', `<p id="slow">waited ${ms}</p>`));
    },
    '/redirect': (_req, res, url) => {
      res.writeHead(302, { Location: url.searchParams.get('to') ?? '/' });
      res.end();
    },
    '/auth': (req, res) => {
      const expected = `Basic ${Buffer.from('user:pass').toString('base64')}`;
      if (req.headers.authorization !== expected) {
        send(res, 401, 'text/plain', 'auth required', { 'WWW-Authenticate': 'Basic realm="fixture"' });
        return;
      }
      send(res, 200, 'text/html; charset=utf-8', html('Auth', '<p id="secret">authenticated</p>'));
    },
    '/form': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html(
          'Form',
          `<form id="form" onsubmit="event.preventDefault(); document.getElementById('result').textContent = 'submitted:' + document.getElementById('name').value + ':' + document.getElementById('agree').checked + ':' + document.getElementById('color').value;">
             <input id="name" name="name" type="text">
             <input id="agree" name="agree" type="checkbox">
             <select id="color" name="color"><option value="red">Red</option><option value="blue">Blue</option></select>
             <input id="file" name="file" type="file">
             <button id="submit" type="submit">Send</button>
           </form>
           <p id="result"></p>
           <button id="hover" onmouseover="this.textContent='hovered'">Hover me</button>`,
        ),
      ),
    '/iframe': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html('Frame host', '<h1>Host</h1><iframe id="frame" src="/inner"></iframe>'),
      ),
    '/inner': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html('Inner', '<button id="inner-button" onclick="this.textContent=\'clicked\'">Inner</button>'),
      ),
    '/shadow': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html(
          'Shadow',
          `<div id="host"></div>
           <script>const root = document.getElementById('host').attachShadow({ mode: 'open' }); root.innerHTML = '<button id="shadow-button">Shadow</button>'; root.getElementById('shadow-button').addEventListener('click', (e) => { e.target.textContent = 'clicked'; });</script>`,
        ),
      ),
    '/tall': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html(
          'Tall',
          '<div style="height:3000px;background:linear-gradient(#fff,#08f)"></div><p id="bottom">bottom</p>',
          '<style>body{margin:0}</style>',
        ),
      ),
    '/console': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html('Console', '<script>console.log("fixture log"); console.error("fixture error");</script>'),
      ),
    '/timezone': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html(
          'Timezone',
          '<p id="tz"></p><script>document.getElementById("tz").textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;</script>',
        ),
      ),
    '/download': (_req, res) =>
      send(res, 200, 'text/csv', 'id,name\n1,alpha\n2,beta\n', {
        'Content-Disposition': 'attachment; filename="report.csv"',
      }),
    '/download-page': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html('Download', '<a id="dl" href="/download" download>Get the report</a>'),
      ),
    '/article': (_req, res) =>
      send(
        res,
        200,
        'text/html; charset=utf-8',
        html(
          'An Article About Harbours',
          `<nav><a href="/">Home</a></nav>
           <article><h1>An Article About Harbours</h1>
           <p>${'Harbours shelter ships from wind and waves, and towns grow around them. '.repeat(12)}</p>
           <h2>Tides</h2><p>${'The tide rises and falls twice a day in most places. '.repeat(10)}</p>
           <p>Read <a href="/page/2">more</a> or see the <img src="/pixel.png" alt="A pixel"> image.</p></article>
           <footer>Footer text</footer>`,
        ),
      ),
    '/robots.txt': (_req, res) =>
      send(res, 200, 'text/plain', `User-agent: *\nDisallow: /private\nSitemap: ${origin}/sitemap.xml\n`),
    '/sitemap.xml': (_req, res) =>
      send(
        res,
        200,
        'application/xml',
        `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
          '/',
          '/article',
          '/page/1',
          '/page/2',
        ]
          .map((path) => `<url><loc>${origin}${path}</loc></url>`)
          .join('')}</urlset>`,
      ),
    '/style.css': (_req, res) =>
      send(res, 200, 'text/css', 'body{font-family:sans-serif;color:#123456}#title{color:#0a0}'),
    '/script.js': (_req, res) => send(res, 200, 'text/javascript', 'window.fixtureScriptLoaded = true;'),
    '/pixel.png': (_req, res) => send(res, 200, 'image/png', PNG_1X1),
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');
    requests.push({ method: req.method ?? 'GET', path: url.pathname, query: url.search, headers: req.headers });

    const handler = custom.get(url.pathname) ?? builtin[url.pathname];
    const respond = async (): Promise<void> => {
      if (handler) {
        await handler(req, res, url);
        return;
      }
      const status = /^\/status\/(\d{3})$/.exec(url.pathname)?.[1];
      if (status) {
        send(res, Number(status), 'text/html; charset=utf-8', html(`Status ${status}`, `<p id="status">${status}</p>`));
        return;
      }
      const page = /^\/page\/(\d+)$/.exec(url.pathname)?.[1];
      if (page && Number(page) >= 1 && Number(page) <= 5) {
        const n = Number(page);
        const links = [n + 1, n + 2]
          .filter((next) => next <= 5)
          .map((next) => `<a href="/page/${next}">Page ${next}</a>`)
          .join(' ');
        send(
          res,
          200,
          'text/html; charset=utf-8',
          html(`Page ${n}`, `<h1>Page ${n}</h1><p>Content of page ${n}.</p>${links} <a href="/">Home</a>`),
        );
        return;
      }
      send(res, 404, 'text/html; charset=utf-8', html('Not found', '<p id="missing">not found</p>'));
    };
    respond().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    port,
    requests,
    route: (path, handler) => {
      custom.set(path, handler);
    },
    url: (path) => `${origin}${path}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
