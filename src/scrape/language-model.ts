import type { AppServices } from '../core/services.ts';
import type { JsonSchema } from '../core/validate.ts';
import { BadRequest, HttpError } from '../errors.ts';
import { MAX_MODEL_INPUT_CHARS, type LanguageModel } from '../llm/index.ts';
import type { Logger } from '../logger.ts';
import { throwIfAborted } from './browser-slots.ts';
import { LIMITS } from './limits.ts';

/** Output formats that are produced by a language model rather than read from the page. */
export const LANGUAGE_MODEL_FORMATS = ['json', 'summary'] as const;
export type ModelFormat = (typeof LANGUAGE_MODEL_FORMATS)[number];

export const JSON_OPTIONS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  description: 'What the "json" format extracts: a schema, an instruction, or both. At least one is needed.',
  properties: {
    schema: {
      type: 'object',
      description: `JSON Schema of the data to extract, at most ${LIMITS.jsonSchemaMaxChars} characters as JSON text.`,
    },
    prompt: {
      type: 'string',
      maxLength: LIMITS.jsonPromptMaxChars,
      description: 'What to extract, in plain words. Must not be blank.',
    },
  },
};

/** For the notes of the routes that offer these formats. */
export const MODEL_FORMATS_NOTE =
  'json (with jsonOptions.schema, jsonOptions.prompt or both) and summary need a language model that the operator ' +
  'has configured; without one, a request for them is refused with 400. For these two formats the text of the ' +
  'page, as the markdown format returns it, and the address of the page are sent to that provider. When the model ' +
  'declines, fails or does not answer within the time limit of the page, or when the text is longer than ' +
  `${MAX_MODEL_INPUT_CHARS} characters, the page is still returned: the field is null and warning says why.`;

export interface JsonOptionsInput {
  schema?: Record<string, unknown>;
  prompt?: string;
}

/** What a request asks of the language model. Plain data, so a job can store it. */
export interface ModelPlan {
  /** Null when the "json" format was not asked for; otherwise at least one of the two is set. */
  json: { schema: Record<string, unknown> | null; prompt: string | null } | null;
  summary: boolean;
}

export interface ModelAnswers {
  /** The extracted data, an object or an array, or null. */
  json: unknown;
  summary: string | null;
  /** One sentence for every format that could not be produced. */
  warnings: string[];
}

function modelFormatsOf(formats: readonly string[]): ModelFormat[] {
  return LANGUAGE_MODEL_FORMATS.filter((format) => formats.includes(format));
}

function subject(formats: readonly ModelFormat[]): string {
  const names = formats.map((format) => `"${format}"`).join(' and ');
  return `The ${names} format${formats.length > 1 ? 's' : ''}`;
}

/**
 * The single gate for output formats that need a language model: a request that names one is
 * refused when the operator configured no provider.
 */
export function requireLanguageModel(services: Pick<AppServices, 'llm'>, formats: readonly string[]): void {
  const needed = modelFormatsOf(formats);
  if (needed.length === 0 || services.llm !== null) return;
  throw new BadRequest(
    `${subject(needed)} need${needed.length > 1 ? '' : 's'} a language model, and none is configured on this server. ` +
      'An operator turns one on by setting LLM_PROVIDER=anthropic and LLM_API_KEY. Until then, leave ' +
      `${needed.length > 1 ? 'these formats' : 'this format'} out of "formats" and process the page text yourself.`,
  );
}

/**
 * Checks the model-backed formats of a request and returns what to ask the model, or null when the
 * request asks nothing of it.
 */
export function modelPlan(
  services: Pick<AppServices, 'llm'>,
  formats: readonly string[],
  jsonOptions: JsonOptionsInput | undefined,
): ModelPlan | null {
  requireLanguageModel(services, formats);
  const wantsJson = formats.includes('json');
  if (jsonOptions !== undefined && !wantsJson) {
    throw new BadRequest('"jsonOptions" is only valid when "formats" contains "json".');
  }

  let json: ModelPlan['json'] = null;
  if (wantsJson) {
    // An empty schema describes nothing, so it counts as no schema at all.
    const schema = jsonOptions?.schema && Object.keys(jsonOptions.schema).length > 0 ? jsonOptions.schema : null;
    const prompt = jsonOptions?.prompt ?? null;
    if (prompt !== null && prompt.trim() === '') throw new BadRequest('"jsonOptions.prompt" must not be blank.');
    if (schema === null && prompt === null) {
      throw new BadRequest('The "json" format needs "jsonOptions" with a "schema", a "prompt", or both.');
    }
    if (schema !== null && JSON.stringify(schema).length > LIMITS.jsonSchemaMaxChars) {
      throw new BadRequest(
        `"jsonOptions.schema" is longer than ${LIMITS.jsonSchemaMaxChars} characters when written as JSON.`,
      );
    }
    json = { schema, prompt };
  }
  const summary = formats.includes('summary');
  return json === null && !summary ? null : { json, summary };
}

export interface ModelRun {
  signal: AbortSignal;
  /** The moment by which the model must have answered, as a timestamp. */
  deadline: number;
  /** Ask for both formats at the same time instead of one after the other. */
  together: boolean;
  logger: Logger;
}

type Attempt<T> = { value: T } | { warning: string };

/** Stops waiting as soon as the signal fires, even if the provider is slow to notice it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error);
    if (signal.aborted) {
      // The provider's own rejection is of no interest any more, and must not go unhandled.
      work.catch(() => undefined);
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function attempt<T>(
  format: ModelFormat,
  ask: (signal: AbortSignal) => Promise<T>,
  run: ModelRun,
): Promise<Attempt<T>> {
  throwIfAborted(run.signal);
  const remaining = run.deadline - Date.now();
  if (remaining < LIMITS.modelMinBudgetMs) {
    return {
      warning: `${subject([format])} was skipped because too little of the time limit was left to ask the language model.`,
    };
  }

  const controller = new AbortController();
  const onAbort = (): void => controller.abort(run.signal.reason);
  run.signal.addEventListener('abort', onAbort, { once: true });
  let outOfTime = false;
  const timer = setTimeout(() => {
    outOfTime = true;
    controller.abort(new DOMException('The time limit for the language model passed.', 'TimeoutError'));
  }, remaining);
  try {
    return { value: await untilAborted(ask(controller.signal), controller.signal) };
  } catch (error) {
    // The request or the job is gone: that is not a failed format, it ends the page.
    if (run.signal.aborted) throw run.signal.reason;
    if (outOfTime) {
      return {
        warning: `${subject([format])} could not be produced because the language model did not answer within the time limit.`,
      };
    }
    if (error instanceof HttpError) return { warning: `${subject([format])} could not be produced: ${error.message}` };
    run.logger.warn('A language-model format failed unexpectedly', { format, error });
    return { warning: `${subject([format])} could not be produced because of an internal error.` };
  } finally {
    clearTimeout(timer);
    run.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Produces the model-backed formats of one collected page. The model reads the page's text and its
 * address, nothing else. A format that cannot be produced comes back as null with a warning; only an
 * abort of `run.signal` makes this throw.
 */
export async function askLanguageModel(
  llm: LanguageModel | null,
  plan: ModelPlan,
  page: { text: string | null; sourceUrl: string },
  run: ModelRun,
): Promise<ModelAnswers> {
  const answers: ModelAnswers = { json: null, summary: null, warnings: [] };
  const wanted: ModelFormat[] = [
    ...(plan.json ? (['json'] as const) : []),
    ...(plan.summary ? (['summary'] as const) : []),
  ];
  const skip = (reason: string): ModelAnswers => {
    answers.warnings.push(`${subject(wanted)} ${wanted.length > 1 ? 'were' : 'was'} skipped because ${reason}.`);
    return answers;
  };
  if (wanted.length === 0) return answers;
  if (llm === null) return skip('this server has no language model configured');
  const content = page.text ?? '';
  if (content.trim() === '') return skip('the page has no text');
  if (content.length > MAX_MODEL_INPUT_CHARS) {
    // Cutting the text would make the model answer for a page it has only partly seen.
    return skip(
      `the page text is longer than ${MAX_MODEL_INPUT_CHARS} characters, the most that is given to a language model`,
    );
  }

  const input = { content, sourceUrl: page.sourceUrl };
  /** Each step fills its field and returns the warning for it, if any. */
  const steps: Array<() => Promise<string | null>> = [];
  const { json } = plan;
  if (json) {
    steps.push(async () => {
      const outcome = await attempt('json', (signal) => llm.extract({ ...input, ...json, signal }), run);
      if ('warning' in outcome) return outcome.warning;
      if (typeof outcome.value !== 'object' || outcome.value === null) {
        return 'The "json" format could not be produced because the language model did not answer with a JSON object or array.';
      }
      answers.json = outcome.value;
      return null;
    });
  }
  if (plan.summary) {
    steps.push(async () => {
      const outcome = await attempt('summary', (signal) => llm.summarize({ ...input, prompt: null, signal }), run);
      if ('warning' in outcome) return outcome.warning;
      if (typeof outcome.value !== 'string' || outcome.value.trim() === '') {
        return 'The "summary" format could not be produced because the language model returned no text.';
      }
      answers.summary = outcome.value;
      return null;
    });
  }

  const warnings: Array<string | null> = [];
  if (run.together) {
    // Both are awaited before an abort is passed on, so no call is left running behind the caller's back.
    const settled = await Promise.allSettled(steps.map((step) => step()));
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      warnings.push(result.value);
    }
  } else {
    for (const step of steps) warnings.push(await step());
  }
  answers.warnings.push(...warnings.filter((warning) => warning !== null));
  return answers;
}
