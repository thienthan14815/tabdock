import type { Logger } from '../../logger.ts';
import { guardedFetch } from '../../net/guarded-fetch.ts';
import type { UrlGuard } from '../../net/url-guard.ts';
import { sleep } from '../browser-slots.ts';
import { LIMITS } from '../limits.ts';

interface Queue {
  tail: Promise<void>;
  waiting: number;
}

const RETRY_DELAYS_MS = [1000, 3000];

/**
 * Posts job notifications to the address the caller gave. Deliveries of one job go out in order,
 * one at a time. The address is caller-supplied, so every attempt passes the URL guard, and
 * redirects are not followed: a notification must be accepted where it was sent.
 */
export class WebhookSender {
  readonly #guard: UrlGuard;
  readonly #logger: Logger;
  readonly #userAgent: string;
  readonly #queues = new Map<string, Queue>();
  readonly #stop = new AbortController();

  constructor(guard: UrlGuard, logger: Logger, userAgent: string) {
    this.#guard = guard;
    this.#logger = logger;
    this.#userAgent = userAgent;
  }

  /** Queues a notification. `droppable` ones are skipped when the receiver cannot keep up. */
  enqueue(jobId: string, url: string, payload: unknown, droppable = false): void {
    if (this.#stop.signal.aborted) return;
    const queue = this.#queues.get(jobId) ?? { tail: Promise.resolve(), waiting: 0 };
    if (droppable && queue.waiting >= LIMITS.webhookMaxQueued) return;
    queue.waiting += 1;
    const body = JSON.stringify(payload);
    queue.tail = queue.tail.then(async () => {
      try {
        await this.#deliver(url, body);
      } finally {
        queue.waiting -= 1;
        if (queue.waiting === 0) this.#queues.delete(jobId);
      }
    });
    this.#queues.set(jobId, queue);
  }

  /** Resolves when the notifications queued so far for a job were sent or given up on. */
  async drained(jobId: string): Promise<void> {
    await this.#queues.get(jobId)?.tail;
  }

  /** Abandons pending deliveries and waits for the one in flight to unwind. */
  async shutdown(): Promise<void> {
    this.#stop.abort(new DOMException('The server is shutting down.', 'AbortError'));
    await Promise.allSettled([...this.#queues.values()].map((queue) => queue.tail));
  }

  async #deliver(url: string, body: string): Promise<void> {
    const signal = this.#stop.signal;
    for (let attempt = 1; attempt <= LIMITS.webhookAttempts; attempt += 1) {
      if (signal.aborted) return;
      try {
        const response = await guardedFetch(this.#guard, url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': this.#userAgent },
          body,
          timeoutMs: LIMITS.webhookTimeoutMs,
          maxBytes: 64 * 1024,
          maxRedirects: 0,
          signal,
        });
        if (response.status >= 200 && response.status <= 299) return;
        this.#logger.debug('A job notification was not accepted', { status: response.status, attempt });
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.debug('A job notification could not be delivered', { attempt, error });
      }
      const pause = RETRY_DELAYS_MS[attempt - 1];
      if (pause === undefined || attempt === LIMITS.webhookAttempts) break;
      try {
        await sleep(pause, signal);
      } catch {
        return;
      }
    }
    this.#logger.warn('A job notification was given up on after repeated failures');
  }
}
