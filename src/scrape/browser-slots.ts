import type { Limiter } from '../core/limiter.ts';
import { RequestTimeout, TooManyRequests } from '../errors.ts';
import { LIMITS } from './limits.ts';

/**
 * Runs one unit of browser work under the caller's concurrency policy. `work` receives a signal
 * that fires when the caller goes away or the unit's time is up; in the second case the runner
 * rejects with `RequestTimeout`.
 */
export type BrowserRunner = <T>(
  work: (signal: AbortSignal) => Promise<T>,
  options: { signal: AbortSignal; timeoutMs: number },
) => Promise<T>;

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

/** Resolves after `ms`, or rejects with the signal's reason as soon as it fires. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<T> {
  throwIfAborted(signal);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new RequestTimeout());
  }, timeoutMs);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (timedOut && !signal.aborted) throw new RequestTimeout();
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The policy for routes that already hold a session slot: the work runs right away, one browser at
 * a time, without asking the limiter again.
 */
export function createInlineRunner(): BrowserRunner {
  let tail: Promise<unknown> = Promise.resolve();
  return (work, { signal, timeoutMs }) => {
    const run = tail.then(() => withDeadline(work, signal, timeoutMs));
    tail = run.catch(() => undefined);
    return run;
  };
}

/** Looking for a free slot costs nothing, so a waiting unit looks often and notices one quickly. */
const FIRST_CAPACITY_CHECK_MS = 100;
const SLOWEST_CAPACITY_CHECK_MS = 1000;

/**
 * The policy for background jobs. Each unit takes a session slot from the server's limiter, so jobs
 * and interactive sessions share one ceiling. A unit only starts when a slot is free right now: it
 * never waits in the limiter's queue, which stays reserved for callers that are waiting on a
 * response. When more than one slot exists, jobs also leave one of them alone.
 */
export class BackgroundBrowserSlots {
  readonly #limiter: Limiter;
  readonly #sessionLimitMs: number;
  readonly #maxUnits: number;
  readonly #waiters: Array<() => void> = [];
  readonly #unwinding = new Set<Promise<void>>();
  #active = 0;

  constructor(limiter: Limiter, sessionLimitMs: number) {
    this.#limiter = limiter;
    this.#sessionLimitMs = sessionLimitMs;
    this.#maxUnits = Math.max(1, limiter.concurrent - 1);
  }

  readonly run: BrowserRunner = async (work, { signal, timeoutMs }) => {
    await this.#enter(signal);
    try {
      // Background work obeys the same session time limit as everything else.
      const limit = this.#sessionLimitMs > 0 ? Math.min(timeoutMs, this.#sessionLimitMs) : timeoutMs;
      const giveUpAt = Date.now() + LIMITS.capacityWaitMs;
      let pause = FIRST_CAPACITY_CHECK_MS;
      for (;;) {
        throwIfAborted(signal);
        if (this.#limiter.running < this.#limiter.concurrent) {
          try {
            return await this.#limiter.run((unitSignal) => this.#track(work(unitSignal)), { timeoutMs: limit, signal });
          } catch (error) {
            // The browser manager refuses launches with 429 when too many browsers are open.
            if (!(error instanceof TooManyRequests)) throw error;
          }
        }
        if (Date.now() + pause > giveUpAt) throw new TooManyRequests('No browser slot became free in time.');
        await sleep(pause, signal);
        pause = Math.min(pause * 2, SLOWEST_CAPACITY_CHECK_MS);
      }
    } finally {
      this.#leave();
    }
  };

  /** Resolves once every unit that was started has finished closing its browser. */
  async idle(): Promise<void> {
    while (this.#unwinding.size > 0) await Promise.allSettled([...this.#unwinding]);
  }

  /** The limiter answers a timeout or an abort before the unit has unwound; this keeps track of the rest. */
  #track<T>(unit: Promise<T>): Promise<T> {
    const settled = unit.then(
      () => undefined,
      () => undefined,
    );
    this.#unwinding.add(settled);
    void settled.then(() => this.#unwinding.delete(settled));
    return unit;
  }

  #enter(signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.#active < this.#maxUnits) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(admit);
        if (index !== -1) this.#waiters.splice(index, 1);
        reject(signal.reason as Error);
      };
      // The slot is handed over directly, so `#active` already counts this unit when it resumes.
      const admit = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      this.#waiters.push(admit);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #leave(): void {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#active -= 1;
  }
}
