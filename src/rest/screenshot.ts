import type { Page, ScreenshotOptions } from 'puppeteer-core';
import { sendBytes, sendText, type Headers } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadRequest, NotFound } from '../errors.ts';
import { bodySchema, schemaParts, type PageBody } from './body-schema.ts';
import { attempt } from './browser-errors.ts';
import { CONSENT_NOTE } from './consent.ts';
import { registerRestEndpoint } from './endpoint.ts';
import { waitForSelector, withPreparedPage, type FailedResources } from './prepare-page.ts';

type ImageOptions = Omit<ScreenshotOptions, 'path'>;

interface ScreenshotBody extends PageBody {
  /** The driver's screenshot options, minus `path`: nothing is written to the server's disk. */
  options?: ImageOptions;
  selector?: string;
  scrollPage?: boolean;
  blockConsentModals?: boolean;
}

const { record, NON_EMPTY_TEXT, FLAG } = schemaParts;
const COORDINATE = { type: 'number', minimum: 0 };
const SCROLL_STEP_DELAY_MS = 100;
const MAX_SCROLL_STEPS = 200;

const SCREENSHOT_OPTIONS = record({
  optimizeForSpeed: FLAG,
  type: { enum: ['png', 'jpeg', 'webp'] },
  quality: { type: 'number', minimum: 0, maximum: 100 },
  fromSurface: FLAG,
  fullPage: FLAG,
  omitBackground: FLAG,
  clip: record({ x: COORDINATE, y: COORDINATE, width: COORDINATE, height: COORDINATE, scale: { type: 'number' } }, [
    'x',
    'y',
    'width',
    'height',
  ]),
  encoding: { enum: ['base64', 'binary'] },
  captureBeyondViewport: FLAG,
});

function checkOptions(body: ScreenshotBody): void {
  const options = body.options ?? {};
  if (options.clip && options.fullPage) throw new BadRequest('options.clip and options.fullPage cannot be combined.');
  if (body.selector !== undefined && (options.clip || options.fullPage)) {
    throw new BadRequest(
      '"selector" captures one element and cannot be combined with options.clip or options.fullPage.',
    );
  }
  if (options.quality !== undefined && (options.type ?? 'png') === 'png') {
    throw new BadRequest('options.quality applies to jpeg and webp images, not to png.');
  }
}

/** Scrolls from top to bottom and back so content that loads on scroll is present in the capture. */
async function scrollThroughPage(page: Page): Promise<void> {
  await page.evaluate(
    async (delayMs, maxSteps) => {
      const pageHeight = (): number =>
        Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
      const step = Math.max(window.innerHeight, 200);
      for (let top = 0, steps = 0; top < pageHeight() && steps < maxSteps; top += step, steps += 1) {
        window.scrollTo(0, top);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      window.scrollTo(0, 0);
    },
    SCROLL_STEP_DELAY_MS,
    MAX_SCROLL_STEPS,
  );
}

function failureHeaders(failed: FailedResources | null): Headers {
  if (!failed) return {};
  return { 'X-Failed-Stylesheet-Count': failed.stylesheets, 'X-Failed-Resource-Count': failed.total };
}

export function registerScreenshot(services: AppServices): void {
  registerRestEndpoint<ScreenshotBody>(services, {
    name: 'screenshot',
    summary: 'Load a URL or HTML and capture it, or one element of it, as an image.',
    status: 'stable',
    notes: `The X-Failed-*-Count headers are left out when blockAds is on. ${CONSENT_NOTE}`,
    bodySchema: bodySchema({
      extra: { options: SCREENSHOT_OPTIONS, selector: NON_EMPTY_TEXT, scrollPage: FLAG, blockConsentModals: FLAG },
    }),
    handle: async (request) => {
      const { options = {}, selector, scrollPage, blockConsentModals, ...pageBody } = request.body;
      checkOptions(request.body);
      const { ctx } = request;
      const type = options.type ?? 'png';

      await withPreparedPage(
        request,
        pageBody,
        { hideConsentBanners: blockConsentModals === true },
        async ({ page, responseHeaders, failedResources }) => {
          if (scrollPage) await attempt(ctx.signal, 'Scrolling the page', () => scrollThroughPage(page));
          const capture: ImageOptions = { ...options, type, encoding: 'binary' };
          let image: Uint8Array;
          if (selector === undefined) {
            image = await attempt(ctx.signal, 'Taking the screenshot', () => page.screenshot(capture));
          } else {
            const element = await waitForSelector(page, { selector }, ctx.signal);
            if (!element) throw new NotFound(`No element matches "${selector}".`);
            image = await attempt(ctx.signal, 'Taking the screenshot', () => element.screenshot(capture));
          }

          const headers = { ...responseHeaders, ...failureHeaders(failedResources) };
          if (options.encoding === 'base64') sendText(ctx.res, 200, Buffer.from(image).toString('base64'), headers);
          else sendBytes(ctx.res, 200, image, `image/${type}`, headers);
        },
      );
    },
  });
}
