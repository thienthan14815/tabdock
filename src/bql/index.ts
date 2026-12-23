import type { AppServices } from '../core/services.ts';
import { DocumentExecutor } from './executor.ts';
import { registerBqlRoutes } from './routes.ts';

/** The GraphQL browser-automation language: its HTTP routes, and the executor other modules can call. */
export function register(services: AppServices): void {
  const executor = new DocumentExecutor(services);
  services.bql = executor;
  registerBqlRoutes(services, executor);
}
