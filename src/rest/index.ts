import type { AppServices } from '../core/services.ts';
import { registerContent } from './content.ts';
import { registerDownload } from './download.ts';
import { registerExport } from './export.ts';
import { registerFunction } from './function.ts';
import { registerPdf } from './pdf.ts';
import { registerPerformance } from './performance.ts';
import { registerScrape } from './scrape.ts';
import { registerScreenshot } from './screenshot.ts';
import { registerUnblock } from './unblock.ts';
import { ConnectTickets } from './user-code.ts';

/** Registers the REST operations. Each one is served at `/name` and under `/chromium`, `/chrome` and `/edge`. */
export function register(services: AppServices): void {
  // One registry per server: the callback route and the two operations that run code share it.
  const tickets = new ConnectTickets();

  registerContent(services);
  registerPdf(services);
  registerScreenshot(services);
  registerScrape(services);
  registerFunction(services, tickets);
  registerDownload(services, tickets);
  registerExport(services);
  registerPerformance(services);
  registerUnblock(services);
}
