#!/usr/bin/env node
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createLogger } from './logger.ts';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(78);
    }
    throw error;
  }

  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  const app = await createApp(config, { logger });
  const address = await app.listen();
  logger.info(`Listening on http://${address.address}:${address.port}`, { version: app.services.version });

  if (config.token === null) {
    logger.warn('NO TOKEN IS SET: anyone who can reach this port can drive a browser. Set TOKEN before exposing it.');
  }
  if (config.blocklistDisabled) {
    logger.warn('DISABLE_BLOCKLIST is on: REST and query endpoints may reach private network addresses.');
  }
  const available = app.services.browsers.registry.available();
  const missing = Object.entries(available)
    .filter(([, present]) => !present)
    .map(([kind]) => kind);
  if (missing.length > 0) logger.info(`Browsers not found on this machine: ${missing.join(', ')}`);

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) {
      process.exit(1);
    }
    stopping = true;
    logger.info(`Received ${signal}; closing browsers and shutting down`);
    void app
      .close()
      .catch((error: unknown) => logger.error('Shutdown did not finish cleanly', { error }))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { error: reason });
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`Fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});
