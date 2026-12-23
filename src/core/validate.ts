import { Ajv, type ErrorObject } from 'ajv';
import { BadRequest } from '../errors.ts';

export type JsonSchema = Record<string, unknown>;

const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true, useDefaults: false, coerceTypes: false });

function describe(error: ErrorObject): string {
  const where = error.instancePath === '' ? 'body' : `body${error.instancePath.replaceAll('/', '.')}`;
  if (error.keyword === 'additionalProperties') {
    return `${where} has an unknown property "${String((error.params as { additionalProperty?: unknown }).additionalProperty)}"`;
  }
  if (error.keyword === 'required') {
    return `${where} is missing "${String((error.params as { missingProperty?: unknown }).missingProperty)}"`;
  }
  if (error.keyword === 'enum') {
    const allowed = (error.params as { allowedValues?: unknown[] }).allowedValues ?? [];
    return `${where} must be one of ${allowed.map((value) => JSON.stringify(value)).join(', ')}`;
  }
  return `${where} ${error.message ?? 'is invalid'}`;
}

/**
 * Compiles a JSON Schema once and returns a checker for request bodies. The checker returns the
 * value typed as `T`, or throws a 400 that names each problem. Keep `additionalProperties: false`
 * on object schemas so unknown fields are refused instead of silently ignored.
 */
export function compileValidator<T>(schema: JsonSchema): (value: unknown) => T {
  const validate = ajv.compile(schema);
  return (value: unknown): T => {
    if (validate(value)) return value as T;
    const problems = [...new Set((validate.errors ?? []).map(describe))].slice(0, 8);
    throw new BadRequest(`Invalid request: ${problems.join('; ')}.`);
  };
}
