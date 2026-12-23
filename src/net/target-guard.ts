import type { ManagedBrowser } from '../browsers/manager.ts';
import { CdpClient, CdpError } from '../cdp/client.ts';
import type { UrlGuard } from './url-guard.ts';

/** What the guard needs from the application: the rules, and a way to stop a browser it can no longer watch. */
export interface TargetGuardOwner {
  readonly urlGuard: UrlGuard;
  readonly browsers: { close(browser: ManagedBrowser): Promise<void> };
}

export interface TargetGuardOptions {
  /** Opens the guard's own protocol connection. Replaceable in tests. */
  connect?: (url: string, timeoutMs: number) => Promise<CdpClient>;
}

interface GuardState {
  /** Settles once every request of the browser is checked; rejects when that could not be arranged. */
  ready: Promise<void>;
  blocked: string[];
}

const STATE = Symbol('tabdock.targetGuard');
const SETUP_TIMEOUT_MS = 10_000;
const MAX_BLOCKED_URLS = 100;
/** The same schemes the per-page request policy checks; everything else never leaves the machine. */
const NETWORK_SCHEME = /^(?:https?|wss?|file):/i;

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const SESSION_NOT_FOUND = -32001;

function hasCode(error: unknown, ...codes: number[]): boolean {
  return error instanceof CdpError && codes.includes(error.code);
}

function stateOf(browser: ManagedBrowser): GuardState | undefined {
  return browser.state.get(STATE) as GuardState | undefined;
}

/** Answers one paused request. Whatever happens, the request is not left waiting. */
async function settle(
  client: CdpClient,
  urlGuard: UrlGuard,
  blocked: string[],
  params: Record<string, unknown>,
  sessionId: string | null,
): Promise<void> {
  const requestId = params.requestId;
  if (typeof requestId !== 'string') return;
  const url = (params.request as { url?: unknown } | undefined)?.url;
  let allowed = false;
  if (typeof url === 'string') {
    try {
      allowed = !NETWORK_SCHEME.test(url) || (await urlGuard.check(url)).allowed;
    } catch {
      // No verdict is not permission.
    }
    if (!allowed && blocked.length < MAX_BLOCKED_URLS) blocked.push(url);
  }
  const answer = allowed
    ? client.send('Fetch.continueRequest', { requestId }, sessionId)
    : client.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
  // A failure here means the request or the browser is already gone, so nothing is left paused.
  await answer.catch(() => undefined);
}

/**
 * Makes one existing target load through the browser-level interception. Chrome gives a target its
 * network access when the target starts and replaces it only when interception is switched on for
 * that target, so this switches it on with nothing to intercept and leaves again.
 */
async function refreshTarget(client: CdpClient, targetId: string): Promise<void> {
  let sessionId: string;
  try {
    const attached = await client.send<{ sessionId?: unknown }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
      null,
      SETUP_TIMEOUT_MS,
    );
    if (typeof attached.sessionId !== 'string') throw new Error('The browser did not name the attached session.');
    sessionId = attached.sessionId;
  } catch (error) {
    // The target closed after it was listed.
    if (hasCode(error, INVALID_PARAMS)) return;
    throw error;
  }
  try {
    await client.send('Fetch.enable', { patterns: [] }, sessionId, SETUP_TIMEOUT_MS);
  } catch (error) {
    // Gone meanwhile, or a kind of target that has no interception of its own (dedicated workers
    // load through their page).
    if (!hasCode(error, SESSION_NOT_FOUND, METHOD_NOT_FOUND)) throw error;
  } finally {
    await client.send('Target.detachFromTarget', { sessionId }, null, SETUP_TIMEOUT_MS).catch(() => undefined);
  }
}

async function refreshExistingTargets(client: CdpClient): Promise<void> {
  const listed = await client.send<{ targetInfos?: unknown }>('Target.getTargets', {}, null, SETUP_TIMEOUT_MS);
  const targetIds = (Array.isArray(listed.targetInfos) ? listed.targetInfos : [])
    .map((info: unknown) => (info as { targetId?: unknown } | null)?.targetId)
    .filter((targetId): targetId is string => typeof targetId === 'string');
  await Promise.all(targetIds.map((targetId) => refreshTarget(client, targetId)));
}

async function attach(
  owner: TargetGuardOwner,
  browser: ManagedBrowser,
  blocked: string[],
  options: TargetGuardOptions,
): Promise<void> {
  if (browser.protocol !== 'cdp') throw new Error('Only a browser that speaks the DevTools protocol can be guarded.');
  const connect = options.connect ?? ((url, timeoutMs) => CdpClient.connect(url, timeoutMs));
  const client = await connect(browser.wsEndpoint, SETUP_TIMEOUT_MS);
  browser.onClose(() => client.close());
  try {
    client.on('Fetch.requestPaused', (params, sessionId) => {
      void settle(client, owner.urlGuard, blocked, params, sessionId);
    });
    // On the browser itself, not on a target: a target created from now on is intercepted from
    // its first request, with no per-target setup that it could outrun.
    await client.send('Fetch.enable', {}, null, SETUP_TIMEOUT_MS);
    await refreshExistingTargets(client);
  } catch (error) {
    client.close();
    throw error;
  }
  // Chrome releases every paused request and stops asking when this connection goes away, so a
  // browser that lost its guard is closed rather than left running unchecked.
  client.onClose(() => {
    if (!browser.isClosed) void owner.browsers.close(browser).catch(() => undefined);
  });
}

/**
 * Checks every request of every target of a browser against the URL guard: pages, frames and
 * workers, including the first request of a window that page script opened. Does nothing when the
 * guard has no destinations to refuse. Safe to call again for the same browser; the guard stays
 * until the browser closes.
 *
 * It is one interception point on the browser, closer to the network than a driver's per-page
 * interception, so page-level rules that respond, abort or continue keep working unchanged.
 * WebSocket handshakes are not requests the browser offers for interception and are not covered.
 */
export function guardBrowserTargets(
  owner: TargetGuardOwner,
  browser: ManagedBrowser,
  options: TargetGuardOptions = {},
): Promise<void> {
  if (!owner.urlGuard.inspectsRequests) return Promise.resolve();
  const existing = stateOf(browser);
  if (existing) return existing.ready;

  const blocked: string[] = [];
  const state: GuardState = {
    blocked,
    ready: attach(owner, browser, blocked, options).catch((error: unknown) => {
      // Forgotten so that a later job can try again instead of inheriting the failure.
      if (stateOf(browser) === state) browser.state.delete(STATE);
      throw error;
    }),
  };
  browser.state.set(STATE, state);
  browser.onClose(() => browser.state.delete(STATE));
  return state.ready;
}

/** URLs the guard refused in this browser, oldest first, for diagnostics. */
export function blockedTargetRequests(browser: ManagedBrowser): readonly string[] {
  return stateOf(browser)?.blocked ?? [];
}
