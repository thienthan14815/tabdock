import type { HTTPRequest, HTTPResponse, Page } from 'puppeteer-core';
import { StepError } from '../errors.ts';
import { MAX_NETWORK_ENTRIES } from '../limits.ts';
import { abortReason } from './timing.ts';

export interface NetworkEntry {
  /** Position in the order requests were seen, across every page of the run. */
  seq: number;
  page: Page;
  request: HTTPRequest;
  response: HTTPResponse | null;
}

/** The facts a filter looks at. `status` is null until a response has arrived. */
export interface NetworkProbe {
  url: string;
  method: string;
  type: string;
  status: number | null;
}

export interface NetworkFilter {
  url?: ReadonlyArray<string | null> | null;
  method?: ReadonlyArray<string | null> | null;
  type?: ReadonlyArray<string | null> | null;
  status?: ReadonlyArray<number | null> | null;
  operator?: string | null;
}

const MAX_PATTERN_CHARS = 2048;
const MAX_PATTERNS = 50;

function present<T>(values: ReadonlyArray<T | null> | null | undefined): T[] {
  return (values ?? []).filter((value): value is T => value !== null && value !== undefined);
}

/**
 * Compiles a URL pattern in which `*` stands for any run of characters. Matching walks the text
 * once per literal piece, so a hostile pattern cannot make it backtrack the way a regular
 * expression built from the same text could.
 */
export function compileGlob(pattern: string): (text: string) => boolean {
  if (pattern.length > MAX_PATTERN_CHARS) {
    throw new StepError(`URL patterns may be at most ${MAX_PATTERN_CHARS} characters long.`);
  }
  const pieces = pattern.split(/\*+/);
  if (pieces.length === 1) return (text) => text === pattern;
  const first = pieces[0] ?? '';
  const last = pieces[pieces.length - 1] ?? '';
  const middle = pieces.slice(1, -1).filter((piece) => piece !== '');
  return (text) => {
    if (!text.startsWith(first)) return false;
    let position = first.length;
    for (const piece of middle) {
      const at = text.indexOf(piece, position);
      if (at === -1) return false;
      position = at + piece.length;
    }
    return text.length - last.length >= position && text.endsWith(last);
  };
}

/**
 * Builds the test for a set of filters. Values inside one filter are alternatives; `operator`
 * decides whether every given filter has to match or one is enough. No filter at all matches
 * everything.
 */
export function compileFilter(filter: NetworkFilter): (probe: NetworkProbe) => boolean {
  const tests: Array<(probe: NetworkProbe) => boolean> = [];

  const patterns = present(filter.url);
  if (patterns.length > MAX_PATTERNS) throw new StepError(`At most ${MAX_PATTERNS} URL patterns can be given.`);
  if (patterns.length > 0) {
    const globs = patterns.map(compileGlob);
    tests.push((probe) => globs.some((matches) => matches(probe.url)));
  }
  const methods = new Set(present(filter.method));
  if (methods.size > 0) tests.push((probe) => methods.has(probe.method));
  const types = new Set(present(filter.type));
  if (types.size > 0) tests.push((probe) => types.has(probe.type));
  const statuses = new Set(present(filter.status));
  if (statuses.size > 0) tests.push((probe) => probe.status !== null && statuses.has(probe.status));

  if (tests.length === 0) return () => true;
  return filter.operator === 'and'
    ? (probe) => tests.every((test) => test(probe))
    : (probe) => tests.some((test) => test(probe));
}

export function hasFilters(filter: NetworkFilter): boolean {
  return (
    present(filter.url).length > 0 ||
    present(filter.method).length > 0 ||
    present(filter.type).length > 0 ||
    present(filter.status).length > 0
  );
}

export function probeOfRequest(request: HTTPRequest): NetworkProbe {
  return { url: request.url(), method: request.method(), type: request.resourceType(), status: null };
}

export function probeOf(entry: NetworkEntry): NetworkProbe {
  return { ...probeOfRequest(entry.request), status: entry.response ? entry.response.status() : null };
}

/**
 * Remembers what the pages of one run requested and received. It only listens; deciding what
 * happens to a request stays with the page's request policy.
 */
export class NetworkLog {
  readonly #entries: NetworkEntry[] = [];
  readonly #byRequest = new WeakMap<HTTPRequest, NetworkEntry>();
  readonly #pages = new WeakSet<Page>();
  readonly #listeners = new Set<() => void>();
  #seq = 0;

  /** Sequence number of the most recent request. Entries seen later have a higher one. */
  get seq(): number {
    return this.#seq;
  }

  observe(page: Page): void {
    if (this.#pages.has(page)) return;
    this.#pages.add(page);
    page.on('request', (request) => {
      this.#seq += 1;
      const entry: NetworkEntry = { seq: this.#seq, page, request, response: null };
      this.#entries.push(entry);
      this.#byRequest.set(request, entry);
      if (this.#entries.length > MAX_NETWORK_ENTRIES) this.#entries.shift();
      this.#notify();
    });
    page.on('response', (response) => {
      const entry = this.#byRequest.get(response.request());
      if (!entry) return;
      entry.response = response;
      this.#notify();
    });
  }

  /** Entries with a sequence number above `afterSeq`, oldest first. */
  since(afterSeq: number): NetworkEntry[] {
    return this.#entries.filter((entry) => entry.seq > afterSeq);
  }

  /**
   * Resolves with the entries `select` picks as soon as it picks at least one, looking first at
   * what is already known. Resolves with an empty list when the time is up.
   */
  waitFor(
    select: (entries: NetworkEntry[]) => NetworkEntry[],
    options: { afterSeq: number; timeoutMs: number; signal: AbortSignal },
  ): Promise<NetworkEntry[]> {
    return new Promise<NetworkEntry[]>((resolve, reject) => {
      const check = (): boolean => {
        const picked = select(this.since(options.afterSeq));
        if (picked.length === 0) return false;
        finish();
        resolve(picked);
        return true;
      };
      const onAbort = (): void => {
        finish();
        reject(abortReason(options.signal));
      };
      const finish = (): void => {
        clearTimeout(timer);
        this.#listeners.delete(check);
        options.signal.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        finish();
        resolve([]);
      }, options.timeoutMs);
      if (check()) return;
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      this.#listeners.add(check);
      options.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}
