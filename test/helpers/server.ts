import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type App } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import type { AppServices } from '../../src/core/services.ts';
import { assertNoLeaks } from './leak-check.ts';

export interface TestServer {
  app: App;
  services: AppServices;
  /** `http://127.0.0.1:<port>` */
  http: string;
  /** `ws://127.0.0.1:<port>` */
  ws: string;
  port: number;
  dataDir: string;
  /** Stops the server, then fails if a browser process or temporary directory is left behind. */
  close(): Promise<void>;
}

/**
 * Starts a real server on a free loopback port with its own data directory. The private-address
 * blocklist is off by default because the fixture site lives on 127.0.0.1; pass
 * `DISABLE_BLOCKLIST: 'false'` to test the guard itself.
 *
 * Machine-specific settings come from the environment of the test run: `TABDOCK_TEST_LAUNCH_ARGS`
 * (a JSON array, for example `["--no-sandbox"]` in containers) and the `*_PATH` executable overrides.
 */
export async function startTestServer(env: Record<string, string> = {}): Promise<TestServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'tabdock-test-'));
  const machine: Record<string, string> = {};
  if (process.env.TABDOCK_TEST_LAUNCH_ARGS) machine.DEFAULT_LAUNCH_ARGS = process.env.TABDOCK_TEST_LAUNCH_ARGS;
  for (const key of ['CHROMIUM_PATH', 'CHROME_PATH', 'EDGE_PATH', 'FIREFOX_PATH', 'WEBKIT_PATH', 'FFMPEG_PATH']) {
    const value = process.env[key];
    if (value) machine[key] = value;
  }
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    DATA_DIR: dataDir,
    DOWNLOAD_DIR: join(dataDir, 'downloads'),
    LOG_LEVEL: process.env.TABDOCK_TEST_LOG ?? 'silent',
    DISABLE_BLOCKLIST: 'true',
    ...machine,
    ...env,
  });
  const app = await createApp(config);
  const address = await app.listen();
  let closed = false;

  return {
    app,
    services: app.services,
    http: `http://127.0.0.1:${address.port}`,
    ws: `ws://127.0.0.1:${address.port}`,
    port: address.port,
    dataDir,
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close();
      try {
        await assertNoLeaks(app.services, dataDir);
      } finally {
        await rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
      }
    },
  };
}

/** Waits until `check` returns a truthy value, or fails after `timeoutMs`. */
export async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 10_000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
