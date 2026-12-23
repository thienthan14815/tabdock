import type { OptionalProviders } from '../config.ts';
import { AnthropicLanguageModel } from './anthropic.ts';
import type { LanguageModel } from './types.ts';

export type { ExtractRequest, LanguageModel, SummaryRequest } from './types.ts';
export { MAX_MODEL_INPUT_CHARS } from './types.ts';

/**
 * Builds the language-model provider the operator configured, or null when there is none.
 * Nothing is contacted here; the first request that needs a model does that.
 */
export function createLanguageModel(providers: OptionalProviders): LanguageModel | null {
  if (providers.llmProvider === null) return null;
  return new AnthropicLanguageModel({
    apiKey: providers.llmApiKey,
    model: providers.llmModel,
    baseUrl: providers.llmBaseUrl,
    refusalFallback: providers.llmRefusalFallback,
  });
}
