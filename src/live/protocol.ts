import { ExtensionError } from '../cdp/extensions.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest } from '../errors.ts';

/** JSON-RPC "invalid params". */
export const INVALID_PARAMS = -32602;

/** Schema for a command that takes no parameters at all. */
export const NO_PARAMS: JsonSchema = { type: 'object', additionalProperties: false, properties: {} };

/** Rewords a request-validation failure for a protocol command, where the input is `params`. */
export function asProtocolError(error: unknown): unknown {
  if (!(error instanceof BadRequest)) return error;
  return new ExtensionError(error.message.replace(/\bbody\b/g, 'params'), INVALID_PARAMS);
}

/**
 * Compiles a checker for the parameters of a protocol command. Unknown or malformed parameters
 * become a protocol error instead of being ignored.
 */
export function paramsValidator<T>(schema: JsonSchema): (params: unknown) => T {
  const validate = compileValidator<T>(schema);
  return (params) => {
    try {
      return validate(params);
    } catch (error) {
      throw asProtocolError(error);
    }
  };
}
