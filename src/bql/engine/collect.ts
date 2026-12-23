import {
  getDirectiveValues,
  GraphQLIncludeDirective,
  GraphQLSkipDirective,
  Kind,
  type FieldNode,
  type FragmentDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
  type VariableValues,
} from 'graphql';

/** One step of a document: every field node that shares a response key, in document order. */
export interface StepField {
  /** The alias, or the field name when there is none. */
  key: string;
  name: string;
  nodes: FieldNode[];
}

export interface CollectScope {
  /** Name of the type the selection is on: `Mutation` or `Query`. */
  typeName: string;
  fragments: ReadonlyMap<string, FragmentDefinitionNode>;
  variableValues: VariableValues;
}

function isIncluded(node: SelectionNode, variableValues: VariableValues): boolean {
  const skip = getDirectiveValues(GraphQLSkipDirective, node, variableValues);
  if (skip?.if === true) return false;
  const include = getDirectiveValues(GraphQLIncludeDirective, node, variableValues);
  return include?.if !== false;
}

/**
 * Flattens the selections of an operation, or of an `if` / `ifnot` field, into the steps to run.
 * Fragments are expanded in place and `@skip` / `@include` are applied, so the order of the result
 * is the order a reader sees in the document.
 */
export function collectSteps(selectionSets: readonly SelectionSetNode[], scope: CollectScope): StepField[] {
  const steps = new Map<string, StepField>();
  const visited = new Set<string>();

  const visit = (selectionSet: SelectionSetNode): void => {
    for (const selection of selectionSet.selections) {
      if (!isIncluded(selection, scope.variableValues)) continue;
      if (selection.kind === Kind.FIELD) {
        const key = selection.alias?.value ?? selection.name.value;
        const existing = steps.get(key);
        if (existing) existing.nodes.push(selection);
        else steps.set(key, { key, name: selection.name.value, nodes: [selection] });
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        const condition = selection.typeCondition?.name.value;
        if (condition === undefined || condition === scope.typeName) visit(selection.selectionSet);
      } else {
        const name = selection.name.value;
        const fragment = scope.fragments.get(name);
        if (!fragment || visited.has(name) || fragment.typeCondition.name.value !== scope.typeName) continue;
        visited.add(name);
        visit(fragment.selectionSet);
      }
    }
  };

  for (const selectionSet of selectionSets) visit(selectionSet);
  return [...steps.values()];
}
