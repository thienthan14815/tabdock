import { PROFILE_NAME } from '../browsers/launch-options.ts';
import { BadRequest } from '../errors.ts';

/** Largest stored profile state, measured as serialized JSON. */
export const MAX_PROFILE_STATE_BYTES = 2 * 1024 * 1024;
/** Origins kept per profile; further ones are dropped and counted. */
export const MAX_PROFILE_ORIGINS = 50;
/** A login is reported as "expiring_soon" when its last cookie ends within this window. */
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;
/** The last second of the year 9999; anything later cannot be written as a date. */
const LATEST_EXPIRY_SECONDS = 253_402_300_799;

const SAME_SITE = ['Strict', 'Lax', 'None'] as const;
const SOURCE_SCHEMES = ['Unset', 'NonSecure', 'Secure'] as const;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export interface ProfileCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Seconds since the epoch, or -1 for a cookie that ends with the browser session. */
  expires: number;
  size: number;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
  sameSite?: (typeof SAME_SITE)[number];
  sourceScheme?: (typeof SOURCE_SCHEMES)[number];
  sourcePort?: number;
}

export interface ProfileOrigin {
  origin: string;
  localStorage: Record<string, string>;
}

export interface ProfileState {
  cookies: ProfileCookie[];
  origins: ProfileOrigin[];
}

/** Counters reported after an upload. The names are part of the interface clients already use. */
export interface StateDiagnostics {
  skippedMalformedCookies: number;
  skippedPrivateCookies: number;
  skippedMalformedOrigins: number;
  skippedPrivateOrigins: number;
  truncatedOrigins: number;
  skippedMalformedIdbDatabases: number;
  truncatedIdbDatabases: number;
  skippedMalformedIdbStores: number;
  truncatedIdbEntries: number;
  skippedMalformedLocalStorageEntries: number;
  skippedMalformedIdbIndexes: number;
}

export interface DomainSummary {
  domain: string;
  /** Latest expiry among the domain's lasting cookies in epoch seconds, or null when it only has session cookies. */
  expires: number | null;
}

export interface DomainAuth {
  domain: string;
  status: 'expired' | 'expiring_soon' | 'unknown' | 'valid';
  expiresAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

/** Uses the launch parser's own rule for the `profile` parameter: a name it refuses could be saved but never loaded. */
export function assertProfileName(value: unknown): string {
  if (typeof value !== 'string' || !PROFILE_NAME.test(value)) {
    throw new BadRequest(
      'A profile name must be 1-64 characters: letters, digits, ".", "-" or "_", starting with a letter or digit.',
    );
  }
  return value;
}

/** The lower-case host a cookie belongs to, without the leading dot of a domain cookie. */
export function cookieHost(domain: string): string {
  return domain.replace(/^\./, '').toLowerCase();
}

function readCookie(value: unknown): ProfileCookie | null {
  if (!isRecord(value)) return null;
  const { name, value: content, domain } = value;
  const path = value.path === undefined ? '/' : value.path;
  if (typeof name !== 'string' || typeof content !== 'string' || typeof domain !== 'string') return null;
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  if (domain.trim() === '' || /\s/.test(domain)) return null;
  if ([name, content, domain, path].some((text) => CONTROL_CHARACTERS.test(text))) return null;
  // A partitioned cookie belongs to one embedding site; restoring it without that tie would widen it.
  if (value.partitionKey !== undefined && value.partitionKey !== null) return null;

  const lasting = typeof value.expires === 'number' && Number.isFinite(value.expires) && value.expires > 0;
  const cookie: ProfileCookie = {
    name,
    value: content,
    domain,
    path,
    expires: lasting ? Math.min(value.expires as number, LATEST_EXPIRY_SECONDS) : -1,
    size: name.length + content.length,
    httpOnly: value.httpOnly === true,
    secure: value.secure === true,
    session: !lasting,
  };
  const sameSite = oneOf(SAME_SITE, value.sameSite);
  if (sameSite) cookie.sameSite = sameSite;
  const sourceScheme = oneOf(SOURCE_SCHEMES, value.sourceScheme);
  if (sourceScheme) cookie.sourceScheme = sourceScheme;
  const port = value.sourcePort;
  if (typeof port === 'number' && Number.isInteger(port) && port >= -1 && port <= 65_535) cookie.sourcePort = port;
  return cookie;
}

function readOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const plain = url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '';
    return plain && (url.protocol === 'http:' || url.protocol === 'https:') ? url.origin : null;
  } catch {
    return null;
  }
}

export function emptyDiagnostics(): StateDiagnostics {
  return {
    skippedMalformedCookies: 0,
    skippedPrivateCookies: 0,
    skippedMalformedOrigins: 0,
    skippedPrivateOrigins: 0,
    truncatedOrigins: 0,
    skippedMalformedIdbDatabases: 0,
    truncatedIdbDatabases: 0,
    skippedMalformedIdbStores: 0,
    truncatedIdbEntries: 0,
    skippedMalformedLocalStorageEntries: 0,
    skippedMalformedIdbIndexes: 0,
  };
}

export function stateSize(state: ProfileState): number {
  return Buffer.byteLength(JSON.stringify(state), 'utf8');
}

/**
 * Brings a state document from a client or from a browser into the stored form. Entries that
 * cannot be used are left out and counted rather than failing the whole document; a document that
 * is not a state at all, or one over the size limit, is refused.
 */
export function normalizeState(input: unknown): { state: ProfileState; diagnostics: StateDiagnostics } {
  if (!isRecord(input)) throw new BadRequest('state must be an object with "cookies" and "origins" arrays.');
  const rawCookies = input.cookies ?? [];
  const rawOrigins = input.origins ?? [];
  if (!Array.isArray(rawCookies)) throw new BadRequest('state.cookies must be an array.');
  if (!Array.isArray(rawOrigins)) throw new BadRequest('state.origins must be an array.');

  const diagnostics = emptyDiagnostics();
  const cookies: ProfileCookie[] = [];
  for (const raw of rawCookies) {
    const cookie = readCookie(raw);
    if (cookie) cookies.push(cookie);
    else diagnostics.skippedMalformedCookies += 1;
  }

  const origins = new Map<string, ProfileOrigin>();
  for (const raw of rawOrigins) {
    const origin = isRecord(raw) ? readOrigin(raw.origin) : null;
    const storage = isRecord(raw) ? (raw.localStorage ?? {}) : null;
    if (!isRecord(raw) || origin === null || !isRecord(storage) || origins.has(origin)) {
      diagnostics.skippedMalformedOrigins += 1;
      continue;
    }
    // IndexedDB content is not stored by this server; every database offered is reported as dropped.
    if (Array.isArray(raw.indexedDBs)) diagnostics.truncatedIdbDatabases += raw.indexedDBs.length;

    const entries: Array<[string, string]> = [];
    for (const [key, item] of Object.entries(storage)) {
      if (typeof item === 'string') entries.push([key, item]);
      else diagnostics.skippedMalformedLocalStorageEntries += 1;
    }
    if (entries.length === 0) continue;
    if (origins.size >= MAX_PROFILE_ORIGINS) {
      diagnostics.truncatedOrigins += 1;
      continue;
    }
    origins.set(origin, { origin, localStorage: Object.fromEntries(entries) });
  }

  const state: ProfileState = { cookies, origins: [...origins.values()] };
  const size = stateSize(state);
  if (size > MAX_PROFILE_STATE_BYTES) {
    throw new BadRequest(`The profile state is ${size} bytes; the limit is ${MAX_PROFILE_STATE_BYTES}.`);
  }
  return { state, diagnostics };
}

/** One entry per cookie host, with the latest moment any of its lasting cookies ends. */
export function summarizeDomains(state: ProfileState): DomainSummary[] {
  const latest = new Map<string, number | null>();
  for (const cookie of state.cookies) {
    const host = cookieHost(cookie.domain);
    const known = latest.get(host) ?? null;
    const expires = cookie.session ? null : cookie.expires;
    latest.set(host, expires === null ? known : Math.max(known ?? 0, expires));
  }
  return [...latest.entries()]
    .map(([domain, expires]) => ({ domain, expires }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

export function describeDomainAuth(domains: readonly DomainSummary[], now: number): DomainAuth[] {
  return domains.map(({ domain, expires }) => {
    if (expires === null) return { domain, status: 'unknown', expiresAt: null };
    const endsAt = expires * 1000;
    const status = endsAt <= now ? 'expired' : endsAt - now <= EXPIRING_SOON_MS ? 'expiring_soon' : 'valid';
    return { domain, status, expiresAt: new Date(endsAt).toISOString() };
  });
}

/** Removes the cookies and stored origins of the given hosts. Matching is exact, not by suffix. */
export function withoutDomains(state: ProfileState, domains: readonly string[]): ProfileState {
  const removed = new Set(domains.map((domain) => cookieHost(domain.trim())));
  return {
    cookies: state.cookies.filter((cookie) => !removed.has(cookieHost(cookie.domain))),
    origins: state.origins.filter((entry) => !removed.has(new URL(entry.origin).hostname.toLowerCase())),
  };
}
