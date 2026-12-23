import type { PDFOptions, ScreenshotOptions } from 'puppeteer-core';
import { StepError } from '../errors.ts';
import type { RunContext } from '../runtime/context.ts';
import { pageContentSize, pageWaitForImages } from '../runtime/page-functions.ts';
import { requireElement } from '../runtime/selectors.ts';
import { Deadline, elapsed, now, withTimeout } from '../runtime/timing.ts';
import { given, step, type Optional, type StepResolver } from './shared.ts';

interface ScreenshotArgs {
  captureBeyondViewport?: Optional<boolean>;
  clip?: Optional<{
    height?: Optional<number>;
    scale?: Optional<number>;
    width?: Optional<number>;
    x?: Optional<number>;
    y?: Optional<number>;
  }>;
  fromSurface?: Optional<boolean>;
  fullPage?: Optional<boolean>;
  omitBackground?: Optional<boolean>;
  optimizeForSpeed?: Optional<boolean>;
  quality?: Optional<number>;
  selector?: Optional<string>;
  type?: Optional<'jpeg' | 'png' | 'webp'>;
  timeout?: Optional<number>;
  waitForImages?: Optional<boolean>;
}

interface PdfArgs {
  displayHeaderFooter?: Optional<boolean>;
  format?: Optional<PDFOptions['format']>;
  footerTemplate?: Optional<string>;
  generateDocumentOutline?: Optional<boolean>;
  generateTaggedPDF?: Optional<boolean>;
  landscape?: Optional<boolean>;
  printBackground?: Optional<boolean>;
  omitBackground?: Optional<boolean>;
  scale?: Optional<number>;
  timeout?: Optional<number>;
  waitForImages?: Optional<boolean>;
  waitForFonts?: Optional<boolean>;
  fullPage?: Optional<boolean>;
  width?: unknown;
  headerTemplate?: Optional<string>;
  height?: unknown;
  marginBottom?: unknown;
  marginLeft?: unknown;
  marginRight?: unknown;
  marginTop?: unknown;
  pageRanges?: Optional<string>;
  preferCSSPageSize?: Optional<boolean>;
  transferMode?: Optional<string>;
}

const LENGTH = /^\d+(?:\.\d+)?(?:px|in|cm|mm)?$/;
const TRANSFER_MODES = new Set(['ReturnAsBase64', 'ReturnAsStream']);

async function settleImages(ctx: RunContext, wanted: Optional<boolean>, deadline: Deadline): Promise<void> {
  if (wanted !== true) return;
  const budget = Math.max(1, deadline.remaining);
  // The page-side wait gives up by itself; the outer limit covers a page that stops responding.
  await withTimeout(
    ctx.page.mainFrame().evaluate(pageWaitForImages, budget),
    budget + 1000,
    'The page did not answer while waiting for its images.',
  );
}

const screenshot = step<ScreenshotArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  const deadline = new Deadline(timeoutMs);
  const type = args.type ?? 'png';
  if (given(args.quality)) {
    if (type === 'png') throw new StepError('"quality" applies to jpeg and webp screenshots only.');
    if (!Number.isInteger(args.quality) || args.quality < 0 || args.quality > 100) {
      throw new StepError('"quality" must be a whole number between 0 and 100.');
    }
  }
  if (given(args.clip) && args.fullPage === true) {
    throw new StepError('screenshot accepts "clip" or "fullPage", not both.');
  }
  if (given(args.selector) && (given(args.clip) || args.fullPage === true)) {
    throw new StepError('A screenshot of an element cannot also use "clip" or "fullPage".');
  }

  const options: ScreenshotOptions & { encoding: 'base64' } = {
    type,
    encoding: 'base64',
    ...(given(args.quality) ? { quality: args.quality } : {}),
    ...(given(args.fullPage) ? { fullPage: args.fullPage } : {}),
    ...(given(args.omitBackground) ? { omitBackground: args.omitBackground } : {}),
    ...(given(args.optimizeForSpeed) ? { optimizeForSpeed: args.optimizeForSpeed } : {}),
    ...(given(args.fromSurface) ? { fromSurface: args.fromSurface } : {}),
    ...(given(args.captureBeyondViewport) ? { captureBeyondViewport: args.captureBeyondViewport } : {}),
  };
  if (given(args.clip)) {
    const { x, y, width, height, scale } = args.clip;
    if (!given(x) || !given(y) || !given(width) || !given(height) || width <= 0 || height <= 0) {
      throw new StepError('"clip" needs x, y, and a width and height greater than 0.');
    }
    options.clip = { x, y, width, height, ...(given(scale) ? { scale } : {}) };
  }

  await settleImages(ctx, args.waitForImages, deadline);
  const message = `The screenshot was not ready within ${Math.round(timeoutMs)} ms.`;
  let base64: string;
  if (given(args.selector)) {
    const element = await requireElement(ctx, args.selector, {
      visible: false,
      wait: true,
      timeoutMs: Math.max(1, deadline.remaining),
    });
    base64 = await withTimeout(element.screenshot(options), Math.max(1, deadline.remaining), message);
  } else {
    base64 = await withTimeout(ctx.page.screenshot(options), Math.max(1, deadline.remaining), message);
  }
  return { base64, format: type, time: elapsed(startedAt) };
});

/** A paper size or margin: a number of pixels, or a number with one of the units the printer knows. */
function length(value: unknown, name: string): string | number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && LENGTH.test(value.trim())) return value.trim();
  throw new StepError(`"${name}" must be a number of pixels or a length such as "10cm", "2in", "25mm" or "96px".`);
}

const pdf = step<PdfArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  const deadline = new Deadline(timeoutMs);
  if (given(args.transferMode) && !TRANSFER_MODES.has(args.transferMode)) {
    throw new StepError('"transferMode" must be ReturnAsBase64 or ReturnAsStream.');
  }

  const margin = {
    top: length(args.marginTop, 'marginTop'),
    right: length(args.marginRight, 'marginRight'),
    bottom: length(args.marginBottom, 'marginBottom'),
    left: length(args.marginLeft, 'marginLeft'),
  };
  const options: PDFOptions = {
    ...(given(args.displayHeaderFooter) ? { displayHeaderFooter: args.displayHeaderFooter } : {}),
    ...(given(args.headerTemplate) ? { headerTemplate: args.headerTemplate } : {}),
    ...(given(args.footerTemplate) ? { footerTemplate: args.footerTemplate } : {}),
    ...(given(args.format) ? { format: args.format } : {}),
    ...(given(args.landscape) ? { landscape: args.landscape } : {}),
    ...(given(args.printBackground) ? { printBackground: args.printBackground } : {}),
    ...(given(args.omitBackground) ? { omitBackground: args.omitBackground } : {}),
    ...(given(args.scale) ? { scale: args.scale } : {}),
    ...(given(args.pageRanges) ? { pageRanges: args.pageRanges } : {}),
    ...(given(args.preferCSSPageSize) ? { preferCSSPageSize: args.preferCSSPageSize } : {}),
    ...(given(args.generateTaggedPDF) ? { tagged: args.generateTaggedPDF } : {}),
    ...(given(args.generateDocumentOutline) ? { outline: args.generateDocumentOutline } : {}),
    ...(given(args.waitForFonts) ? { waitForFonts: args.waitForFonts } : {}),
    margin: Object.fromEntries(Object.entries(margin).filter(([, value]) => value !== undefined)),
  };
  const width = length(args.width, 'width');
  const height = length(args.height, 'height');
  if (width !== undefined) options.width = width;
  if (height !== undefined) options.height = height;

  await settleImages(ctx, args.waitForImages, deadline);
  if (args.fullPage === true) {
    // One sheet as large as the content, so nothing is cut at a page break.
    const size = await ctx.page.mainFrame().evaluate(pageContentSize);
    options.width = Math.max(1, Math.ceil(size.width));
    options.height = Math.max(1, Math.ceil(size.height)) + 1;
    options.pageRanges = '1';
    options.preferCSSPageSize = false;
    delete options.format;
  }

  const budget = Math.max(1, deadline.remaining);
  const bytes = await withTimeout(
    ctx.page.pdf({ ...options, timeout: budget }),
    budget + 1000,
    `The PDF was not ready within ${Math.round(timeoutMs)} ms.`,
  );
  return { base64: Buffer.from(bytes).toString('base64'), size: bytes.byteLength, time: elapsed(startedAt) };
});

export const captureSteps: Record<string, StepResolver> = { screenshot, pdf };
