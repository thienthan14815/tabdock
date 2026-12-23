import type { JSHandle } from 'puppeteer-core';
import { StepError } from '../errors.ts';
import { MAX_TIMEOUT_MS } from '../limits.ts';
import type { RunContext } from '../runtime/context.ts';
import { compileFilter, probeOf, probeOfRequest, type NetworkEntry } from '../runtime/network.ts';
import { pageAwaitEvent, pageWatchEvent, type EventWatch } from '../runtime/page-functions.ts';
import { findMatches, quote, requireElement } from '../runtime/selectors.ts';
import { Deadline, elapsed, now, sleep, withTimeout } from '../runtime/timing.ts';
import { given, step, type Optional, type StepResolver } from './shared.ts';

interface WaitForSelectorArgs {
  selector: string;
  timeout?: Optional<number>;
  visible?: Optional<boolean>;
  hidden?: Optional<boolean>;
}

interface WaitForFunctionArgs {
  fn: string;
  polling?: Optional<number>;
  pollingType?: Optional<'raf' | 'mutation'>;
  timeout?: Optional<number>;
}

interface EventArgs {
  event: string;
  timeout?: Optional<number>;
}

interface WaitForRequestArgs {
  method?: Optional<string>;
  operator?: Optional<string>;
  timeout?: Optional<number>;
  url?: Optional<string>;
}

interface WaitForResponseArgs {
  codes?: Optional<Array<number | null>>;
  statuses?: Optional<Array<number | null>>;
  operator?: Optional<string>;
  url?: Optional<string>;
}

const HIDDEN_POLL_MS = 100;

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

const waitForSelector = step<WaitForSelectorArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  if (args.hidden === true) {
    if (args.visible === true) throw new StepError('waitForSelector accepts "visible" or "hidden", not both.');
    const deadline = new Deadline(timeoutMs);
    for (;;) {
      const shown = await findMatches(ctx, args.selector, { visible: true, wait: false, timeoutMs: 0 });
      // Handles from a poll are of no further use, and a long wait would pile them up.
      await ctx.releaseHandles();
      if (shown.length === 0) {
        return { selector: args.selector, time: elapsed(startedAt), x: null, y: null, width: null, height: null };
      }
      if (deadline.expired) {
        throw new StepError(
          `An element matching ${quote(args.selector)} was still shown after ${Math.round(timeoutMs)} ms.`,
        );
      }
      await sleep(HIDDEN_POLL_MS, ctx.signal);
    }
  }
  const element = await requireElement(ctx, args.selector, {
    visible: args.visible === true,
    wait: true,
    timeoutMs,
  });
  const box = await element.boundingBox();
  return {
    selector: args.selector,
    time: elapsed(startedAt),
    x: box?.x ?? null,
    y: box?.y ?? null,
    width: box?.width ?? null,
    height: box?.height ?? null,
  };
});

const waitForTimeout = step<{ time: number }>(async (args, ctx) => {
  const startedAt = now();
  if (!Number.isFinite(args.time) || args.time < 0 || args.time > MAX_TIMEOUT_MS) {
    throw new StepError(`"time" must be between 0 and ${MAX_TIMEOUT_MS} milliseconds.`);
  }
  await sleep(args.time, ctx.signal);
  return { time: elapsed(startedAt) };
});

const waitForFunction = step<WaitForFunctionArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  if (given(args.polling) && (!Number.isFinite(args.polling) || args.polling <= 0)) {
    throw new StepError('"polling" must be a positive number of milliseconds.');
  }
  // The caller's text may be an expression or a function; either way only the page evaluates it.
  const source = `((value) => (typeof value === 'function' ? value() : value))(\n${args.fn}\n)`;
  try {
    const handle = await ctx.page.waitForFunction(source, {
      polling: given(args.polling) ? args.polling : (args.pollingType ?? 'raf'),
      timeout: timeoutMs,
    });
    ctx.track(handle);
  } catch (error) {
    if (!isTimeout(error)) throw error;
    throw new StepError(`The function did not return a truthy value within ${Math.round(timeoutMs)} ms.`);
  }
  return { time: elapsed(startedAt) };
});

function eventName(value: string): string {
  const name = value.trim();
  if (name === '' || name.length > 100) throw new StepError('"event" must be an event name of 1 to 100 characters.');
  return name;
}

async function startWatch(ctx: RunContext, name: string): Promise<JSHandle<EventWatch>> {
  const previous = ctx.eventWatches.get(name);
  if (previous) void previous.dispose().catch(() => undefined);
  const watch = await ctx.page.mainFrame().evaluateHandle(pageWatchEvent, name);
  ctx.eventWatches.set(name, watch);
  return watch;
}

const watchEvent = step<EventArgs>(async (args, ctx) => {
  const startedAt = now();
  await startWatch(ctx, eventName(args.event));
  return { time: elapsed(startedAt) };
});

const waitForEvent = step<EventArgs>(async (args, ctx) => {
  const startedAt = now();
  const name = eventName(args.event);
  const timeoutMs = ctx.timeout(args.timeout);
  const watch = ctx.eventWatches.get(name) ?? (await startWatch(ctx, name));
  ctx.eventWatches.delete(name);
  try {
    await withTimeout(
      watch.evaluate(pageAwaitEvent),
      timeoutMs,
      `The "${name}" event did not fire within ${Math.round(timeoutMs)} ms.`,
    );
  } catch (error) {
    if (error instanceof StepError) throw error;
    ctx.throwIfCancelled();
    throw new StepError(`The page was replaced before the "${name}" event fired.`);
  } finally {
    void watch.dispose().catch(() => undefined);
  }
  return { time: elapsed(startedAt) };
});

const waitForNetworkIdle = step<{
  idleTime?: Optional<number>;
  concurrency?: Optional<number>;
  timeout?: Optional<number>;
}>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  const idleTime = args.idleTime ?? 500;
  const concurrency = args.concurrency ?? 0;
  if (idleTime < 0 || idleTime > timeoutMs) throw new StepError('"idleTime" must be between 0 and the timeout.');
  if (concurrency < 0) throw new StepError('"concurrency" cannot be negative.');
  try {
    await ctx.page.waitForNetworkIdle({ idleTime, concurrency, timeout: timeoutMs });
  } catch (error) {
    if (!isTimeout(error)) throw error;
    throw new StepError(`The network did not go quiet within ${Math.round(timeoutMs)} ms.`);
  }
  return { time: elapsed(startedAt) };
});

/** Waits for the first entry of the current page that `matches`, counting what the page did since the previous step began. */
async function firstEntry(
  ctx: RunContext,
  matches: (entry: NetworkEntry) => boolean,
  timeoutMs: number,
): Promise<NetworkEntry | null> {
  const page = ctx.page;
  const picked = await ctx.network.waitFor(
    (entries) => entries.filter((entry) => entry.page === page && matches(entry)).slice(0, 1),
    { afterSeq: ctx.lookbackSeq, timeoutMs, signal: ctx.signal },
  );
  return picked[0] ?? null;
}

const waitForRequest = step<WaitForRequestArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  const matches = compileFilter({ url: [args.url ?? null], method: [args.method ?? null], operator: args.operator });
  const entry = await firstEntry(ctx, (candidate) => matches(probeOfRequest(candidate.request)), timeoutMs);
  if (!entry) throw new StepError(`No matching request was seen within ${Math.round(timeoutMs)} ms.`);
  return { url: entry.request.url(), time: elapsed(startedAt) };
});

const waitForResponse = step<WaitForResponseArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(null);
  const matches = compileFilter({
    url: [args.url ?? null],
    status: [...(args.statuses ?? []), ...(args.codes ?? [])],
    operator: args.operator,
  });
  const entry = await firstEntry(
    ctx,
    (candidate) => candidate.response !== null && matches(probeOf(candidate)),
    timeoutMs,
  );
  if (!entry?.response) throw new StepError(`No matching response was seen within ${Math.round(timeoutMs)} ms.`);
  return { url: entry.response.url(), status: entry.response.status(), time: elapsed(startedAt) };
});

export const waitSteps: Record<string, StepResolver> = {
  waitForSelector,
  waitForTimeout,
  waitForFunction,
  watchEvent,
  waitForEvent,
  waitForNetworkIdle,
  waitForRequest,
  waitForResponse,
};
