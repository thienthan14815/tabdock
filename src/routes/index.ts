import { register as registerBql } from '../bql/index.ts';
import type { AppServices } from '../core/services.ts';
import { register as registerLive } from '../live/index.ts';
import { register as registerRest } from '../rest/index.ts';
import { register as registerScrape } from '../scrape/index.ts';
import { register as registerSessions } from '../sessions/index.ts';
import { registerDocsRoutes } from './docs.ts';
import { registerManagementRoutes } from './management.ts';
import { registerUnsupportedRoutes } from './unsupported.ts';
import { registerWsRoutes } from './ws.ts';

/** The one place that knows every route group. Order only matters between overlapping patterns. */
export function registerRoutes(services: AppServices): void {
  registerManagementRoutes(services);
  registerDocsRoutes(services);
  registerWsRoutes(services);
  registerLive(services);
  registerSessions(services);
  registerRest(services);
  registerBql(services);
  registerScrape(services);
  registerUnsupportedRoutes(services);
}
