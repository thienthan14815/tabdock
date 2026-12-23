import {
  getOperationAST,
  getVariableValues,
  GraphQLError,
  Kind,
  OperationTypeNode,
  parse,
  specifiedRules,
  validate,
  type DocumentNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type VariableValues,
} from 'graphql';
import type { BqlRequest } from '../../core/services.ts';
import { requestError, type ResultError } from '../errors.ts';
import { MAX_DOCUMENT_CHARS, MAX_DOCUMENT_TOKENS, MAX_SELECTION_DEPTH, MAX_STEPS } from '../limits.ts';
import { schema } from '../schema/index.ts';
import { collectSteps, type StepField } from './collect.ts';

/** A request that passed every check that needs no browser, ready to run. */
export interface PreparedDocument {
  operation: OperationDefinitionNode;
  rootTypeName: 'Mutation' | 'Query';
  fragments: ReadonlyMap<string, FragmentDefinitionNode>;
  /** Variables as the caller sent them; each step coerces them again against the schema. */
  rawVariables: Record<string, unknown>;
  variableValues: VariableValues;
  steps: StepField[];
  needsBrowser: boolean;
}

export type PrepareOutcome = { ok: true; prepared: PreparedDocument } | { ok: false; errors: ResultError[] };

const MAX_REPORTED_ERRORS = 20;
/** Query fields that are answered without a browser. Anything else on `Query` needs one. */
const NO_BROWSER_QUERY_FIELDS = new Set(['version', 'capabilities', '__typename', '__schema', '__type']);

function refuse(...errors: ResultError[]): PrepareOutcome {
  return { ok: false, errors };
}

function selectionDepth(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  active: Set<string>,
): number {
  let deepest = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.selectionSet) {
        deepest = Math.max(deepest, 1 + selectionDepth(selection.selectionSet, fragments, active));
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      deepest = Math.max(deepest, selectionDepth(selection.selectionSet, fragments, active));
    } else {
      const name = selection.name.value;
      const fragment = fragments.get(name);
      if (!fragment || active.has(name)) continue;
      active.add(name);
      deepest = Math.max(deepest, selectionDepth(fragment.selectionSet, fragments, active));
      active.delete(name);
    }
  }
  return deepest;
}

/**
 * Parses and checks a request without touching a browser, so a malformed document costs nothing.
 * Every refusal carries an `extensions.code`.
 */
export function prepare(request: BqlRequest): PrepareOutcome {
  const { query } = request;
  if (typeof query !== 'string' || query.trim() === '') {
    return refuse(requestError('BAD_REQUEST', '"query" must be a non-empty string holding a GraphQL document.'));
  }
  if (query.length > MAX_DOCUMENT_CHARS) {
    return refuse(
      requestError(
        'DOCUMENT_TOO_LARGE',
        `The document is ${query.length} characters long; the limit is ${MAX_DOCUMENT_CHARS}.`,
      ),
    );
  }

  let document: DocumentNode;
  try {
    document = parse(query, { maxTokens: MAX_DOCUMENT_TOKENS });
  } catch (error) {
    if (error instanceof GraphQLError) return refuse(requestError('GRAPHQL_PARSE_FAILED', error.message, error));
    throw error;
  }

  const problems = validate(schema, document, specifiedRules, { maxErrors: MAX_REPORTED_ERRORS });
  if (problems.length > 0) {
    return refuse(...problems.map((problem) => requestError('GRAPHQL_VALIDATION_FAILED', problem.message, problem)));
  }

  const operationName = request.operationName ?? null;
  const operation = getOperationAST(document, operationName);
  if (!operation) {
    return refuse(
      requestError(
        'OPERATION_NOT_FOUND',
        operationName === null
          ? 'The document holds several operations; name the one to run with "operationName".'
          : `The document has no operation named "${operationName.slice(0, 200)}".`,
      ),
    );
  }
  if (operation.operation === OperationTypeNode.SUBSCRIPTION) {
    return refuse(
      requestError(
        'SUBSCRIPTIONS_UNSUPPORTED',
        'Subscriptions need a streaming transport, which this server does not offer. Send a mutation or a query.',
      ),
    );
  }

  const rawVariables = request.variables ?? {};
  const coerced = getVariableValues(schema, operation.variableDefinitions ?? [], rawVariables, {
    maxErrors: MAX_REPORTED_ERRORS,
  });
  if (coerced.errors) {
    return refuse(...coerced.errors.map((problem) => requestError('BAD_VARIABLES', problem.message, problem)));
  }

  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition);
  }

  const isMutation = operation.operation === OperationTypeNode.MUTATION;
  if (isMutation && selectionDepth(operation.selectionSet, fragments, new Set()) > MAX_SELECTION_DEPTH) {
    return refuse(
      requestError('DOCUMENT_TOO_LARGE', `Selections may nest at most ${MAX_SELECTION_DEPTH} levels deep.`),
    );
  }

  const rootTypeName = isMutation ? 'Mutation' : 'Query';
  const steps = collectSteps([operation.selectionSet], {
    typeName: rootTypeName,
    fragments,
    variableValues: coerced.variableValues,
  });
  if (steps.length > MAX_STEPS) {
    return refuse(
      requestError('DOCUMENT_TOO_LARGE', `The operation has ${steps.length} steps; the limit is ${MAX_STEPS}.`),
    );
  }

  return {
    ok: true,
    prepared: {
      operation,
      rootTypeName,
      fragments,
      rawVariables,
      variableValues: coerced.variableValues,
      steps,
      needsBrowser: isMutation || steps.some((step) => !NO_BROWSER_QUERY_FIELDS.has(step.name)),
    },
  };
}
