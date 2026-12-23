import {
  defaultFieldResolver,
  execute,
  getArgumentValues,
  getDirectiveValues,
  GraphQLError,
  Kind,
  OperationTypeNode,
  type DocumentNode,
  type ExecutionResult,
  type GraphQLFieldResolver,
  type GraphQLResolveInfo,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';
import type { BqlResult } from '../../core/services.ts';
import { describeFailure, formatError, StepError, stepError, type ResultError } from '../errors.ts';
import { MAX_CONDITION_DEPTH, MAX_STEPS, MAX_TIMEOUT_MS, STEP_GRACE_MS } from '../limits.ts';
import { conditionHolds, type ConditionArgs } from '../resolvers/conditions.ts';
import { CONDITION_STEPS, mutationSteps, querySteps, typeFields } from '../resolvers/index.ts';
import type { RunContext } from '../runtime/context.ts';
import { abortReason, withTimeout } from '../runtime/timing.ts';
import { mutationType, schema } from '../schema/index.ts';
import { collectSteps, type StepField } from './collect.ts';
import type { PreparedDocument } from './prepare.ts';

type Path = ReadonlyArray<string | number>;

const exportDirective = schema.getDirective('export');

/** The names a field is exported under. A field can only carry the directive once per node. */
function exportNames(info: Pick<GraphQLResolveInfo, 'fieldNodes' | 'variableValues'>): string[] {
  if (!exportDirective) return [];
  const names: string[] = [];
  for (const node of info.fieldNodes) {
    if (!node.directives || node.directives.length === 0) continue;
    const values = getDirectiveValues(exportDirective, node, info.variableValues);
    if (typeof values?.as === 'string' && values.as !== '') names.push(values.as);
  }
  return names;
}

function remember(ctx: RunContext, names: readonly string[], value: unknown): void {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    throw new StepError('@export can only remember a string, a number or a boolean; put it on a field that holds one.');
  }
  for (const name of names) ctx.exports.set(name, value);
}

/**
 * The longest a step may take whatever it is doing. A step with a time limit of its own may use all
 * of it; the others only make short calls to the browser, and one that hangs would hold the run.
 */
function stepLimit(ctx: RunContext, info: GraphQLResolveInfo): number {
  const definition = info.parentType.getFields()[info.fieldName];
  const timesItself =
    info.fieldName === 'waitForTimeout' || definition?.args.some((argument) => argument.name === 'timeout') === true;
  return (timesItself ? MAX_TIMEOUT_MS : ctx.defaultTimeoutMs) + STEP_GRACE_MS;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * The one resolver of the schema. Steps are looked up by name; fields of result types read a
 * property unless the type has a resolver of its own. Whatever fails is reported in words that are
 * safe to send to a caller.
 */
const resolveField: GraphQLFieldResolver<unknown, RunContext> = (source, args, ctx, info) => {
  const fail = (error: unknown): never => {
    if (ctx.signal.aborted) throw abortReason(ctx.signal);
    throw new StepError(describeFailure(error, ctx.redactions));
  };
  const names = exportNames(info);
  const finish = (value: unknown): unknown => {
    if (names.length > 0) remember(ctx, names, value);
    return value;
  };

  try {
    const parent = info.parentType.name;
    let value: unknown;
    if (parent === 'Mutation' || parent === 'Query') {
      const resolver = (parent === 'Mutation' ? mutationSteps : querySteps)[info.fieldName];
      if (!resolver) throw new StepError(`${info.fieldName} is not available on this server.`);
      ctx.throwIfCancelled();
      value = resolver(ctx.exports.substitute(args), ctx, info);
      if (isThenable(value)) {
        const limit = stepLimit(ctx, info);
        value = withTimeout(
          Promise.resolve(value),
          limit,
          `${info.fieldName} did not finish within ${limit} ms and was abandoned.`,
        );
      }
    } else {
      const resolver = typeFields[parent]?.[info.fieldName];
      value = resolver
        ? resolver(source, ctx.exports.substitute(args), ctx, info)
        : defaultFieldResolver(source, args, ctx, info);
    }
    if (isThenable(value)) return ctx.guard(Promise.resolve(value)).then(finish, fail);
    return finish(value);
  } catch (error) {
    return fail(error);
  }
};

/** Runs a prepared document step by step and gathers what each step returned or why it failed. */
class DocumentRun {
  readonly #prepared: PreparedDocument;
  readonly #ctx: RunContext;
  readonly #errors: ResultError[] = [];
  #stepsRun = 0;

  constructor(prepared: PreparedDocument, ctx: RunContext) {
    this.#prepared = prepared;
    this.#ctx = ctx;
  }

  async run(): Promise<BqlResult> {
    const { steps, rootTypeName } = this.#prepared;
    const data = await this.#runSteps(steps, rootTypeName, [], 0);
    return this.#errors.length > 0 ? { data, errors: this.#errors } : { data };
  }

  async #runSteps(
    steps: readonly StepField[],
    typeName: 'Mutation' | 'Query',
    path: Path,
    depth: number,
  ): Promise<Record<string, unknown>> {
    const ctx = this.#ctx;
    // A null prototype keeps a step aliased `__proto__` an ordinary key of the result.
    const data: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const step of steps) {
      // Once the run is cancelled nothing further may touch the browser.
      ctx.throwIfCancelled();
      this.#stepsRun += 1;
      if (this.#stepsRun > MAX_STEPS) {
        this.#fail(`The request ran more than ${MAX_STEPS} steps; this one was skipped.`, path, step);
        data[step.key] = null;
        continue;
      }
      ctx.beginStep();
      try {
        this.#declareExports(
          step.nodes.map((node) => node.selectionSet),
          new Set(),
        );
        data[step.key] =
          typeName === 'Mutation' && CONDITION_STEPS.includes(step.name)
            ? await this.#runCondition(step, path, depth)
            : await this.#runField(step, typeName, path);
      } finally {
        await ctx.releaseHandles();
      }
    }
    ctx.throwIfCancelled();
    return data;
  }

  /** Lets the GraphQL executor resolve one step, selection and all, as a document of its own. */
  async #runField(step: StepField, typeName: 'Mutation' | 'Query', path: Path): Promise<unknown> {
    const ctx = this.#ctx;
    const { operation, fragments, rawVariables } = this.#prepared;
    const single: OperationDefinitionNode = {
      kind: Kind.OPERATION_DEFINITION,
      // Steps nested in a condition belong to the mutation type whatever the operation says.
      operation: typeName === 'Mutation' ? OperationTypeNode.MUTATION : operation.operation,
      variableDefinitions: operation.variableDefinitions,
      selectionSet: { kind: Kind.SELECTION_SET, selections: step.nodes },
    };
    const document: DocumentNode = { kind: Kind.DOCUMENT, definitions: [single, ...fragments.values()] };

    let result: ExecutionResult;
    try {
      result = await execute({
        schema,
        document,
        contextValue: ctx,
        variableValues: rawVariables,
        fieldResolver: resolveField,
        abortSignal: ctx.signal,
      });
    } catch (error) {
      ctx.throwIfCancelled();
      this.#fail(describeFailure(error, ctx.redactions), path, step);
      return null;
    }
    ctx.throwIfCancelled();
    for (const error of result.errors ?? []) this.#errors.push(formatError(error, path));
    return result.data?.[step.key] ?? null;
  }

  async #runCondition(step: StepField, path: Path, depth: number): Promise<unknown> {
    const ctx = this.#ctx;
    const { fragments, variableValues } = this.#prepared;
    const definition = mutationType.getFields()[step.name];
    const node = step.nodes[0];
    if (!definition || !node) return null;
    if (depth >= MAX_CONDITION_DEPTH) {
      this.#fail(`Conditions may nest at most ${MAX_CONDITION_DEPTH} levels deep.`, path, step);
      return null;
    }

    let holds: boolean;
    try {
      const args = ctx.exports.substitute(getArgumentValues(definition, node, variableValues)) as ConditionArgs;
      const limit = ctx.defaultTimeoutMs + STEP_GRACE_MS;
      holds = await ctx.guard(
        withTimeout(conditionHolds(ctx, args), limit, `The condition could not be decided within ${limit} ms.`),
      );
    } catch (error) {
      ctx.throwIfCancelled();
      this.#fail(describeFailure(error, ctx.redactions), path, step);
      return null;
    }
    if (holds !== (step.name === 'if')) return null;

    const selectionSets = step.nodes.flatMap((field) => (field.selectionSet ? [field.selectionSet] : []));
    const nested = collectSteps(selectionSets, { typeName: 'Mutation', fragments, variableValues });
    return this.#runSteps(nested, 'Mutation', [...path, step.key], depth + 1);
  }

  /**
   * Announces the names a step is about to export, so that a reference to one reads "undefined"
   * when the step fails instead of being sent on as literal text.
   */
  #declareExports(selectionSets: ReadonlyArray<SelectionSetNode | undefined>, seen: Set<string>): void {
    const { fragments, variableValues } = this.#prepared;
    for (const selectionSet of selectionSets) {
      for (const selection of selectionSet?.selections ?? []) {
        if (selection.kind === Kind.FIELD) {
          if (selection.directives && selection.directives.length > 0) {
            try {
              for (const name of exportNames({ fieldNodes: [selection], variableValues })) {
                this.#ctx.exports.declare(name);
              }
            } catch (error) {
              // The step itself reports a bad directive or a full store; announcing is best effort.
              if (!(error instanceof GraphQLError) && !(error instanceof StepError)) throw error;
            }
          }
          this.#declareExports([selection.selectionSet], seen);
        } else if (selection.kind === Kind.INLINE_FRAGMENT) {
          this.#declareExports([selection.selectionSet], seen);
        } else if (!seen.has(selection.name.value)) {
          seen.add(selection.name.value);
          this.#declareExports([fragments.get(selection.name.value)?.selectionSet], seen);
        }
      }
    }
  }

  #fail(message: string, path: Path, step: StepField): void {
    this.#errors.push(stepError(message, [...path, step.key], step.nodes));
  }
}

/**
 * Runs a prepared document. Rejects with the reason of `ctx.signal` when the run is cancelled; any
 * other failure is part of the result.
 */
export function runDocument(prepared: PreparedDocument, ctx: RunContext): Promise<BqlResult> {
  return new DocumentRun(prepared, ctx).run();
}
