import { createContext, Script } from 'node:vm';

/** Thrown by `runBounded` when the work was stopped at its time limit. */
export class TimeLimitExceeded extends Error {
  constructor(ms: number) {
    super(`The work did not finish within ${ms} ms.`);
    this.name = 'TimeLimitExceeded';
  }
}

const holder = createContext(Object.create(null) as { work?: () => unknown });
/** Fixed text. Nothing from a request is ever compiled here: the script only calls the function it is handed. */
const call = new Script('work()');

/**
 * Runs synchronous work and stops it when it takes longer than `ms`.
 *
 * It exists for one kind of work: matching a regular expression that a caller wrote. Such an
 * expression can take exponential time on a short input, and while it runs nothing else in the
 * server does. The limit costs roughly a tenth of a millisecond per call, so put a whole batch of
 * matches in one call rather than calling once per match.
 */
export function runBounded<T>(work: () => T, ms: number): T {
  const outer = holder.work;
  holder.work = work;
  try {
    return call.runInContext(holder, { timeout: Math.max(1, Math.floor(ms)) }) as T;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new TimeLimitExceeded(ms);
    throw error;
  } finally {
    holder.work = outer;
  }
}
