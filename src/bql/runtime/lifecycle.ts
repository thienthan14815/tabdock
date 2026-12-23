import type { CDPSession, PuppeteerLifeCycleEvent } from 'puppeteer-core';
import { StepError } from '../errors.ts';
import { abortReason } from './timing.ts';

/** `waitUntil` values the driver waits for itself. */
const DRIVER_EVENTS: Record<string, PuppeteerLifeCycleEvent> = {
  load: 'load',
  domContentLoaded: 'domcontentloaded',
  networkIdle: 'networkidle0',
  networkAlmostIdle: 'networkidle2',
};

/** `waitUntil` values that exist only as protocol lifecycle events, with the protocol's spelling. */
const TRACKED_EVENTS: Record<string, string> = {
  firstContentfulPaint: 'firstContentfulPaint',
  firstMeaningfulPaint: 'firstMeaningfulPaint',
  interactiveTime: 'InteractiveTime',
};

/** A page that paints nothing never reports a paint; a quiet network stands in for it. */
const FALLBACK_EVENT = 'networkIdle';
const REMEMBERED_DOCUMENTS = 8;

export interface WaitPlan {
  /** Passed to the driver. Empty means "as soon as the new document starts to arrive". */
  driver: PuppeteerLifeCycleEvent[];
  /** Waited for afterwards through `LifecycleTracker`. */
  tracked: string[];
}

export function waitPlan(values: ReadonlyArray<string | null | undefined>): WaitPlan {
  const driver = new Set<PuppeteerLifeCycleEvent>();
  const tracked = new Set<string>();
  for (const value of values) {
    if (!value || value === 'commit') continue;
    const native = DRIVER_EVENTS[value];
    const event = TRACKED_EVENTS[value];
    if (native) driver.add(native);
    else if (event) tracked.add(event);
    else throw new StepError(`"${value}" is not a known waitUntil value.`);
  }
  return { driver: [...driver], tracked: [...tracked] };
}

/** Protocol spelling of the `waitUntil` values the driver otherwise handles. */
const STATE_EVENTS: Record<string, string> = {
  load: 'load',
  domContentLoaded: 'DOMContentLoaded',
  networkIdle: 'networkIdle',
  networkAlmostIdle: 'networkAlmostIdle',
};

/**
 * The protocol events that tell whether a document that is already there has reached `waitUntil`.
 * Used when no navigation is started, so the driver has nothing to wait on.
 */
export function stateEvents(waitUntil: string): string[] {
  if (waitUntil === 'commit') return [];
  const name = STATE_EVENTS[waitUntil] ?? TRACKED_EVENTS[waitUntil];
  if (name === undefined) throw new StepError(`"${waitUntil}" is not a known waitUntil value.`);
  return [name];
}

/** Records the lifecycle events of a page's main frame, per loaded document. */
export class LifecycleTracker {
  readonly #client: CDPSession;
  readonly #frameId: string;
  readonly #events = new Map<string, Set<string>>();
  readonly #listeners = new Set<() => void>();

  private constructor(client: CDPSession, frameId: string) {
    this.#client = client;
    this.#frameId = frameId;
    client.on('Page.lifecycleEvent', (event) => {
      if (event.frameId !== this.#frameId) return;
      let seen = this.#events.get(event.loaderId);
      if (!seen) {
        seen = new Set();
        this.#events.set(event.loaderId, seen);
        const oldest = this.#events.keys().next().value;
        if (this.#events.size > REMEMBERED_DOCUMENTS && oldest !== undefined) this.#events.delete(oldest);
      }
      seen.add(event.name);
      for (const listener of [...this.#listeners]) listener();
    });
  }

  static async attach(client: CDPSession): Promise<LifecycleTracker> {
    await client.send('Page.enable');
    const { frameTree } = await client.send('Page.getFrameTree');
    const tracker = new LifecycleTracker(client, frameTree.frame.id);
    // Turning the events on also replays the ones the current document has already reached.
    await client.send('Page.setLifecycleEventsEnabled', { enabled: true });
    return tracker;
  }

  /** Waits until the document now in the main frame has reached every named event. */
  async waitFor(names: readonly string[], timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (names.length === 0) return;
    const { frameTree } = await this.#client.send('Page.getFrameTree');
    const loaderId = frameTree.frame.loaderId;
    const reached = (): boolean => {
      const seen = this.#events.get(loaderId);
      return seen !== undefined && (seen.has(FALLBACK_EVENT) || names.every((name) => seen.has(name)));
    };
    if (reached()) return;

    await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.#listeners.delete(check);
        signal.removeEventListener('abort', onAbort);
      };
      const check = (): void => {
        if (!reached()) return;
        finish();
        resolve();
      };
      const onAbort = (): void => {
        finish();
        reject(abortReason(signal));
      };
      const timer = setTimeout(() => {
        finish();
        reject(new StepError(`The page did not reach ${names.join(', ')} within ${Math.round(timeoutMs)} ms.`));
      }, timeoutMs);
      this.#listeners.add(check);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
