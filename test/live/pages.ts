import type { ServerResponse } from 'node:http';
import type { FixtureSite } from '../helpers/fixture-site.ts';

/**
 * Pages for the tests that move between pages: one that opens a sign-in window or tab, the page
 * it opens, and a third. Each is one flat colour, so a picture shows which page it is of.
 */
export type Colour = [number, number, number];
export const OPENER: Colour = [20, 60, 160];
export const SIGN_IN: Colour = [30, 140, 70];
export const SECOND: Colour = [150, 40, 40];

/** A page in one flat colour. Its first button sits in the same place whichever page it is. */
function sheet(title: string, [red, green, blue]: Colour, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;background:rgb(${red},${green},${blue})}button,a{display:block;width:240px;height:40px;margin:20px;font-size:16px}p{margin:20px;color:#fff}</style>
</head><body>${body}</body></html>`;
}

const OPENER_PAGE = sheet(
  'Opener',
  OPENER,
  `<button id="ping">Ping</button>
<button id="open">Sign in</button>
<a id="tab" href="/sign-in?via=link" target="_blank">Sign in, in a new tab</a>
<p id="pings">0</p>
<script>
  let pings = 0;
  document.getElementById('ping').addEventListener('click', () => {
    pings += 1;
    document.getElementById('pings').textContent = String(pings);
  });
  document.getElementById('open').addEventListener('click', () => {
    window.open('/sign-in?state=secret-in-query#secret-in-fragment', 'signin', 'width=420,height=520');
  });
</script>`,
);

const SIGN_IN_PAGE = sheet(
  'Sign in',
  SIGN_IN,
  `<button id="approve">Approve</button>
<button id="leave">Done</button>
<p id="out">pending</p>
<script>
  document.getElementById('approve').addEventListener('click', () => {
    document.getElementById('out').textContent = 'approved';
  });
  document.getElementById('leave').addEventListener('click', () => window.close());
</script>`,
);

const SECOND_PAGE = sheet('Second', SECOND, '<p>Another page.</p>');

/** Serves the pages at `/opener`, `/sign-in` and `/second`. */
export function routePages(site: FixtureSite): void {
  const serve =
    (body: string) =>
    (_req: unknown, res: ServerResponse): void => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
  site.route('/opener', serve(OPENER_PAGE));
  site.route('/sign-in', serve(SIGN_IN_PAGE));
  site.route('/second', serve(SECOND_PAGE));
}
