import { chromium, firefox, webkit, type BrowserServer, type BrowserType } from 'playwright-core';
import { ServerError } from '../errors.ts';
import type { BrowserProcess } from './chromium-process.ts';
import type { LaunchOptions } from './launch-options.ts';
import type { BrowserKind } from './registry.ts';

export interface PlaywrightLaunchInput {
  executablePath: string;
  options: LaunchOptions;
  operatorArgs: string[];
  adBlockRules: string | null;
}

/** How long a browser gets for each step of leaving before the next, harsher step is taken. */
const CLOSE_STEP_MS = 5000;

/** Resolves true when `work` settles in time. A browser that hangs must not hang the server with it. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function browserTypeFor(kind: BrowserKind): BrowserType {
  if (kind === 'firefox') return firefox;
  if (kind === 'webkit') return webkit;
  return chromium;
}

export async function startPlaywrightServer(input: PlaywrightLaunchInput): Promise<BrowserProcess> {
  const { options } = input;
  const chromiumFamily = options.kind !== 'firefox' && options.kind !== 'webkit';
  const args = [...(chromiumFamily ? input.operatorArgs : []), ...options.args];
  if (chromiumFamily && options.blockAds && input.adBlockRules) {
    args.push(`--host-resolver-rules=${input.adBlockRules}`);
  }
  if (chromiumFamily && options.acceptInsecureCerts) args.push('--ignore-certificate-errors');

  let server: BrowserServer;
  try {
    server = await browserTypeFor(options.kind).launchServer({
      executablePath: input.executablePath,
      headless: options.headless,
      args,
      host: '127.0.0.1',
      timeout: options.launchTimeoutMs,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      ...(options.ignoreDefaultArgs === false ? {} : { ignoreDefaultArgs: options.ignoreDefaultArgs }),
      ...(options.chromiumSandbox === null ? {} : { chromiumSandbox: options.chromiumSandbox }),
      ...(options.firefoxUserPrefs === null ? {} : { firefoxUserPrefs: options.firefoxUserPrefs }),
      ...(options.proxy
        ? {
            proxy: {
              server: options.proxy.server,
              ...(options.proxy.username === null ? {} : { username: options.proxy.username }),
              ...(options.proxy.password === null ? {} : { password: options.proxy.password }),
              ...(options.proxy.bypass === null ? {} : { bypass: options.proxy.bypass }),
            },
          }
        : {}),
    });
  } catch (error) {
    throw new ServerError(`The browser did not start: ${(error as Error).message.split('\n')[0]}`);
  }

  const exited = new Promise<void>((resolve) => {
    server.on('close', () => resolve());
  });

  return {
    wsEndpoint: server.wsEndpoint(),
    port: 0,
    pid: server.process().pid ?? null,
    exited,
    kill: async () => {
      // Ask first, then force; each step is bounded so a stuck browser cannot stall shutdown.
      await settlesWithin(server.close(), CLOSE_STEP_MS);
      if (!(await settlesWithin(exited, 250))) {
        await settlesWithin(server.kill(), CLOSE_STEP_MS);
        await settlesWithin(exited, CLOSE_STEP_MS);
      }
    },
  };
}
