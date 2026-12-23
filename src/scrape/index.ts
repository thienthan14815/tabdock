import { join } from 'node:path';
import type { AppServices } from '../core/services.ts';
import { registerBatchScrape } from './batch-scrape.ts';
import { BackgroundBrowserSlots } from './browser-slots.ts';
import { registerCrawl } from './crawl.ts';
import type { JobContext } from './job-routes.ts';
import { contentLink } from './jobs/content-links.ts';
import { JobRunner } from './jobs/runner.ts';
import { JobStore } from './jobs/store.ts';
import { WebhookSender } from './jobs/webhooks.ts';
import { LIMITS } from './limits.ts';
import { registerMap } from './map.ts';
import { registerSearch } from './search.ts';
import { registerSmartScrape } from './smart-scrape.ts';

/** Registers the web-collection routes: map, smart-scrape, search, and the crawl and batch jobs. */
export function register(services: AppServices): void {
  const logger = services.logger.child('scrape');
  const store = new JobStore(join(services.config.dataDir, 'scrape'), logger);
  const slots = new BackgroundBrowserSlots(services.limiter, services.config.timeoutMs);
  const webhooks = new WebhookSender(services.urlGuard, logger, `Tabdock/${services.version}`);
  const runner = new JobRunner({
    services,
    store,
    runBrowser: slots.run,
    webhooks,
    // Notifications are read long after the request that started the job, so they use the address it came in on.
    contentUrl: (record, index) => contentLink(record.publicBase, record, index),
  });
  const jobs: JobContext = { services, store, runner };

  registerMap(services);
  registerSmartScrape(services);
  registerSearch(services);
  registerCrawl(jobs);
  registerBatchScrape(jobs);

  const tidy = (): void => {
    store
      .ready()
      .then(() => store.sweep())
      .catch((error: unknown) => logger.warn('Stored jobs could not be tidied up', { error }));
  };
  // Jobs cut short by a crash are closed now, not when somebody first asks about them.
  tidy();
  const sweeper = setInterval(tidy, LIMITS.sweepIntervalMs);
  sweeper.unref();

  services.onShutdown(async () => {
    clearInterval(sweeper);
    // Order matters: stop the jobs, wait for their browsers to close, then write what they left.
    await runner.shutdown();
    await slots.idle();
    await webhooks.shutdown();
    await store.flush();
  });
}
