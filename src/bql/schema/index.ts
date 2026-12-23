import { buildSchema, type GraphQLObjectType, type GraphQLSchema } from 'graphql';
import { ENUMS_SDL } from './enums.ts';
import { INPUTS_SDL } from './inputs.ts';
import { OBJECTS_SDL } from './objects.ts';
import { OPERATIONS_SDL } from './operations.ts';

/** The whole schema as SDL, in the order a reader would want it. */
export const SCHEMA_SDL = [OPERATIONS_SDL, INPUTS_SDL, ENUMS_SDL, OBJECTS_SDL].join('\n');

/** Built once at start-up; a mistake in the SDL stops the server instead of failing requests later. */
export const schema: GraphQLSchema = buildSchema(SCHEMA_SDL);

function requireType(type: GraphQLObjectType | null | undefined, name: string): GraphQLObjectType {
  if (!type) throw new Error(`The query-language schema has no ${name} type.`);
  return type;
}

export const mutationType = requireType(schema.getMutationType(), 'Mutation');
export const queryType = requireType(schema.getQueryType(), 'Query');
