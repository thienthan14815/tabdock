import type { ElementHandle, HTTPResponse } from 'puppeteer-core';
import { StepError } from '../errors.ts';
import { MAX_SCROLL_STEPS, MAX_TYPE_CHARS } from '../limits.ts';
import type { RunContext } from '../runtime/context.ts';
import { waitPlan } from '../runtime/lifecycle.ts';
import { pageElementState, pageScrollPosition, pageScrollThrough, pageScrollTo } from '../runtime/page-functions.ts';
import { quote, requireElement } from '../runtime/selectors.ts';
import { Deadline, elapsed, now, sleep } from '../runtime/timing.ts';
import {
  findOptions,
  given,
  httpResponse,
  step,
  type ElementArgs,
  type HttpResponseResult,
  type Optional,
  type StepResolver,
} from './shared.ts';

interface PointerArgs extends ElementArgs {
  x?: Optional<number>;
  y?: Optional<number>;
  scroll?: Optional<boolean>;
}

interface ClickArgs extends PointerArgs {
  waitUntil?: Optional<string>;
}

interface CheckboxArgs extends PointerArgs {
  selector: string;
  checked: boolean;
}

interface TypeArgs extends PointerArgs {
  selector: string;
  text: string;
  delay?: Optional<Array<number | null>>;
  interactable?: Optional<boolean>;
}

interface SelectArgs extends PointerArgs {
  selector: string;
  value: unknown;
}

interface ScrollArgs extends PointerArgs {
  throughPage?: Optional<boolean>;
}

interface Point {
  x: number;
  y: number;
}

const SCROLL_PAUSE_MS = 100;
const STATE_POLL_MS = 100;

/** Where to press on an element, in viewport coordinates, after bringing it into view if asked. */
async function pointOn(element: ElementHandle<Element>, selector: string, scroll: boolean): Promise<Point> {
  if (scroll) await element.scrollIntoView().catch(() => undefined);
  try {
    return await element.clickablePoint();
  } catch {
    throw new StepError(
      `The element matching ${quote(selector)} cannot be reached with the pointer: it is hidden, detached or has no size.`,
    );
  }
}

/** The point a pointer step targets: on the element when a selector is given, otherwise the raw coordinates. */
async function resolveTarget(
  ctx: RunContext,
  args: PointerArgs,
  name: string,
): Promise<{ point: Point; element: ElementHandle<Element> | null }> {
  if (given(args.selector)) {
    const element = await requireElement(ctx, args.selector, findOptions(ctx, args));
    return { point: await pointOn(element, args.selector, args.scroll !== false), element };
  }
  if (given(args.x) && given(args.y)) return { point: { x: args.x, y: args.y }, element: null };
  throw new StepError(`${name} needs a selector, or both x and y.`);
}

const click = step<ClickArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  const deadline = new Deadline(timeoutMs);
  const { point } = await resolveTarget(ctx, args, 'click');
  const page = ctx.page;

  let navigation: HttpResponseResult | null = null;
  if (given(args.waitUntil)) {
    const plan = waitPlan([args.waitUntil]);
    const driver = ctx.driver;
    const pending: Promise<HTTPResponse | null> = page.waitForNavigation({
      timeout: Math.max(1, deadline.remaining),
      waitUntil: plan.driver,
    });
    // Should the click itself fail, the abandoned wait must not surface as an unhandled rejection.
    pending.catch(() => undefined);
    await page.mouse.click(point.x, point.y);
    let response: HTTPResponse | null;
    try {
      response = await pending;
    } catch {
      ctx.throwIfCancelled();
      throw new StepError(`The click was made, but no navigation finished within ${Math.round(timeoutMs)} ms.`);
    }
    await driver.lifecycle.waitFor(plan.tracked, Math.max(1, deadline.remaining), ctx.signal);
    navigation = httpResponse(response, page, startedAt);
  } else {
    await page.mouse.click(point.x, point.y);
  }
  return { selector: args.selector ?? null, x: point.x, y: point.y, time: elapsed(startedAt), navigation };
});

const hover = step<PointerArgs>(async (args, ctx) => {
  const startedAt = now();
  const { point } = await resolveTarget(ctx, args, 'hover');
  await ctx.page.mouse.move(point.x, point.y);
  return { selector: args.selector ?? null, x: point.x, y: point.y, time: elapsed(startedAt) };
});

const checkbox = step<CheckboxArgs>(async (args, ctx) => {
  const startedAt = now();
  const element = await requireElement(ctx, args.selector, findOptions(ctx, args));
  const state = await element.evaluate(pageElementState);
  if (state.checked === null || (state.type !== 'checkbox' && state.type !== 'radio')) {
    throw new StepError(`The element matching ${quote(args.selector)} is not a checkbox or radio button.`);
  }
  const point = await pointOn(element, args.selector, args.scroll !== false);
  if (state.checked !== args.checked) {
    await ctx.page.mouse.click(point.x, point.y);
    const after = await element.evaluate(pageElementState);
    if (after.checked !== args.checked) {
      throw new StepError(
        `Clicking the element matching ${quote(args.selector)} did not leave it ${args.checked ? 'checked' : 'unchecked'}.`,
      );
    }
  }
  return { selector: args.selector, x: point.x, y: point.y, time: elapsed(startedAt), navigation: null };
});

function keyDelay(delay: Optional<Array<number | null>>): () => number {
  const values = (delay ?? []).filter(given);
  const low = Math.max(0, values[0] ?? 0);
  const high = Math.max(low, values[1] ?? low);
  if (high > 10_000) throw new StepError('"delay" values may be at most 10000 milliseconds.');
  return () => low + Math.random() * (high - low);
}

const type = step<TypeArgs>(async (args, ctx) => {
  const startedAt = now();
  if (args.text.length > MAX_TYPE_CHARS) {
    throw new StepError(`"text" may be at most ${MAX_TYPE_CHARS} characters long.`);
  }
  const nextDelay = keyDelay(args.delay);
  const options = findOptions(ctx, args);
  const deadline = new Deadline(options.timeoutMs);
  const element = await requireElement(ctx, args.selector, options);

  if (args.interactable !== false) {
    while ((await element.evaluate(pageElementState)).disabled) {
      if (deadline.expired) {
        throw new StepError(
          `The element matching ${quote(args.selector)} stayed disabled for ${Math.round(options.timeoutMs)} ms.`,
        );
      }
      await sleep(STATE_POLL_MS, ctx.signal);
    }
  }

  const point = await pointOn(element, args.selector, args.scroll !== false);
  const page = ctx.page;
  await page.mouse.click(point.x, point.y);
  let first = true;
  // Iterating the string yields whole characters, so one outside the basic plane is sent in one piece.
  for (const character of args.text) {
    if (!first) await sleep(nextDelay(), ctx.signal);
    first = false;
    await page.keyboard.type(character);
  }
  return { selector: args.selector, text: args.text, x: point.x, y: point.y, time: elapsed(startedAt) };
});

function optionValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) return value;
  throw new StepError('"value" must be a string or a list of strings.');
}

const select = step<SelectArgs>(async (args, ctx) => {
  const startedAt = now();
  const values = optionValues(args.value);
  const element = await requireElement(ctx, args.selector, findOptions(ctx, args));
  const state = await element.evaluate(pageElementState);
  if (state.tag !== 'select') {
    throw new StepError(`The element matching ${quote(args.selector)} is not a select element.`);
  }
  if (args.scroll !== false) await element.scrollIntoView().catch(() => undefined);
  const chosen = await element.select(...values);
  const missing = values.filter((value) => !chosen.includes(value));
  if (missing.length > 0) {
    throw new StepError(
      `The select matching ${quote(args.selector)} has no option with the value ${missing.map((value) => JSON.stringify(value)).join(', ')}.`,
    );
  }
  return {
    selector: args.selector,
    value: typeof args.value === 'string' ? (chosen[0] ?? null) : chosen,
    time: elapsed(startedAt),
  };
});

const scroll = step<ScrollArgs>(async (args, ctx) => {
  const startedAt = now();
  const options = findOptions(ctx, args);
  const frame = ctx.page.mainFrame();
  let position: Point;
  if (given(args.selector)) {
    const element = await requireElement(ctx, args.selector, options);
    await element.scrollIntoView();
    position = await frame.evaluate(pageScrollPosition);
  } else if (args.throughPage === true) {
    position = await frame.evaluate(pageScrollThrough, MAX_SCROLL_STEPS, SCROLL_PAUSE_MS, options.timeoutMs);
  } else if (given(args.x) || given(args.y)) {
    position = await frame.evaluate(pageScrollTo, args.x ?? null, args.y ?? null);
  } else {
    throw new StepError('scroll needs a selector, x or y, or throughPage: true.');
  }
  return { selector: args.selector ?? null, x: position.x, y: position.y, time: elapsed(startedAt) };
});

export const interactionSteps: Record<string, StepResolver> = { click, hover, checkbox, type, select, scroll };
