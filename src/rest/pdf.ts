import type { PDFOptions } from 'puppeteer-core';
import { sendBytes } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadRequest } from '../errors.ts';
import { bodySchema, schemaParts, type PageBody } from './body-schema.ts';
import { attempt } from './browser-errors.ts';
import { CONSENT_NOTE } from './consent.ts';
import { registerRestEndpoint } from './endpoint.ts';
import { withPreparedPage } from './prepare-page.ts';

interface PdfBody extends PageBody {
  /** The driver's PDF options, minus `path`: nothing is written to the server's disk. */
  options?: Omit<PDFOptions, 'path'> & { fullPage?: boolean };
  blockConsentModals?: boolean;
}

const { record, TEXT, FLAG, MILLISECONDS } = schemaParts;
const LENGTH = { type: ['string', 'number'] };
const FORMATS = ['Letter', 'Legal', 'Tabloid', 'Ledger', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6'];

const PDF_OPTIONS = record({
  scale: { type: 'number', minimum: 0.1, maximum: 2 },
  displayHeaderFooter: FLAG,
  headerTemplate: TEXT,
  footerTemplate: TEXT,
  printBackground: FLAG,
  landscape: FLAG,
  pageRanges: TEXT,
  format: { enum: [...new Set(FORMATS.flatMap((name) => [name, name.toUpperCase(), name.toLowerCase()]))] },
  width: LENGTH,
  height: LENGTH,
  preferCSSPageSize: FLAG,
  margin: record({ top: LENGTH, bottom: LENGTH, left: LENGTH, right: LENGTH }),
  omitBackground: FLAG,
  tagged: FLAG,
  outline: FLAG,
  timeout: MILLISECONDS,
  waitForFonts: FLAG,
  fullPage: FLAG,
});

export function registerPdf(services: AppServices): void {
  registerRestEndpoint<PdfBody>(services, {
    name: 'pdf',
    summary: 'Load a URL or HTML and print it to a PDF.',
    status: 'stable',
    notes: `options.fullPage is refused: a PDF is paginated; set width and height for a single long page. ${CONSENT_NOTE}`,
    bodySchema: bodySchema({ extra: { options: PDF_OPTIONS, blockConsentModals: FLAG } }),
    handle: async (request) => {
      const { options: requested = {}, blockConsentModals, ...pageBody } = request.body;
      const { fullPage, ...options } = requested;
      if (fullPage) {
        throw new BadRequest(
          'options.fullPage is not supported for PDFs, which are paginated. Set options.width and options.height for a single long page.',
        );
      }
      const { ctx } = request;
      await withPreparedPage(
        request,
        pageBody,
        { hideConsentBanners: blockConsentModals === true },
        async ({ page, responseHeaders }) => {
          const pdf = await attempt(ctx.signal, 'Printing the PDF', () => page.pdf(options));
          sendBytes(ctx.res, 200, pdf, 'application/pdf', responseHeaders);
        },
      );
    },
  });
}
