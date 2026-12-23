import { sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { TooManyRequests } from '../errors.ts';
import { bodySchema, NAVIGATION_FIELDS, schemaParts, type PageBody } from './body-schema.ts';
import { attempt } from './browser-errors.ts';
import { registerRestEndpoint } from './endpoint.ts';
import { withPreparedPage } from './prepare-page.ts';

type NavigationBody = Pick<PageBody, (typeof NAVIGATION_FIELDS)[number]>;

interface UnblockBody extends NavigationBody {
  url: string;
  content?: boolean;
  cookies?: boolean;
  screenshot?: boolean;
  browserWSEndpoint?: boolean;
  ttl?: number;
}

const { FLAG, MILLISECONDS } = schemaParts;
const DEFAULT_TTL_MS = 30_000;

export function registerUnblock(services: AppServices): void {
  registerRestEndpoint<UnblockBody>(services, {
    name: 'unblock',
    summary:
      'Open a URL in a stealth browser and return its HTML, cookies, a screenshot, and optionally a WebSocket ' +
      'address for taking over the same browser.',
    status: 'partial',
    notes:
      'This server has no bot-detection bypass, CAPTCHA solving or proxy network. The operation gives the ' +
      'request and response shape on top of a stealth launch, which only hides the automation flag and the ' +
      'headless marker; "solved" is always false. The returned browserWSEndpoint is the /reconnect route and ' +
      'needs the API token appended like any other connection.',
    stealthByDefault: true,
    bodySchema: bodySchema({
      fields: NAVIGATION_FIELDS,
      extra: { content: FLAG, cookies: FLAG, screenshot: FLAG, browserWSEndpoint: FLAG, ttl: MILLISECONDS },
      required: ['url'],
    }),
    handle: async (request) => {
      const { ctx, body } = request;
      const { content, cookies, screenshot, browserWSEndpoint, ttl, ...navigation } = body;
      const keepMs = browserWSEndpoint ? (ttl ?? DEFAULT_TTL_MS) : 0;

      await withPreparedPage(request, navigation, {}, async ({ page, managed, responseHeaders }) => {
        const html = content === false ? null : await attempt(ctx.signal, 'Reading the HTML', () => page.content());
        const jar = cookies === false ? [] : await attempt(ctx.signal, 'Reading the cookies', () => page.cookies());
        const image =
          screenshot === false
            ? null
            : await attempt(ctx.signal, 'Taking the screenshot', () =>
                page.screenshot({ fullPage: true, type: 'jpeg', quality: 50, encoding: 'base64' }),
              );

        let endpoint: string | null = null;
        if (browserWSEndpoint) {
          // From here the browser outlives this request; the caller takes it over with a reconnect.
          if (!services.browsers.keepAlive(managed, keepMs)) {
            throw new TooManyRequests('Too many browsers are already being kept alive; try again shortly.');
          }
          endpoint = `${services.publicBase(ctx.req).ws}/reconnect/${managed.id}`;
        }

        sendJson(
          ctx.res,
          200,
          { browserWSEndpoint: endpoint, content: html, cookies: jar, screenshot: image, solved: false, ttl: keepMs },
          responseHeaders,
        );
      });
    },
  });
}
