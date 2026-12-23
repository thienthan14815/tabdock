import type { ManagedBrowser } from '../../browsers/manager.ts';
import { TooManyRequests } from '../../errors.ts';

const CURRENT_PAGE = Symbol('bql.currentPage');
const BUSY = Symbol('bql.busy');

/** Notes which page a run ended on, so the next run on the same browser carries on there. */
export function rememberPage(managed: ManagedBrowser, targetId: string): void {
  managed.state.set(CURRENT_PAGE, targetId);
}

export function rememberedPage(managed: ManagedBrowser): string | null {
  const targetId = managed.state.get(CURRENT_PAGE);
  return typeof targetId === 'string' ? targetId : null;
}

/**
 * Marks a browser as running a document and returns the function that clears the mark. Two runs
 * on one page would trample each other's steps, so the second one is turned away.
 */
export function claim(managed: ManagedBrowser): () => void {
  if (managed.state.get(BUSY) === true) {
    throw new TooManyRequests('Another document is already running on this browser; wait for it to finish.');
  }
  managed.state.set(BUSY, true);
  return () => {
    managed.state.delete(BUSY);
  };
}
