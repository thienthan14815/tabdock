import puppeteer, { type Browser } from 'puppeteer-core';
import { guardBrowserTargets } from '../net/target-guard.ts';
import type { UrlGuard } from '../net/url-guard.ts';
import type { LaunchOptions } from './launch-options.ts';
import type { BrowserManager, LaunchContext, ManagedBrowser } from './manager.ts';

export interface PuppeteerSession {
  browser: Browser;
  managed: ManagedBrowser;
}

export interface PuppeteerSessionOptions {
  /** Aborting closes the driver connection so pending calls fail promptly. */
  signal?: AbortSignal;
  /** Limit for a single protocol call. */
  protocolTimeoutMs?: number;
}

const DEFAULT_PROTOCOL_TIMEOUT_MS = 180_000;

const urlGuards = new WeakMap<BrowserManager, UrlGuard>();

/**
 * Makes `withPuppeteerBrowser` and `withExistingBrowser` put each browser of this manager under
 * the URL guard at browser level before a job touches it, so that windows, frames and workers the
 * job did not open itself are checked from their first request. Called once where the application
 * is assembled. Browsers handed to raw WebSocket clients never pass through those helpers and
 * stay unfiltered.
 */
export function guardServerDrivenBrowsers(manager: BrowserManager, urlGuard: UrlGuard): void {
  urlGuards.set(manager, urlGuard);
}

/**
 * Opens a driver connection for work the server does itself. The caller must `disconnect()` it.
 * This alone does not install the browser-level URL guard; jobs go through the helpers below.
 */
export async function connectPuppeteer(
  managed: ManagedBrowser,
  options: PuppeteerSessionOptions = {},
): Promise<Browser> {
  const launch = managed.options;
  const browser = await puppeteer.connect({
    browserWSEndpoint: managed.wsEndpoint,
    acceptInsecureCerts: launch.acceptInsecureCerts,
    slowMo: launch.slowMo,
    protocolTimeout: options.protocolTimeoutMs ?? DEFAULT_PROTOCOL_TIMEOUT_MS,
    ...(launch.defaultViewport === undefined ? {} : { defaultViewport: launch.defaultViewport }),
  });
  const onAbort = (): void => void browser.disconnect().catch(() => undefined);
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });
  browser.once('disconnected', () => options.signal?.removeEventListener('abort', onAbort));
  return browser;
}

async function connectGuarded(
  manager: BrowserManager,
  managed: ManagedBrowser,
  options: PuppeteerSessionOptions,
): Promise<Browser> {
  const urlGuard = urlGuards.get(manager);
  // Before the driver connects, so nothing a job does can run ahead of the guard.
  if (urlGuard) await guardBrowserTargets({ urlGuard, browsers: manager }, managed);
  return connectPuppeteer(managed, options);
}

/**
 * Launches a browser for one piece of server-driven work and always cleans it up. Every REST-style
 * feature goes through here so launch handling and teardown live in one place.
 */
export async function withPuppeteerBrowser<T>(
  manager: BrowserManager,
  launch: LaunchOptions,
  context: LaunchContext,
  work: (session: PuppeteerSession) => Promise<T>,
  options: PuppeteerSessionOptions = {},
): Promise<T> {
  const lease = await manager.acquire(launch, context);
  let browser: Browser | null = null;
  try {
    browser = await connectGuarded(manager, lease.browser, options);
    return await work({ browser, managed: lease.browser });
  } finally {
    await browser?.disconnect().catch(() => undefined);
    await lease.release();
  }
}

/** Same as `withPuppeteerBrowser`, for a browser that is already running. */
export async function withExistingBrowser<T>(
  manager: BrowserManager,
  managed: ManagedBrowser,
  work: (session: PuppeteerSession) => Promise<T>,
  options: PuppeteerSessionOptions = {},
): Promise<T> {
  const lease = manager.lease(managed);
  let browser: Browser | null = null;
  try {
    browser = await connectGuarded(manager, managed, options);
    return await work({ browser, managed });
  } finally {
    await browser?.disconnect().catch(() => undefined);
    await lease.release();
  }
}
