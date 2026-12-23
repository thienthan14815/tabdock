import type { ManagedBrowser } from '../browsers/manager.ts';
import { CdpClient } from '../cdp/client.ts';
import { ServerError } from '../errors.ts';
import type { ProfileCookie, ProfileState } from './profile-state.ts';

const COMMAND_TIMEOUT_MS = 10_000;
const COOKIE_STORE_WAIT_MS = 15_000;
const COOKIE_STORE_ATTEMPT_MS = 750;
const ORIGIN_SETTLE_ATTEMPTS = 30;
const ORIGIN_SETTLE_DELAY_MS = 100;
const MAX_CAPTURED_PAGES = 100;
/**
 * The document every scratch-page request is answered with. It names an inline icon because a
 * document without one makes the browser ask its origin for /favicon.ico, and that request can
 * get past the interception while the scratch page is being closed.
 */
const BLANK_PAGE = Buffer.from('<!doctype html><link rel="icon" href="data:,"><title></title>', 'utf8').toString(
  'base64',
);
const UNANSWERED = Symbol('unanswered');

interface TargetInfo {
  targetId: string;
  type: string;
  browserContextId?: string;
}

/** What a browser holds right now, before it is brought into the stored form. */
export interface CapturedState {
  cookies: unknown[];
  origins: Array<{ origin: string; localStorage: Record<string, string> }>;
}

export interface ApplyOutcome {
  /** Cookies the browser refused, for example because they break a prefix rule. */
  rejectedCookies: number;
  /** Origins whose storage could not be written. */
  failedOrigins: number;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

/**
 * Reads the cookies of a browser context. A cookie command that reaches a browser which is still
 * starting is never answered at all, so the question is repeated in short attempts instead of
 * being waited on once.
 */
async function readCookies(client: CdpClient, browserContextId: string | null): Promise<unknown[]> {
  const params = browserContextId === null ? {} : { browserContextId };
  const deadline = Date.now() + COOKIE_STORE_WAIT_MS;
  while (Date.now() < deadline && !client.closed) {
    const attempt = client.send<{ cookies?: unknown[] }>('Storage.getCookies', params, null, COOKIE_STORE_WAIT_MS);
    attempt.catch(() => undefined);
    const answer = await Promise.race([attempt, pause(COOKIE_STORE_ATTEMPT_MS).then(() => UNANSWERED)]);
    if (answer !== UNANSWERED) return (answer as { cookies?: unknown[] }).cookies ?? [];
  }
  throw new ServerError('The browser did not give access to its cookies.');
}

async function attach(client: CdpClient, targetId: string): Promise<string> {
  const { sessionId } = await client.send<{ sessionId: string }>(
    'Target.attachToTarget',
    { targetId, flatten: true },
    null,
    COMMAND_TIMEOUT_MS,
  );
  return sessionId;
}

async function readPageStorage(
  client: CdpClient,
  targetId: string,
): Promise<{ origin: string; entries: Array<[string, string]> } | null> {
  const sessionId = await attach(client, targetId);
  try {
    const tree = await client.send<{ frameTree?: { frame?: { securityOrigin?: string } } }>(
      'Page.getFrameTree',
      {},
      sessionId,
      COMMAND_TIMEOUT_MS,
    );
    const origin = tree.frameTree?.frame?.securityOrigin ?? '';
    if (!/^https?:\/\//.test(origin)) return null;
    const items = await client.send<{ entries?: unknown }>(
      'DOMStorage.getDOMStorageItems',
      { storageId: { securityOrigin: origin, isLocalStorage: true } },
      sessionId,
      COMMAND_TIMEOUT_MS,
    );
    const entries = (Array.isArray(items.entries) ? items.entries : []).filter(
      (entry): entry is [string, string] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string',
    );
    return { origin, entries };
  } finally {
    await client.send('Target.detachFromTarget', { sessionId }, null, COMMAND_TIMEOUT_MS).catch(() => undefined);
  }
}

/**
 * Collects the cookies of a browser context and the localStorage of the pages open in it. Storage
 * is read through the protocol's storage domain, so no script runs in the client's pages. Only
 * top-level pages count: storage inside embedded third-party frames is partitioned by the
 * embedding site and would not mean the same thing when restored on its own.
 *
 * `callerTargetId` picks the browser context of the page the request came from; `null` means the
 * default context. The work uses a private connection so the client sees none of it.
 */
export async function captureState(browser: ManagedBrowser, callerTargetId: string | null): Promise<CapturedState> {
  const client = await CdpClient.connect(browser.wsEndpoint);
  try {
    const [{ targetInfos }, contexts] = await Promise.all([
      client.send<{ targetInfos: TargetInfo[] }>('Target.getTargets', {}, null, COMMAND_TIMEOUT_MS),
      client.send<{ defaultBrowserContextId?: string }>('Target.getBrowserContexts', {}, null, COMMAND_TIMEOUT_MS),
    ]);
    const caller = targetInfos.find((target) => target.targetId === callerTargetId);
    const contextId = caller?.browserContextId ?? contexts.defaultBrowserContextId ?? null;
    const isDefault = contextId === null || contextId === contexts.defaultBrowserContextId;

    const cookies = await readCookies(client, isDefault ? null : contextId);
    const origins = new Map<string, Record<string, string>>();
    const pages = targetInfos
      .filter((target) => target.type === 'page' && (contextId === null || target.browserContextId === contextId))
      .slice(0, MAX_CAPTURED_PAGES);
    for (const page of pages) {
      // A page can close or navigate while it is being read; the others are still worth saving.
      const storage = await readPageStorage(client, page.targetId).catch(() => null);
      if (!storage || storage.entries.length === 0 || origins.has(storage.origin)) continue;
      origins.set(storage.origin, Object.fromEntries(storage.entries));
    }
    return {
      cookies,
      origins: [...origins.entries()].map(([origin, localStorage]) => ({ origin, localStorage })),
    };
  } finally {
    client.close();
  }
}

function toCookieParam(cookie: ProfileCookie): Record<string, unknown> {
  const param: Record<string, unknown> = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
  };
  if (!cookie.session) param.expires = cookie.expires;
  if (cookie.sameSite) param.sameSite = cookie.sameSite;
  if (cookie.sourceScheme) param.sourceScheme = cookie.sourceScheme;
  if (cookie.sourcePort !== undefined) param.sourcePort = cookie.sourcePort;
  return param;
}

async function writeCookies(client: CdpClient, cookies: readonly ProfileCookie[]): Promise<number> {
  if (cookies.length === 0) return 0;
  const params = cookies.map(toCookieParam);
  try {
    await client.send('Storage.setCookies', { cookies: params }, null, COMMAND_TIMEOUT_MS);
    return 0;
  } catch {
    // One unacceptable cookie fails the whole batch, so fall back to finding out which ones are.
  }
  let rejected = 0;
  for (const param of params) {
    await client.send('Storage.setCookies', { cookies: [param] }, null, COMMAND_TIMEOUT_MS).catch(() => {
      rejected += 1;
    });
  }
  return rejected;
}

/** Runs in the scratch page. Receives its data as a JSON literal; nothing from it is executed. */
const WRITE_STORAGE = `(({ origin, entries }) => {
  if (location.origin !== origin) return 'elsewhere';
  for (const [key, value] of entries) localStorage.setItem(key, value);
  return 'written';
})`;

async function writeOrigin(
  client: CdpClient,
  sessionId: string,
  origin: string,
  storage: Record<string, string>,
): Promise<void> {
  const navigation = await client.send<{ errorText?: string }>(
    'Page.navigate',
    { url: `${origin}/` },
    sessionId,
    COMMAND_TIMEOUT_MS,
  );
  if (navigation.errorText) throw new Error(navigation.errorText);
  const expression = `${WRITE_STORAGE}(${JSON.stringify({ origin, entries: Object.entries(storage) })})`;
  for (let attempt = 0; attempt < ORIGIN_SETTLE_ATTEMPTS; attempt += 1) {
    const reply = await client.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      'Runtime.evaluate',
      { expression, returnByValue: true },
      sessionId,
      COMMAND_TIMEOUT_MS,
    );
    if (reply.exceptionDetails) throw new Error('The storage could not be written.');
    if (reply.result?.value === 'written') return;
    // The previous document can still be the current one for a moment after the navigation commits.
    await pause(ORIGIN_SETTLE_DELAY_MS);
  }
  throw new Error('The page never reached the origin.');
}

/**
 * Writes localStorage for each origin through a scratch page. Every request that page makes is
 * answered here with an empty document, so nothing reaches the network and no site is contacted
 * on the profile owner's behalf.
 */
async function writeOrigins(client: CdpClient, origins: ProfileState['origins']): Promise<number> {
  if (origins.length === 0) return 0;
  const { targetId } = await client.send<{ targetId: string }>(
    'Target.createTarget',
    { url: 'about:blank' },
    null,
    COMMAND_TIMEOUT_MS,
  );
  let failed = 0;
  try {
    const sessionId = await attach(client, targetId);
    client.on('Fetch.requestPaused', (params, eventSession) => {
      if (eventSession !== sessionId) return;
      void client
        .send(
          'Fetch.fulfillRequest',
          {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: BLANK_PAGE,
          },
          sessionId,
          COMMAND_TIMEOUT_MS,
        )
        .catch(() => undefined);
    });
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId, COMMAND_TIMEOUT_MS);
    for (const { origin, localStorage } of origins) {
      await writeOrigin(client, sessionId, origin, localStorage).catch(() => {
        failed += 1;
      });
    }
  } finally {
    await client.send('Target.closeTarget', { targetId }, null, COMMAND_TIMEOUT_MS).catch(() => undefined);
  }
  return failed;
}

/** Loads a saved state into the default context of a browser that no client is using yet. */
export async function applyState(browser: ManagedBrowser, state: ProfileState): Promise<ApplyOutcome> {
  const client = await CdpClient.connect(browser.wsEndpoint);
  try {
    // A browser this young can drop commands outright; an answered cookie read shows it is past that.
    await readCookies(client, null);
    const rejectedCookies = await writeCookies(client, state.cookies);
    const failedOrigins = await writeOrigins(client, state.origins);
    return { rejectedCookies, failedOrigins };
  } finally {
    client.close();
  }
}
