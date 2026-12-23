import { GraphQLError, type ASTNode } from 'graphql';
import { HttpError } from '../errors.ts';

/** A step failed for a reason the caller should read. The message is sent as written. */
export class StepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepError';
  }
}

/**
 * Why a request was refused before any step ran. Carried in `extensions.code` so a route can tell
 * these apart from step failures without reading the message.
 */
export type RequestErrorCode =
  | 'BAD_REQUEST'
  | 'DOCUMENT_TOO_LARGE'
  | 'GRAPHQL_PARSE_FAILED'
  | 'GRAPHQL_VALIDATION_FAILED'
  | 'OPERATION_NOT_FOUND'
  | 'BAD_VARIABLES'
  | 'SUBSCRIPTIONS_UNSUPPORTED';

export interface ResultError {
  message: string;
  locations?: Array<{ line: number; column: number }>;
  path?: Array<string | number>;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

const MAX_MESSAGE_CHARS = 2000;

function clip(message: string): string {
  return message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)}…` : message;
}

export function formatError(error: GraphQLError, pathPrefix: ReadonlyArray<string | number> = []): ResultError {
  const formatted: ResultError = { message: clip(error.message) };
  if (error.locations && error.locations.length > 0) {
    formatted.locations = error.locations.map(({ line, column }) => ({ line, column }));
  }
  if (error.path) formatted.path = [...pathPrefix, ...error.path];
  if (Object.keys(error.extensions).length > 0) formatted.extensions = { ...error.extensions };
  return formatted;
}

export function requestError(code: RequestErrorCode, message: string, source?: GraphQLError): ResultError {
  const formatted = source ? formatError(source) : { message: clip(message) };
  return { ...formatted, extensions: { ...formatted.extensions, code } };
}

export function stepError(
  message: string,
  path: ReadonlyArray<string | number>,
  nodes: readonly ASTNode[] = [],
): ResultError {
  return formatError(new GraphQLError(message, { nodes, path }));
}

/**
 * Turns whatever a step threw into text for the caller. Driver messages are passed on because they
 * usually name the cause, but the browser's loopback debugging address is taken out first.
 */
export function describeFailure(error: unknown, redactions: readonly string[] = []): string {
  let message: string;
  if (error instanceof StepError || error instanceof HttpError || error instanceof GraphQLError) {
    message = error.message;
  } else if (error instanceof Error && error.message.trim() !== '') {
    message = error.message.split('\n')[0] ?? error.message;
  } else {
    message = 'The step failed for an unknown reason.';
  }
  for (const secret of redactions) {
    if (secret !== '') message = message.replaceAll(secret, '<browser>');
  }
  return clip(message);
}
