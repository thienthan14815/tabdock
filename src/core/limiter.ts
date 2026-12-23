import { isAbortError, RequestTimeout, TooManyRequests } from '../errors.ts';

export type JobOutcome = 'success' | 'error' | 'timeout' | 'aborted';

export interface LimiterHooks {
  onQueued?: (waiting: number) => void;
  onRejected?: () => void;
  onSettled?: (result: { outcome: JobOutcome; durationMs: number; error?: unknown }) => void;
}

export interface RunOptions {
  /** Milliseconds the job may run; -1 disables the limit. */
  timeoutMs: number;
  /** Aborts the job, or removes it from the queue, when the caller goes away. */
  signal?: AbortSignal;
  /**
   * For a job that lasts as long as its client stays connected (a WebSocket session). The client
   * leaving is then the ordinary end: the job is still told through its signal, but it is given
   * the time to finish and the outcome is decided by how it finishes, not by the departure.
   */
  endsWithClient?: boolean;
}

interface Waiter {
  start: () => void;
}

/** A slot is forcibly released this long after an aborted job fails to settle. */
const FORCE_RELEASE_MS = 10_000;

export class ClientAborted extends Error {
  constructor() {
    super('The client closed the connection.');
    this.name = 'AbortError';
  }
}

export class Limiter {
  readonly #concurrent: number;
  readonly #maxQueued: number;
  readonly #hooks: LimiterHooks;
  readonly #queue: Waiter[] = [];
  #running = 0;

  constructor(options: { concurrent: number; queued: number }, hooks: LimiterHooks = {}) {
    this.#concurrent = options.concurrent;
    this.#maxQueued = options.queued;
    this.#hooks = hooks;
  }

  get running(): number {
    return this.#running;
  }

  get waiting(): number {
    return this.#queue.length;
  }

  get concurrent(): number {
    return this.#concurrent;
  }

  get maxQueued(): number {
    return this.#maxQueued;
  }

  get hasCapacity(): boolean {
    return this.#running < this.#concurrent || this.#queue.length < this.#maxQueued;
  }

  async run<T>(job: (signal: AbortSignal) => Promise<T>, options: RunOptions): Promise<T> {
    if (options.signal?.aborted) throw new ClientAborted();

    if (this.#running < this.#concurrent) {
      this.#running += 1;
    } else {
      if (this.#queue.length >= this.#maxQueued) {
        this.#hooks.onRejected?.();
        throw new TooManyRequests();
      }
      // Resolves with a slot already reserved for this caller.
      await this.#waitForSlot(options.signal);
    }
    return this.#execute(job, options);
  }

  #waitForSlot(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.#queue.indexOf(waiter);
        if (index === -1) return;
        this.#queue.splice(index, 1);
        reject(new ClientAborted());
      };
      const waiter: Waiter = {
        start: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      this.#queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#hooks.onQueued?.(this.#queue.length);
    });
  }

  #release(): void {
    this.#running -= 1;
    while (this.#running < this.#concurrent) {
      const next = this.#queue.shift();
      if (!next) return;
      this.#running += 1;
      next.start();
    }
  }

  /** Runs a job that already holds a slot. */
  async #execute<T>(job: (signal: AbortSignal) => Promise<T>, options: RunOptions): Promise<T> {
    if (options.signal?.aborted) {
      this.#release();
      throw new ClientAborted();
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    // Held in an object because it is assigned from timer and event callbacks.
    const state: { outcome: JobOutcome | null } = { outcome: null };

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.#release();
    };

    const timer =
      options.timeoutMs > 0
        ? setTimeout(() => {
            state.outcome ??= 'timeout';
            controller.abort(new RequestTimeout());
          }, options.timeoutMs)
        : null;

    let clientLeft = false;
    const onClientAbort = (): void => {
      clientLeft = true;
      if (!options.endsWithClient) state.outcome ??= 'aborted';
      controller.abort(new ClientAborted());
    };
    options.signal?.addEventListener('abort', onClientAbort, { once: true });

    const jobPromise = (async () => job(controller.signal))();
    void jobPromise.then(release, release);

    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        'abort',
        () => {
          // The job keeps its slot until it settles, but never longer than the grace period.
          setTimeout(() => {
            release();
            state.outcome ??= 'aborted';
            reject(controller.signal.reason);
          }, FORCE_RELEASE_MS).unref();
          // No outcome yet means the client of a session that ends with its client has left: wait
          // for the job itself. Every other abort ends the wait now.
          if (state.outcome !== null) reject(controller.signal.reason);
        },
        { once: true },
      );
    });
    aborted.catch(() => undefined);

    try {
      const value = await Promise.race([jobPromise, aborted]);
      state.outcome ??= 'success';
      this.#hooks.onSettled?.({ outcome: state.outcome, durationMs: Date.now() - startedAt });
      return value;
    } catch (error) {
      // A job that was cut short because its client left did not fail by itself.
      state.outcome ??= clientLeft && isAbortError(error) ? 'aborted' : 'error';
      this.#hooks.onSettled?.({ outcome: state.outcome, durationMs: Date.now() - startedAt, error });
      throw state.outcome === 'timeout' ? new RequestTimeout() : error;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onClientAbort);
    }
  }
}
