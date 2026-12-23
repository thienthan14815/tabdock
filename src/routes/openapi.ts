import type { HttpRoute, RouteMeta } from '../core/router.ts';
import type { AppServices } from '../core/services.ts';

interface OpenApiParameter {
  name: string;
  in: 'path';
  required: true;
  schema: { type: 'string' };
}

const COMMON_ERRORS: Record<string, { description: string }> = {
  '400': { description: 'The request was not understood; the body says which part.' },
  '401': { description: 'Missing or invalid API token.' },
  '404': { description: 'Nothing matches the path or the id.' },
  '408': { description: 'The session time limit passed.' },
  '429': { description: 'The concurrency limit and the queue are full.' },
};

/** Turns `/kill/:id` and `/session/*` into OpenAPI path templates and their parameters. */
function toTemplate(pattern: string): { path: string; parameters: OpenApiParameter[] } {
  const parameters: OpenApiParameter[] = [];
  const path = pattern
    .split('/')
    .map((segment) => {
      const name = segment === '*' ? 'path' : segment.startsWith(':') ? segment.slice(1) : null;
      if (name === null) return segment;
      parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } });
      return `{${name}}`;
    })
    .join('/');
  return { path, parameters };
}

function successStatus(route: HttpRoute): string {
  if (route.status === 'unsupported') return '501';
  return '200';
}

function describeMeta(route: RouteMeta): Record<string, unknown> {
  return {
    summary: route.summary,
    tags: [route.tag],
    'x-status': route.status,
    ...(route.notes ? { description: route.notes } : {}),
    ...(route.session ? { 'x-session': true } : {}),
  };
}

/** Describes every registered route. The document is generated, so it cannot drift from the code. */
export function buildOpenApi(services: AppServices): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};

  for (const route of services.routes.listHttp()) {
    route.paths.forEach((pattern, index) => {
      const { path, parameters } = toTemplate(pattern);
      const operation: Record<string, unknown> = {
        operationId: route.paths.length > 1 ? `${route.id}.${index + 1}` : route.id,
        ...describeMeta(route),
        ...(parameters.length > 0 ? { parameters } : {}),
        security: route.auth === false ? [] : [{ tokenQuery: [] }, { bearer: [] }],
        responses: {
          [successStatus(route)]: {
            description: route.status === 'unsupported' ? 'This service is not provided.' : 'Success.',
          },
          ...(route.status === 'unsupported' ? {} : COMMON_ERRORS),
        },
      };
      if (route.bodySchema) {
        operation.requestBody = { required: true, content: { 'application/json': { schema: route.bodySchema } } };
      }
      paths[path] = { ...(paths[path] ?? {}), [route.method.toLowerCase()]: operation };
    });
  }

  const websockets = services.routes.listWs().map((route) => ({
    id: route.id,
    paths: route.paths,
    auth: route.auth !== false,
    ...describeMeta(route),
  }));

  return {
    openapi: '3.1.0',
    info: {
      title: 'Tabdock',
      version: services.version,
      description:
        'Self-hosted headless browser server. WebSocket routes and protocol extension commands are listed under the x-websocket-routes and x-protocol-extensions keys, because OpenAPI cannot describe them.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    components: {
      securitySchemes: {
        tokenQuery: { type: 'apiKey', in: 'query', name: 'token' },
        bearer: { type: 'http', scheme: 'bearer' },
      },
    },
    paths,
    'x-websocket-routes': websockets,
    'x-protocol-extensions': services.extensions.names(),
  };
}
