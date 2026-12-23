import { spawn } from 'node:child_process';
import { CDP_WEBSOCKET_ENDPOINT_REGEX, launch as launchProcess, type Process } from '@puppeteer/browsers';
import puppeteer from 'puppeteer-core';
import { ServerError } from '../errors.ts';
import type { LaunchOptions } from './launch-options.ts';

export interface ChromiumLaunchInput {
  executablePath: string;
  options: LaunchOptions;
  userDataDir: string;
  /** Flags the operator adds to every launch. */
  operatorArgs: string[];
  /** Proxy URL the browser should use, after any credential forwarding was set up. */
  proxyServer: string | null;
  adBlockRules: string | null;
  userAgent: string | null;
}

export interface BrowserProcess {
  wsEndpoint: string;
  port: number;
  pid: number | null;
  /** Resolves once the process has exited, however that happened. */
  exited: Promise<void>;
  kill(): Promise<void>;
}

/** Never handed to a browser process: it runs pages from the open web. */
const SECRET_ENV_KEYS = new Set(['TOKEN', 'TOKEN_FILE', 'LLM_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);

function flagName(flag: string): string {
  const equals = flag.indexOf('=');
  return equals === -1 ? flag : flag.slice(0, equals);
}

function flagValue(flag: string): string {
  const equals = flag.indexOf('=');
  return equals === -1 ? '' : flag.slice(equals + 1);
}

/** Later flags replace earlier ones with the same name, except list-valued flags, which are joined. */
function mergeFlags(flags: string[]): string[] {
  const joinable = new Set([
    '--disable-features',
    '--enable-features',
    '--disable-blink-features',
    '--host-resolver-rules',
  ]);
  const merged = new Map<string, string>();
  for (const flag of flags) {
    const name = flagName(flag);
    const existing = merged.get(name);
    if (existing !== undefined && joinable.has(name)) {
      const separator = name === '--host-resolver-rules' ? ', ' : ',';
      merged.set(name, `${name}=${[flagValue(existing), flagValue(flag)].filter(Boolean).join(separator)}`);
    } else {
      merged.set(name, flag);
    }
  }
  return [...merged.values()];
}

export async function buildChromiumArgs(input: ChromiumLaunchInput): Promise<string[]> {
  const { options } = input;
  let defaults: string[] = [];
  if (options.ignoreDefaultArgs !== true) {
    const skipped = new Set(Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs.map(flagName) : []);
    defaults = (await puppeteer.defaultArgs({ headless: options.headless })).filter(
      (flag) => flag.startsWith('--') && !skipped.has(flagName(flag)) && !flag.startsWith('--remote-debugging'),
    );
  } else if (options.headless) {
    defaults = ['--headless=new'];
  }

  const flags = [...defaults, ...input.operatorArgs];
  if (options.stealth) {
    const automation = flags.indexOf('--enable-automation');
    if (automation !== -1) flags.splice(automation, 1);
    flags.push('--disable-blink-features=AutomationControlled');
    if (input.userAgent) flags.push(`--user-agent=${input.userAgent}`);
  }
  if (options.acceptInsecureCerts) flags.push('--ignore-certificate-errors');
  if (options.devtools) flags.push('--auto-open-devtools-for-tabs');
  if (input.proxyServer) flags.push(`--proxy-server=${input.proxyServer}`);
  if (options.proxy?.bypass) flags.push(`--proxy-bypass-list=${options.proxy.bypass}`);
  if (options.blockAds && input.adBlockRules) flags.push(`--host-resolver-rules=${input.adBlockRules}`);
  flags.push(...options.args);

  const merged = mergeFlags(flags).filter(
    (flag) => !flag.startsWith('--remote-debugging') && flagName(flag) !== '--user-data-dir',
  );
  return [...merged, '--remote-debugging-port=0', `--user-data-dir=${input.userDataDir}`, 'about:blank'];
}

const LANGUAGE_FLAG = '--lang=';

/** The value of the last `--lang` flag, which is the one the browser would use. */
function requestedLanguage(args: readonly string[]): string | null {
  let language: string | null = null;
  for (const arg of args) {
    if (arg.startsWith(LANGUAGE_FLAG)) language = arg.slice(LANGUAGE_FLAG.length).trim() || null;
  }
  return language;
}

function browserEnvironment(args: readonly string[]): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!SECRET_ENV_KEYS.has(key)) env[key] = value;
  }
  // On Linux the browser takes its language from the environment and ignores the flag, so a
  // client's `--lang` would otherwise have no effect and no error.
  const language = process.platform === 'linux' ? requestedLanguage(args) : null;
  if (language !== null) env.LANGUAGE = language;
  return env;
}

/**
 * Ends a browser and its helper processes on Windows. The launcher library would do the same with a
 * blocking call that stalls every other session for its duration and prints the tool's complaints
 * about already-exited helpers to the server's console.
 */
function killWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.once('exit', () => resolve());
    killer.once('error', () => resolve());
  });
}

export async function startChromium(input: ChromiumLaunchInput): Promise<BrowserProcess> {
  const args = await buildChromiumArgs(input);
  let resolveExit: () => void = () => undefined;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  let child: Process;
  try {
    child = launchProcess({
      executablePath: input.executablePath,
      args,
      env: browserEnvironment(args),
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      dumpio: false,
      pipe: false,
      onExit: async () => resolveExit(),
    });
  } catch (error) {
    throw new ServerError(`The browser could not be started: ${(error as Error).message.split('\n')[0]}`);
  }

  const kill = async (): Promise<void> => {
    const { pid, exitCode, signalCode } = child.nodeProcess;
    if (process.platform === 'win32' && pid !== undefined && exitCode === null && signalCode === null) {
      await killWindowsTree(pid);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
    }
    // Covers every other platform, and a Windows process the tree kill could not end.
    await child.close().catch(() => undefined);
    resolveExit();
  };

  let wsEndpoint: string;
  try {
    wsEndpoint = await child.waitForLineOutput(CDP_WEBSOCKET_ENDPOINT_REGEX, input.options.launchTimeoutMs);
  } catch (error) {
    await kill();
    const firstLine = (error as Error).message.split('\n').find((line) => line.trim() !== '') ?? 'unknown error';
    throw new ServerError(`The browser did not start: ${firstLine.trim()}`);
  }

  return {
    wsEndpoint,
    port: Number(new URL(wsEndpoint).port),
    pid: child.nodeProcess.pid ?? null,
    exited,
    kill,
  };
}
