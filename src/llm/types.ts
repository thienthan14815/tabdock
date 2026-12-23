/** Text of one page, handed to a language model. The text is untrusted: it came from the web. */
export interface PageInput {
  content: string;
  /** Where the text came from; shown to the model as context only. */
  sourceUrl?: string;
  signal?: AbortSignal;
}

export interface ExtractRequest extends PageInput {
  /** JSON Schema the answer must match, or null to let the instruction alone describe the shape. */
  schema: Record<string, unknown> | null;
  /** What to extract, in the caller's words. */
  prompt: string | null;
}

export interface SummaryRequest extends PageInput {
  /** Optional steer for the summary (length, audience, focus). */
  prompt: string | null;
}

/**
 * The optional language-model provider. `AppServices.llm` is null when the operator configured
 * none; features that need one must then refuse the request instead of guessing.
 */
export interface LanguageModel {
  readonly provider: string;
  readonly model: string;
  /** Structured data taken from the page. Validated against `schema` when one is given. */
  extract(request: ExtractRequest): Promise<unknown>;
  /** A short plain-text summary of the page. */
  summarize(request: SummaryRequest): Promise<string>;
}

/** Largest page text accepted, in characters. Longer input is refused, never cut silently. */
export const MAX_MODEL_INPUT_CHARS = 1_000_000;
