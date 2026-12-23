import { sendBytes } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { bodySchema, type PageBody } from './body-schema.ts';
import { registerRestEndpoint } from './endpoint.ts';
import { withPreparedPage } from './prepare-page.ts';

export function registerContent(services: AppServices): void {
  registerRestEndpoint<PageBody>(services, {
    name: 'content',
    summary: 'Load a URL or HTML and return the document as HTML after its scripts have run.',
    status: 'stable',
    bodySchema: bodySchema(),
    handle: (request) =>
      withPreparedPage(request, request.body, {}, async ({ page, responseHeaders }) => {
        const html = await page.content();
        sendBytes(request.ctx.res, 200, Buffer.from(html, 'utf8'), 'text/html; charset=utf-8', responseHeaders);
      }),
  });
}
