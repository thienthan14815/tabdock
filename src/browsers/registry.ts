import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { chromium, firefox, webkit, type BrowserType } from 'playwright-core';
import type { ExecutableOverrides } from '../config.ts';
import { NotFound } from '../errors.ts';

export const BROWSER_KINDS = ['chromium', 'chrome', 'edge', 'firefox', 'webkit'] as const;
export type BrowserKind = (typeof BROWSER_KINDS)[number];

export interface ResolvedExecutable {
  kind: BrowserKind;
  path: string;
  /** Where the path came from, for diagnostics. */
  source: 'env' | 'playwright' | 'playwright-cache' | 'system' | 'substitute';
}

type Env = Record<string, string | undefined>;

function firstExisting(candidates: Array<string | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function onPath(names: string[], env: Env): string | null {
  const directories = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const name of names) {
    for (const directory of directories) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function systemChrome(env: Env): string | null {
  if (process.platform === 'win32') {
    return firstExisting(
      [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].map(
        (base) => base && join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ),
    );
  }
  if (process.platform === 'darwin') {
    return firstExisting(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']);
  }
  return onPath(['google-chrome-stable', 'google-chrome'], env);
}

function systemEdge(env: Env): string | null {
  if (process.platform === 'win32') {
    return firstExisting(
      [env['PROGRAMFILES(X86)'], env.PROGRAMFILES].map(
        (base) => base && join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ),
    );
  }
  if (process.platform === 'darwin') {
    return firstExisting(['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']);
  }
  return onPath(['microsoft-edge-stable', 'microsoft-edge'], env);
}

function systemChromium(env: Env): string | null {
  if (process.platform === 'darwin') return firstExisting(['/Applications/Chromium.app/Contents/MacOS/Chromium']);
  if (process.platform === 'win32') return null;
  return onPath(['chromium', 'chromium-browser'], env);
}

function playwrightCacheDir(env: Env): string {
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') return env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === 'win32')
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
}

const CACHED_CHROMIUM_BINARIES = [
  ['chrome-win64', 'chrome.exe'],
  ['chrome-win', 'chrome.exe'],
  ['chrome-linux64', 'chrome'],
  ['chrome-linux', 'chrome'],
  ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
  ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
  ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
];

/** Finds the newest Chromium that any Playwright version left in the shared cache. */
function cachedChromium(env: Env): string | null {
  const root = playwrightCacheDir(env);
  let revisions: Array<{ revision: number; directory: string }>;
  try {
    revisions = readdirSync(root)
      .map((name) => ({
        revision: Number(/^chromium-(\d+)$/.exec(name)?.[1] ?? Number.NaN),
        directory: join(root, name),
      }))
      .filter((entry) => Number.isInteger(entry.revision))
      .sort((a, b) => b.revision - a.revision);
  } catch {
    return null;
  }
  for (const { directory } of revisions) {
    const found = firstExisting(CACHED_CHROMIUM_BINARIES.map((parts) => join(directory, ...parts)));
    if (found) return found;
  }
  return null;
}

function bundled(type: BrowserType): string | null {
  try {
    const path = type.executablePath();
    return path && existsSync(path) ? path : null;
  } catch {
    return null;
  }
}

export class BrowserRegistry {
  readonly #overrides: ExecutableOverrides;
  readonly #env: Env;
  readonly #cache = new Map<BrowserKind, ResolvedExecutable | null>();

  constructor(overrides: ExecutableOverrides, env: Env = process.env) {
    this.#overrides = overrides;
    this.#env = env;
  }

  resolve(kind: BrowserKind): ResolvedExecutable | null {
    if (!this.#cache.has(kind)) this.#cache.set(kind, this.#locate(kind));
    return this.#cache.get(kind) ?? null;
  }

  require(kind: BrowserKind): ResolvedExecutable {
    const resolved = this.resolve(kind);
    if (!resolved) {
      throw new NotFound(
        `The ${kind} browser is not installed on this server. Install it or set ${kind.toUpperCase()}_PATH.`,
      );
    }
    return resolved;
  }

  available(): Record<BrowserKind, boolean> {
    return Object.fromEntries(BROWSER_KINDS.map((kind) => [kind, this.resolve(kind) !== null])) as Record<
      BrowserKind,
      boolean
    >;
  }

  #locate(kind: BrowserKind): ResolvedExecutable | null {
    const override = this.#overrides[kind];
    if (override) return existsSync(override) ? { kind, path: override, source: 'env' } : null;

    const found = (path: string | null, source: ResolvedExecutable['source']): ResolvedExecutable | null =>
      path ? { kind, path, source } : null;

    switch (kind) {
      case 'chromium':
        return (
          found(bundled(chromium), 'playwright') ??
          found(cachedChromium(this.#env), 'playwright-cache') ??
          found(systemChromium(this.#env), 'system') ??
          // Chrome and Edge speak the same protocol, so they can stand in for a missing Chromium.
          found(systemChrome(this.#env), 'substitute') ??
          found(systemEdge(this.#env), 'substitute')
        );
      case 'chrome':
        return found(systemChrome(this.#env), 'system');
      case 'edge':
        return found(systemEdge(this.#env), 'system');
      case 'firefox':
        return found(bundled(firefox), 'playwright');
      case 'webkit':
        return found(bundled(webkit), 'playwright');
    }
  }
}
