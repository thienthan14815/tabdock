import { Kind, type GraphQLResolveInfo } from 'graphql';
import type { HTTPResponse, Page } from 'puppeteer-core';
import type { RunContext } from '../runtime/context.ts';
import type { FindOptions } from '../runtime/selectors.ts';
import { elapsed } from '../runtime/timing.ts';

/**
 * A step of the `Mutation` or `Query` type. `args` has already been checked against the schema by
 * the GraphQL layer, which is why resolvers describe it with a plain interface instead of
 * validating it again.
 */
export type StepResolver<Args = Record<string, unknown>> = (
  args: Args,
  ctx: RunContext,
  info: GraphQLResolveInfo,
) => unknown;

/** A field of a result type that needs more than reading a property. */
export type FieldResolver<Source = unknown, Args = Record<string, unknown>> = (
  source: Source,
  args: Args,
  ctx: RunContext,
  info: GraphQLResolveInfo,
) => unknown;

export function step<Args>(resolver: StepResolver<Args>): StepResolver {
  return resolver as unknown as StepResolver;
}

export function field<Source, Args>(resolver: FieldResolver<Source, Args>): FieldResolver {
  return resolver as unknown as FieldResolver;
}

/** GraphQL passes an omitted argument as `undefined` and an explicit null as `null`; both mean "not given". */
export type Optional<T> = T | null | undefined;

export function given<T>(value: Optional<T>): value is T {
  return value !== null && value !== undefined;
}

/** Arguments shared by the steps that act on an element. */
export interface ElementArgs {
  selector?: Optional<string>;
  timeout?: Optional<number>;
  visible?: Optional<boolean>;
  wait?: Optional<boolean>;
}

export function findOptions(ctx: RunContext, args: ElementArgs): FindOptions {
  return { visible: args.visible === true, wait: args.wait !== false, timeoutMs: ctx.timeout(args.timeout) };
}

export interface HttpResponseResult {
  ip: string | null;
  port: number | null;
  status: number | null;
  text: string | null;
  url: string;
  time: number;
}

/** Describes what a navigation ended with. Without a response only the URL and the time are known. */
export function httpResponse(response: HTTPResponse | null, page: Page, startedAt: number): HttpResponseResult {
  if (!response) return { ip: null, port: null, status: null, text: null, url: page.url(), time: elapsed(startedAt) };
  const address = response.remoteAddress();
  return {
    ip: address.ip ?? null,
    port: address.port ?? null,
    status: response.status(),
    text: response.statusText(),
    url: response.url(),
    time: elapsed(startedAt),
  };
}

/**
 * The fields a caller selected under the current one, so costly properties are only read when
 * asked for. Null means "everything", which is what a selection through fragments gets.
 */
export function requestedFields(info: GraphQLResolveInfo): string[] | null {
  const names = new Set<string>();
  for (const node of info.fieldNodes) {
    for (const selection of node.selectionSet?.selections ?? []) {
      if (selection.kind !== Kind.FIELD) return null;
      names.add(selection.name.value);
    }
  }
  return [...names];
}

/** True when the caller wrote the argument in the document, as opposed to it taking its default. */
export function wasGiven(info: GraphQLResolveInfo, name: string): boolean {
  return info.fieldNodes.some((node) => (node.arguments ?? []).some((argument) => argument.name.value === name));
}
