import { captureSteps } from './capture.ts';
import { extractionSteps, mapSelectorFields } from './extraction.ts';
import { interactionSteps } from './interaction.ts';
import { navigationSteps } from './navigation.ts';
import { networkSteps } from './network.ts';
import { sessionSteps } from './session.ts';
import { settingSteps } from './settings.ts';
import { step, type FieldResolver, type StepResolver } from './shared.ts';
import { unsupportedSteps } from './unsupported.ts';
import { waitSteps } from './waits.ts';

/** Steps this server carries out itself. `if` and `ifnot` belong to the engine and are not listed. */
const implementedSteps: Record<string, StepResolver> = {
  ...navigationSteps,
  ...interactionSteps,
  ...extractionSteps,
  ...waitSteps,
  ...networkSteps,
  ...settingSteps,
  ...captureSteps,
  ...sessionSteps,
};

/** Fields of `Mutation` that the engine runs as nested documents instead of calling a resolver. */
export const CONDITION_STEPS: readonly string[] = ['if', 'ifnot'];

export const IMPLEMENTED_STEPS: readonly string[] = [...Object.keys(implementedSteps), ...CONDITION_STEPS].sort();

export const mutationSteps: Readonly<Record<string, StepResolver>> = { ...implementedSteps, ...unsupportedSteps };

export const querySteps: Readonly<Record<string, StepResolver>> = {
  browser: step((_args, ctx) => ctx.browser.version()),
  version: step((_args, ctx) => ctx.services.version),
  capabilities: step(() => IMPLEMENTED_STEPS),
};

/** Resolvers for fields of result types, by type name. Every other field reads a property. */
export const typeFields: Readonly<Record<string, Readonly<Record<string, FieldResolver>>>> = {
  MapSelectorResponse: mapSelectorFields,
};
