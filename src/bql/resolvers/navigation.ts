import type { HTTPResponse } from 'puppeteer-core';
import { HttpError } from '../../errors.ts';
import { describeFailure, StepError } from '../errors.ts';
import type { RunContext } from '../runtime/context.ts';
import { waitPlan, type WaitPlan } from '../runtime/lifecycle.ts';
import { Deadline, now } from '../runtime/timing.ts';
import { httpResponse, step, type Optional, type StepResolver } from './shared.ts';

interface GotoArgs {
  url: string;
  timeout?: Optional<number>;
  waitUntil?: Optional<string>;
  waitUntilAll?: Optional<string[]>;
  referer?: Optional<string>;
  referrerPolicy?: Optional<string>;
}

interface HistoryArgs {
  timeout?: Optional<number>;
  waitUntil?: Optional<string>;
}

interface ContentArgs extends HistoryArgs {
  html: string;
  waitUntilAll?: Optional<string[]>;
}

/** How long the network has to stay silent to count as quiet, the same span the browser itself uses. */
const QUIET_NETWORK_MS = 500;

function shorten(url: string): string {
  return url.length > 200 ? `${url.slice(0, 200)}…` : url;
}

/**
 * Runs a navigation and then waits for the lifecycle points the driver does not know about. Both
 * share one time limit.
 */
export async function navigate(
  ctx: RunContext,
  plan: WaitPlan,
  timeoutMs: number,
  start: (timeout: number) => Promise<HTTPResponse | null>,
): Promise<HTTPResponse | null> {
  const deadline = new Deadline(timeoutMs);
  const driver = ctx.driver;
  const response = await start(timeoutMs);
  await driver.lifecycle.waitFor(plan.tracked, Math.max(1, deadline.remaining), ctx.signal);
  return response;
}

const goto = step<GotoArgs>(async (args, ctx) => {
  const startedAt = now();
  let target: URL;
  try {
    target = await ctx.services.urlGuard.assertNavigable(args.url);
  } catch (error) {
    if (error instanceof HttpError) throw new StepError(`Cannot open ${shorten(args.url)}: ${error.message}`);
    throw error;
  }
  const plan = waitPlan(args.waitUntilAll ?? [args.waitUntil ?? 'load']);
  const page = ctx.page;
  try {
    const response = await navigate(ctx, plan, ctx.timeout(args.timeout), (timeout) =>
      page.goto(target.href, {
        timeout,
        waitUntil: plan.driver,
        ...(args.referer ? { referer: args.referer } : {}),
        ...(args.referrerPolicy ? { referrerPolicy: args.referrerPolicy } : {}),
      }),
    );
    return httpResponse(response, page, startedAt);
  } catch (error) {
    if (error instanceof StepError) throw error;
    ctx.throwIfCancelled();
    const reason = describeFailure(error, ctx.redactions);
    // The request policy aborts requests to refused destinations, which the browser reports this way.
    if (reason.includes('ERR_BLOCKED_BY_CLIENT')) {
      throw new StepError(
        `Cannot open ${shorten(args.url)}: the request was blocked, either by this server's destination rules or by a reject step.`,
      );
    }
    throw new StepError(`Cannot open ${shorten(args.url)}: ${reason}`);
  }
});

function history(move: 'goBack' | 'goForward' | 'reload'): StepResolver {
  return step<HistoryArgs>(async (args, ctx) => {
    const startedAt = now();
    const plan = waitPlan([args.waitUntil ?? 'load']);
    const page = ctx.page;
    const response = await navigate(ctx, plan, ctx.timeout(args.timeout), (timeout) =>
      page[move]({ timeout, waitUntil: plan.driver }),
    );
    return httpResponse(response, page, startedAt);
  });
}

const content = step<ContentArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  const deadline = new Deadline(timeoutMs);
  const values = args.waitUntilAll ?? [args.waitUntil ?? 'load'];
  // Replacing the markup is not a navigation, so the driver only knows the two document events here.
  const events: Array<'load' | 'domcontentloaded'> = values.includes('load') ? ['load'] : ['domcontentloaded'];
  const quietAt = values.includes('networkIdle') ? 0 : values.includes('networkAlmostIdle') ? 2 : null;
  const page = ctx.page;
  await page.setContent(args.html, { timeout: timeoutMs, waitUntil: events });
  if (quietAt !== null) {
    const quiet = await ctx.network.waitForQuiet(page, {
      idleMs: QUIET_NETWORK_MS,
      concurrency: quietAt,
      timeoutMs: Math.max(1, deadline.remaining),
      signal: ctx.signal,
    });
    if (!quiet) {
      throw new StepError(`The network did not go quiet within ${Math.round(timeoutMs)} ms of setting the content.`);
    }
  }
  return httpResponse(null, page, startedAt);
});

const waitForNavigation = step<HistoryArgs>(async (args, ctx) => {
  const startedAt = now();
  const plan = waitPlan([args.waitUntil ?? 'load']);
  const page = ctx.page;
  const response = await navigate(ctx, plan, ctx.timeout(args.timeout), (timeout) =>
    page.waitForNavigation({ timeout, waitUntil: plan.driver }),
  );
  return httpResponse(response, page, startedAt);
});

export const navigationSteps: Record<string, StepResolver> = {
  goto,
  back: history('goBack'),
  forward: history('goForward'),
  reload: history('reload'),
  content,
  waitForNavigation,
};
