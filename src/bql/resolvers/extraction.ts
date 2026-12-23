import type { JSHandle, Protocol } from 'puppeteer-core';
import TurndownService from 'turndown';
import { HttpError } from '../../errors.ts';
import { guardedFetch } from '../../net/guarded-fetch.ts';
import { StepError } from '../errors.ts';
import { MAX_ELEMENTS, MAX_MARKDOWN_HTML_CHARS, MAX_SCRIPT_BYTES } from '../limits.ts';
import type { RunContext } from '../runtime/context.ts';
import { pageDescribe, pageFindWithin, pageSerialize, type SerializeOptions } from '../runtime/page-functions.ts';
import { assertWithinLimit, findMatches, quote, requireElement, type MatchGroup } from '../runtime/selectors.ts';
import { elapsed, now, withTimeout } from '../runtime/timing.ts';
import { field, given, requestedFields, step, type FieldResolver, type Optional, type StepResolver } from './shared.ts';

interface CleanArgs {
  removeNonTextNodes?: Optional<boolean>;
  removeAttributes?: Optional<boolean>;
  removeRegex?: Optional<boolean>;
  selectors?: Optional<string[]>;
  attributes?: Optional<Array<string | null>>;
  mode?: Optional<string>;
  regexes?: Optional<string[]>;
}

interface RewriteArgs {
  baseURL: string;
  resources: Array<{ url: string; path: string }>;
}

interface ContentArgs {
  selector?: Optional<string>;
  timeout?: Optional<number>;
  visible?: Optional<boolean>;
  clean?: Optional<CleanArgs>;
  rewrite?: Optional<RewriteArgs>;
}

interface QueryArgs {
  selector: string;
  timeout?: Optional<number>;
  visible?: Optional<boolean>;
  wait?: Optional<boolean>;
}

interface EvaluateArgs {
  content?: Optional<string>;
  timeout?: Optional<number>;
  url?: Optional<string>;
}

/** Elements that hold no text a reader would see. */
const NON_TEXT_ELEMENTS = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'img',
  'picture',
  'video',
  'audio',
  'iframe',
  'object',
  'embed',
  'link',
  'meta',
  'source',
  'track',
];
/** Markup that would only add noise to a Markdown rendering. */
const MARKDOWN_NOISE = ['script', 'style', 'noscript', 'template', 'link', 'meta', 'iframe', 'svg', 'canvas'];
const MAX_CLEAN_ENTRIES = 200;

function serializeOptions(
  output: 'html' | 'text',
  clean: Optional<CleanArgs>,
  rewrite: Optional<RewriteArgs>,
): SerializeOptions {
  const options: SerializeOptions = {
    output,
    drop: [],
    dropComments: false,
    attributeMode: 'keep',
    attributes: [],
    regexes: [],
    rewrite: null,
    absoluteLinks: false,
    bodyOnly: false,
  };
  if (given(clean)) {
    options.drop.push(...(clean.selectors ?? []));
    if (clean.removeNonTextNodes === true) {
      options.drop.push(...NON_TEXT_ELEMENTS);
      options.dropComments = true;
    }
    const listed = (clean.attributes ?? []).filter(given);
    if (clean.removeAttributes !== false) {
      if (listed.length > 0) {
        options.attributeMode = clean.mode === 'DENY' ? 'deny' : 'allow';
        options.attributes = listed;
      } else if (clean.removeAttributes === true) {
        options.attributeMode = 'all';
      }
    }
    if (clean.removeRegex !== false) options.regexes = clean.regexes ?? [];
    if (options.drop.length > MAX_CLEAN_ENTRIES || listed.length > MAX_CLEAN_ENTRIES || options.regexes.length > 50) {
      throw new StepError('The clean argument lists too many selectors, attributes or patterns.');
    }
  }
  if (given(rewrite)) {
    if (!URL.canParse(rewrite.baseURL)) throw new StepError('"rewrite.baseURL" must be an absolute URL.');
    if (rewrite.resources.length > 5000) throw new StepError('"rewrite.resources" may list at most 5000 entries.');
    options.rewrite = { baseURL: rewrite.baseURL, resources: rewrite.resources };
  }
  return options;
}

/** Serializes the first match of `selector`, or the document when there is no selector. */
async function serialize(
  ctx: RunContext,
  args: ContentArgs,
  selector: Optional<string>,
  options: SerializeOptions,
): Promise<string> {
  if (!given(selector)) return ctx.page.mainFrame().evaluate(pageSerialize, null, options);
  const element = await requireElement(ctx, selector, {
    visible: args.visible === true,
    wait: true,
    timeoutMs: ctx.timeout(args.timeout),
  });
  return element.evaluate(pageSerialize, options);
}

const html = step<ContentArgs>(async (args, ctx) => {
  const startedAt = now();
  const markup = await serialize(ctx, args, args.selector, serializeOptions('html', args.clean, args.rewrite));
  return { html: markup, time: elapsed(startedAt) };
});

const text = step<ContentArgs>(async (args, ctx) => {
  const startedAt = now();
  const content = await serialize(ctx, args, args.selector ?? 'html', serializeOptions('text', args.clean, null));
  return { text: content, time: elapsed(startedAt) };
});

let turndown: TurndownService | null = null;

function toMarkdown(markup: string): string {
  turndown ??= new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  return turndown.turndown(markup).trim();
}

const markdown = step<ContentArgs>(async (args, ctx) => {
  const startedAt = now();
  const options: SerializeOptions = {
    ...serializeOptions('html', null, null),
    drop: MARKDOWN_NOISE,
    dropComments: true,
    absoluteLinks: true,
    bodyOnly: true,
  };
  const markup = await serialize(ctx, args, args.selector, options);
  // The conversion runs in this process, so its input is bounded.
  if (markup.length > MAX_MARKDOWN_HTML_CHARS) {
    throw new StepError(
      `The markup is ${markup.length} characters long; at most ${MAX_MARKDOWN_HTML_CHARS} can be converted. Use a selector to narrow it down.`,
    );
  }
  return { markdown: toMarkdown(markup), time: elapsed(startedAt) };
});

const title = step(async (_args, ctx) => ({ title: await ctx.page.title() }));

const url = step((_args, ctx) => ({ url: ctx.page.url() }));

async function describeAll(
  groups: readonly MatchGroup[],
  want: string[] | null,
  limit: number,
): Promise<Array<{ info: Record<string, unknown>; group: MatchGroup; index: number }>> {
  const described: Array<{ info: Record<string, unknown>; group: MatchGroup; index: number }> = [];
  for (const group of groups) {
    if (described.length >= limit) break;
    const infos = await group.list.evaluate(pageDescribe, want, limit - described.length);
    infos.forEach((info, index) => described.push({ info, group, index }));
  }
  return described;
}

function queryOptions(ctx: RunContext, args: QueryArgs): { visible: boolean; wait: boolean; timeoutMs: number } {
  return { visible: args.visible === true, wait: args.wait !== false, timeoutMs: ctx.timeout(args.timeout) };
}

const querySelector = step<QueryArgs>(async (args, ctx, info) => {
  const groups = await findMatches(ctx, args.selector, queryOptions(ctx, args));
  const [first] = await describeAll(groups, requestedFields(info), 1);
  return first ? first.info : null;
});

const querySelectorAll = step<QueryArgs>(async (args, ctx, info) => {
  const groups = await findMatches(ctx, args.selector, queryOptions(ctx, args));
  assertWithinLimit(groups, args.selector);
  return (await describeAll(groups, requestedFields(info), MAX_ELEMENTS)).map((entry) => entry.info);
});

/** Where a mapped element lives in the page, kept out of the way of ordinary property lookups. */
const ORIGIN = Symbol('origin');

interface MappedElement {
  attributes?: Record<string, string>;
  [ORIGIN]: { list: JSHandle<Element[]>; index: number };
}

function mapped(info: Record<string, unknown>, list: JSHandle<Element[]>, index: number): MappedElement {
  return { ...info, [ORIGIN]: { list, index } };
}

const mapSelector = step<QueryArgs>(async (args, ctx, info) => {
  const groups = await findMatches(ctx, args.selector, { ...queryOptions(ctx, args), visible: false });
  if (groups.length === 0) return null;
  assertWithinLimit(groups, args.selector);
  const described = await describeAll(groups, requestedFields(info), MAX_ELEMENTS);
  return described.map((entry) => mapped(entry.info, entry.group.list, entry.index));
});

const mapSelectorWithin = field<MappedElement, QueryArgs>(async (source, args, ctx, info) => {
  const selector = args.selector.trim();
  if (selector === '') throw new StepError('The selector is empty.');
  const origin = source[ORIGIN];
  let list: JSHandle<Element[]>;
  try {
    list = ctx.track(await origin.list.evaluateHandle(pageFindWithin, origin.index, selector));
  } catch (error) {
    ctx.throwIfCancelled();
    if (!(error instanceof Error) || !error.message.includes('not a valid selector')) throw error;
    throw new StepError(`Selector ${quote(selector)} is not valid CSS; a lookup inside an element accepts CSS only.`);
  }
  const infos = await list.evaluate(pageDescribe, requestedFields(info), MAX_ELEMENTS + 1);
  if (infos.length === 0) return null;
  if (infos.length > MAX_ELEMENTS) {
    throw new StepError(`Selector ${quote(selector)} matched more than ${MAX_ELEMENTS} elements inside one element.`);
  }
  return infos.map((entry, index) => mapped(entry, list, index));
});

const attribute = field<MappedElement, { name?: Optional<string> }>((source, args) => {
  if (!given(args.name)) return null;
  const value = source.attributes?.[args.name];
  return value === undefined ? null : { name: args.name, value };
});

function exceptionText(details: Protocol.Runtime.ExceptionDetails): string {
  const description = details.exception?.description ?? details.exception?.value;
  const text = typeof description === 'string' && description !== '' ? description : details.text;
  return (text.split('\n')[0] ?? text).slice(0, 500);
}

/** Renders a value the page returned as the text of the `value` field. */
function resultText(result: Protocol.Runtime.RemoteObject): string | null {
  if (result.unserializableValue !== undefined) return result.unserializableValue;
  const value: unknown = result.value;
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/** The source without the semicolons and blanks at its end, so it can be tried as one expression. */
function withoutTail(source: string): string {
  // A plain loop: a pattern anchored at the end would be quadratic on a long run of blanks.
  let end = source.length;
  while (end > 0) {
    const char = source.charAt(end - 1);
    if (char !== ';' && char.trim() !== '') break;
    end -= 1;
  }
  return source.slice(0, end);
}

interface ScriptRun {
  /** Set when the step gave up waiting; nothing further may be started in the page. */
  abandoned: boolean;
}

/**
 * Runs the caller's script in the page. The source is only ever handed to the browser as text. It
 * is tried as an expression first and as a function body second; the first evaluation does not
 * wait for the result, so a syntax error it reports means that nothing has run yet.
 */
async function runInPage(ctx: RunContext, source: string, run: ScriptRun): Promise<string | null> {
  const client = ctx.driver.client;
  const start = (expression: string): Promise<Protocol.Runtime.EvaluateResponse> =>
    client.send('Runtime.evaluate', { expression, awaitPromise: false, returnByValue: false, userGesture: true });
  const isSyntaxError = (details: Protocol.Runtime.ExceptionDetails): boolean =>
    details.exception?.className === 'SyntaxError';

  let started = await start(`(async () => (\n${withoutTail(source)}\n))()`);
  if (started.exceptionDetails && isSyntaxError(started.exceptionDetails) && !run.abandoned) {
    started = await start(`(async () => {\n${source}\n})()`);
    if (started.exceptionDetails && isSyntaxError(started.exceptionDetails)) {
      throw new StepError(`The script could not be compiled: ${exceptionText(started.exceptionDetails)}`);
    }
  }
  if (started.exceptionDetails) {
    throw new StepError(`The script was stopped: ${exceptionText(started.exceptionDetails)}`);
  }
  const promiseObjectId = started.result.objectId;
  if (promiseObjectId === undefined) throw new StepError('The script did not start.');
  try {
    const settled = await client.send('Runtime.awaitPromise', { promiseObjectId, returnByValue: true });
    if (settled.exceptionDetails) {
      throw new StepError(`The script threw: ${exceptionText(settled.exceptionDetails)}`);
    }
    return resultText(settled.result);
  } finally {
    void client.send('Runtime.releaseObject', { objectId: promiseObjectId }).catch(() => undefined);
  }
}

const UNBLOCK_PROBE_MS = 300;

/**
 * Frees a page whose script is spinning. A script that merely waits is left alone: stopping
 * "the current execution" when none is running would hit whatever the page runs next.
 */
async function unblock(ctx: RunContext): Promise<void> {
  const client = ctx.driver.client;
  const probe = client.send('Runtime.evaluate', { expression: '0' }).then(
    () => true,
    () => true,
  );
  const answered = await Promise.race([
    probe,
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), UNBLOCK_PROBE_MS).unref()),
  ]);
  if (answered) return;
  await client.send('Runtime.terminateExecution').catch(() => undefined);
  // The probe was queued behind the stuck script; once it answers, the page is usable again.
  await Promise.race([probe, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
}

async function fetchScript(ctx: RunContext, address: string, timeoutMs: number): Promise<string> {
  try {
    const response = await guardedFetch(ctx.services.urlGuard, address, {
      timeoutMs,
      maxBytes: MAX_SCRIPT_BYTES,
      signal: ctx.signal,
    });
    if (response.status < 200 || response.status > 299) {
      throw new StepError(`The script URL answered with status ${response.status}.`);
    }
    if (response.truncated) throw new StepError(`The script is larger than ${MAX_SCRIPT_BYTES} bytes.`);
    return response.body.toString('utf8');
  } catch (error) {
    if (error instanceof HttpError) throw new StepError(`The script could not be fetched: ${error.message}`);
    throw error;
  }
}

const evaluate = step<EvaluateArgs>(async (args, ctx) => {
  const startedAt = now();
  const timeoutMs = ctx.timeout(args.timeout);
  if (given(args.content) === given(args.url)) {
    throw new StepError('evaluate needs either "content" or "url".');
  }
  const source = given(args.content) ? args.content : await fetchScript(ctx, args.url ?? '', timeoutMs);
  const run: ScriptRun = { abandoned: false };
  try {
    const value = await withTimeout(
      runInPage(ctx, source, run),
      timeoutMs,
      `The script did not finish within ${Math.round(timeoutMs)} ms.`,
      () => {
        run.abandoned = true;
      },
    );
    return { value, time: elapsed(startedAt) };
  } catch (error) {
    // A script stuck in a loop would hold the page for every later step.
    if (run.abandoned) await unblock(ctx);
    throw error;
  }
});

export const extractionSteps: Record<string, StepResolver> = {
  html,
  text,
  markdown,
  title,
  url,
  querySelector,
  querySelectorAll,
  mapSelector,
  evaluate,
};

export const mapSelectorFields: Record<string, FieldResolver> = { attribute, mapSelector: mapSelectorWithin };
