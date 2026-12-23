import type { AlertUrls } from '../config.ts';
import type { Logger } from '../logger.ts';

export type AlertKind = keyof AlertUrls;

const REQUEST_TIMEOUT_MS = 5000;
const MIN_INTERVAL_MS = 1000;

/** Calls operator-configured alert URLs with a bodiless GET. Failures are logged, never thrown. */
export class Alerts {
  readonly #urls: AlertUrls;
  readonly #logger: Logger;
  readonly #lastFired = new Map<AlertKind, number>();
  readonly #pending = new Set<Promise<void>>();

  constructor(urls: AlertUrls, logger: Logger) {
    this.#urls = urls;
    this.#logger = logger;
  }

  fire(kind: AlertKind, query: Record<string, string> = {}): void {
    const target = this.#urls[kind];
    if (!target) return;

    const now = Date.now();
    if (now - (this.#lastFired.get(kind) ?? 0) < MIN_INTERVAL_MS) return;
    this.#lastFired.set(kind, now);

    const url = new URL(target);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);

    const request = fetch(url, { method: 'GET', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'manual' })
      .then((response) => {
        void response.body?.cancel();
        if (!response.ok)
          this.#logger.warn('Alert URL answered with an error status', { kind, status: response.status });
      })
      .catch((error: unknown) => {
        this.#logger.warn('Alert URL could not be reached', { kind, error });
      })
      .finally(() => {
        this.#pending.delete(request);
      });
    this.#pending.add(request);
  }

  async settle(): Promise<void> {
    await Promise.allSettled([...this.#pending]);
  }
}
