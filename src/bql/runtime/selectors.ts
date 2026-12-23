import type { ElementHandle, JSHandle } from 'puppeteer-core';
import { describeFailure, StepError } from '../errors.ts';
import { MAX_ELEMENTS } from '../limits.ts';
import type { RunContext } from './context.ts';
import { compileGlob } from './network.ts';
import { pageFind, pageSplitDeep } from './page-functions.ts';
import { Deadline, sleep } from './timing.ts';

/** Matches that live in one frame. A deep selector can produce one group per frame. */
export interface MatchGroup {
  list: JSHandle<Element[]>;
  count: number;
}

export interface FindOptions {
  visible?: boolean | null;
  /** Also require the element to intersect the viewport. */
  inViewport?: boolean;
  /** Keep trying until `timeoutMs` has passed. */
  wait: boolean;
  timeoutMs: number;
}

const POLL_MS = 100;
const MAX_SELECTOR_CHARS = 10_000;

export function quote(selector: string): string {
  return JSON.stringify(selector.length > 120 ? `${selector.slice(0, 120)}…` : selector);
}

function count(handle: JSHandle<Element[] | null>): Promise<number> {
  return handle.evaluate((value) => (value === null ? -1 : value.length));
}

function discard(handle: JSHandle): void {
  void handle.dispose().catch(() => undefined);
}

/**
 * One selector, resolved against the current page as often as needed. It remembers what kind of
 * selector the text turned out to be, so polling does not repeat that work.
 */
class SelectorQuery {
  readonly #ctx: RunContext;
  readonly #text: string;
  readonly #visible: boolean;
  readonly #inViewport: boolean;
  #mode: 'auto' | 'css' | 'script' = 'auto';
  #deep: { css: string; frameMatches: ((url: string) => boolean) | null } | null = null;
  /** Why the latest attempt found nothing, when that is more specific than "no match". */
  problem: string | null = null;

  constructor(ctx: RunContext, selector: string, options: FindOptions) {
    const text = selector.trim();
    if (text === '') throw new StepError('The selector is empty.');
    if (text.length > MAX_SELECTOR_CHARS) {
      throw new StepError(`Selectors may be at most ${MAX_SELECTOR_CHARS} characters long.`);
    }
    this.#ctx = ctx;
    this.#text = text;
    this.#visible = options.visible === true;
    this.#inViewport = options.inViewport === true;
  }

  attempt(): Promise<MatchGroup[]> {
    return this.#text.startsWith('<') ? this.#attemptDeep() : this.#attemptMain();
  }

  async #attemptMain(): Promise<MatchGroup[]> {
    const frame = this.#ctx.page.mainFrame();
    if (this.#mode !== 'script') {
      const handle = await frame.evaluateHandle(pageFind, 'auto', this.#text, this.#visible, this.#inViewport);
      const found = await count(handle);
      if (found >= 0) {
        this.#mode = 'css';
        return this.#keep(handle as JSHandle<Element[]>, found);
      }
      discard(handle);
      this.#mode = 'script';
    }

    // Not CSS: the text is the caller's own expression. It is evaluated by the page, never here.
    let value: JSHandle;
    try {
      value = await frame.evaluateHandle(this.#text);
    } catch (error) {
      const reason = describeFailure(error, this.#ctx.redactions);
      this.problem = `it is not valid CSS, and evaluating it as JavaScript failed: ${reason}`;
      return [];
    }
    try {
      const handle = await frame.evaluateHandle(pageFind, 'value', value, this.#visible, this.#inViewport);
      return this.#keep(handle as JSHandle<Element[]>, await count(handle));
    } finally {
      discard(value);
    }
  }

  async #attemptDeep(): Promise<MatchGroup[]> {
    const page = this.#ctx.page;
    if (!this.#deep) {
      const split = await page.mainFrame().evaluate(pageSplitDeep, this.#text.slice(1));
      if (split.css === '') throw new StepError('A deep selector needs a CSS selector after "<".');
      this.#deep = { css: split.css, frameMatches: split.pattern === null ? null : compileGlob(split.pattern) };
    }
    const { css, frameMatches } = this.#deep;
    const groups: MatchGroup[] = [];
    let searched = 0;
    let failure: string | null = null;
    for (const frame of page.frames()) {
      if (frame.detached || (frameMatches && !frameMatches(frame.url()))) continue;
      try {
        const handle = await frame.evaluateHandle(pageFind, 'deep', css, this.#visible, this.#inViewport);
        const found = await count(handle);
        searched += 1;
        groups.push(...this.#keep(handle as JSHandle<Element[]>, found));
      } catch (error) {
        failure = describeFailure(error, this.#ctx.redactions);
      }
    }
    // One frame that is busy navigating is not a problem with the selector; an invalid selector
    // fails in every frame.
    this.problem = groups.length === 0 && searched === 0 ? failure : null;
    return groups;
  }

  #keep(handle: JSHandle<Element[]>, found: number): MatchGroup[] {
    if (found <= 0) {
      discard(handle);
      return [];
    }
    this.problem = null;
    return [{ list: this.#ctx.track(handle), count: found }];
  }
}

interface SearchResult {
  groups: MatchGroup[];
  /** Why nothing was found, when that is more specific than "no match". */
  problem: string | null;
}

async function search(ctx: RunContext, selector: string, options: FindOptions): Promise<SearchResult> {
  const query = new SelectorQuery(ctx, selector, options);
  const deadline = new Deadline(options.timeoutMs);
  for (;;) {
    ctx.throwIfCancelled();
    let groups: MatchGroup[] = [];
    try {
      groups = await query.attempt();
    } catch (error) {
      if (error instanceof StepError) throw error;
      ctx.throwIfCancelled();
      // Usually the document was replaced mid-lookup; the next attempt sees the new one.
      query.problem = describeFailure(error, ctx.redactions);
    }
    if (groups.length > 0) return { groups, problem: null };
    if (!options.wait || deadline.expired) return { groups: [], problem: query.problem };
    await sleep(Math.min(POLL_MS, Math.max(1, deadline.remaining)), ctx.signal);
  }
}

/**
 * Finds the elements a selector matches right now, or keeps looking until the time is up. An empty
 * result means "no match"; a selector that cannot be evaluated at all is an error.
 */
export async function findMatches(ctx: RunContext, selector: string, options: FindOptions): Promise<MatchGroup[]> {
  const { groups, problem } = await search(ctx, selector, options);
  if (groups.length === 0 && problem !== null) throw new StepError(`Selector ${quote(selector)}: ${problem}`);
  return groups;
}

export function totalOf(groups: readonly MatchGroup[]): number {
  return groups.reduce((sum, group) => sum + group.count, 0);
}

export function assertWithinLimit(groups: readonly MatchGroup[], selector: string): void {
  const total = totalOf(groups);
  if (total > MAX_ELEMENTS) {
    throw new StepError(
      `Selector ${quote(selector)} matched ${total} elements; at most ${MAX_ELEMENTS} can be returned. Narrow it down.`,
    );
  }
}

/** The first element a selector matches. Fails with a message that names the selector when there is none. */
export async function requireElement(
  ctx: RunContext,
  selector: string,
  options: FindOptions,
): Promise<ElementHandle<Element>> {
  const { groups, problem } = await search(ctx, selector, options);
  const first = groups[0];
  if (!first) {
    const detail = problem === null ? '' : ` (${problem})`;
    throw new StepError(
      options.wait
        ? `No element matched selector ${quote(selector)} within ${Math.round(options.timeoutMs)} ms${detail}.`
        : `No element matches selector ${quote(selector)}${detail}.`,
    );
  }
  const handle = ctx.track(await first.list.evaluateHandle((list) => list[0]));
  const element = handle.asElement();
  if (!element) throw new StepError(`Selector ${quote(selector)} did not resolve to an element.`);
  return element as ElementHandle<Element>;
}
