import { isAbsolute, relative, resolve, sep } from 'node:path';
import { boolParam } from '../core/http.ts';
import { BadRequest } from '../errors.ts';
import type { UpstreamProxy } from '../net/upstream-proxy.ts';
import type { BrowserKind } from './registry.ts';

export type BrowserProtocol = 'cdp' | 'playwright';

export interface ViewportOptions {
  width: number;
  height: number;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  isLandscape?: boolean;
  hasTouch?: boolean;
}

export interface ProxySettings {
  /** Proxy URL without credentials, e.g. `http://proxy.example:8080` or `socks5://10.0.0.2:1080`. */
  server: string;
  username: string | null;
  password: string | null;
  bypass: string | null;
  verifyCertificate: boolean;
}

export interface LaunchOptions {
  kind: BrowserKind;
  protocol: BrowserProtocol;
  headless: boolean;
  stealth: boolean;
  blockAds: boolean;
  /** Extra browser flags from the caller, already checked against the server-owned list. */
  args: string[];
  ignoreDefaultArgs: boolean | string[];
  /** Absolute path inside the data directory, or null for a throwaway profile. */
  userDataDir: string | null;
  proxy: ProxySettings | null;
  timezone: string | null;
  acceptInsecureCerts: boolean;
  devtools: boolean;
  slowMo: number;
  /** `undefined` keeps the driver's default; `null` means "use the window size". */
  defaultViewport: ViewportOptions | null | undefined;
  launchTimeoutMs: number;
  record: boolean;
  replay: boolean;
  trackingId: string | null;
  profile: string | null;
  chromiumSandbox: boolean | null;
  firefoxUserPrefs: Record<string, string | number | boolean> | null;
}

export interface LaunchQueryContext {
  kind: BrowserKind;
  protocol: BrowserProtocol;
  /** Root for caller-named user data directories. */
  dataDir: string;
  /** Routes under `/stealth` turn stealth on unless the caller turns it off. */
  stealthByDefault?: boolean;
  /** Additional query parameters the route itself understands. */
  extraParams?: readonly string[];
}

/** Query parameters every launching route understands. */
export const LAUNCH_QUERY_PARAMS = [
  'token',
  'timeout',
  'launch',
  'headless',
  'stealth',
  'blockAds',
  'trackingId',
  'record',
  'replay',
  'externalProxyServer',
  'verifyUpstreamCertificate',
  'timezone',
  'acceptInsecureCerts',
  'profile',
] as const;

const UNSUPPORTED_PARAMS: Record<string, string> = {
  proxy: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  proxyCountry: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  proxyCity: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  proxyState: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  proxySticky: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  proxyPreset: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  proxyLocaleMatch: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  solveCaptchas: 'CAPTCHA solving is not part of this server.',
  integrationId: 'Third-party secret-store integrations are not part of this server.',
  integrations: 'Third-party secret-store integrations are not part of this server.',
  credentials: 'Third-party secret-store integrations are not part of this server.',
  allowedDomains: 'Third-party secret-store integrations are not part of this server.',
  caCertificates: 'Managed certificate stores are not part of this server.',
  emulationOs: 'Fingerprint emulation is not part of this server.',
  emulatedDevice: 'Fingerprint emulation is not part of this server.',
  deviceType: 'Fingerprint emulation is not part of this server.',
  deviceSlot: 'Fingerprint emulation is not part of this server.',
  deviceScaleFactor: 'Fingerprint emulation is not part of this server. Set the viewport from your client instead.',
  screen: 'Fingerprint emulation is not part of this server. Pass --window-size=WIDTH,HEIGHT instead.',
  humanlike: 'Human-like input simulation is not part of this server.',
  blockAdsInclude: 'Custom ad-block lists per request are not supported. Operators can set AD_HOSTS_FILE.',
};

/** Flags the server sets itself, or that would let a caller run programs or pick server paths. */
const RESERVED_FLAGS = [
  '--remote-debugging-port',
  '--remote-debugging-pipe',
  '--remote-debugging-address',
  '--remote-debugging-socket-name',
  '--remote-debugging-targets',
  '--renderer-cmd-prefix',
  '--utility-cmd-prefix',
  '--zygote-cmd-prefix',
  '--gpu-launcher',
  '--ppapi-plugin-launcher',
  '--plugin-launcher',
  '--browser-subprocess-path',
  '--load-extension',
  '--disable-extensions-except',
  '--crash-dumps-dir',
  '--log-file',
  '--log-net-log',
  '--net-log-capture-mode',
  '--ssl-key-log-file',
  '--disk-cache-dir',
  '--diagnostics',
  '--headless',
];

const CDP_LAUNCH_KEYS = new Set([
  'args',
  'defaultViewport',
  'devtools',
  'dumpio',
  'headless',
  'ignoreDefaultArgs',
  'ignoreHTTPSErrors',
  'acceptInsecureCerts',
  'slowMo',
  'stealth',
  'timeout',
  'userDataDir',
  'waitForInitialPage',
]);

const PLAYWRIGHT_LAUNCH_KEYS = new Set([
  'args',
  'chromiumSandbox',
  'devtools',
  'headless',
  'ignoreDefaultArgs',
  'proxy',
  'timeout',
  'firefoxUserPrefs',
  'env',
  'downloadsPath',
  'tracesDir',
]);

const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;
const TRACKING_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** Shape of a saved-profile name. The profile store must accept exactly what `profile=` accepts. */
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeLaunchParam(value: string): Record<string, unknown> {
  const attempts = [value, Buffer.from(value, 'base64').toString('utf8')];
  for (const candidate of attempts) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Try the next encoding.
    }
  }
  throw new BadRequest('Query parameter "launch" must be a JSON object, either URL-encoded or base64-encoded.');
}

function flagName(flag: string): string {
  const equals = flag.indexOf('=');
  return (equals === -1 ? flag : flag.slice(0, equals)).toLowerCase();
}

function checkFlags(flags: unknown, source: string): string[] {
  if (flags === undefined) return [];
  if (!Array.isArray(flags) || !flags.every((flag): flag is string => typeof flag === 'string')) {
    throw new BadRequest(`${source} must be an array of strings.`);
  }
  for (const flag of flags) {
    if (!flag.startsWith('--') || /[\r\n\0]/.test(flag)) {
      throw new BadRequest(`${source} entries must be browser flags starting with "--" (got "${flag.slice(0, 80)}").`);
    }
    const name = flagName(flag);
    if (RESERVED_FLAGS.includes(name)) {
      throw new BadRequest(`The ${name} flag is managed by the server and cannot be set by a request.`);
    }
  }
  return flags;
}

function asBoolean(value: unknown, name: string): boolean {
  if (typeof value === 'boolean') return value;
  throw new BadRequest(`launch.${name} must be a boolean.`);
}

function asNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) return value;
  throw new BadRequest(`${name} must be a number between ${min} and ${max}.`);
}

function parseHeadless(value: unknown): boolean {
  if (value === true || value === 'true' || value === '1' || value === 'new' || value === 'shell' || value === 'old') {
    return true;
  }
  if (value === false || value === 'false' || value === '0') return false;
  throw new BadRequest('headless must be true, false or "shell".');
}

function parseViewport(value: unknown): ViewportOptions | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new BadRequest('launch.defaultViewport must be an object or null.');
  const viewport: ViewportOptions = {
    width: asNumber(value.width, 'launch.defaultViewport.width', 1, 16_384),
    height: asNumber(value.height, 'launch.defaultViewport.height', 1, 16_384),
  };
  if (value.deviceScaleFactor !== undefined) {
    viewport.deviceScaleFactor = asNumber(value.deviceScaleFactor, 'launch.defaultViewport.deviceScaleFactor', 0.1, 10);
  }
  for (const key of ['isMobile', 'isLandscape', 'hasTouch'] as const) {
    if (value[key] !== undefined) viewport[key] = asBoolean(value[key], `defaultViewport.${key}`);
  }
  return viewport;
}

/**
 * Maps a caller-supplied directory onto a path that is guaranteed to sit inside the data
 * directory's `user-data` folder, so a request can never reach another feature's files.
 */
export function resolveUserDataDir(dataDir: string, requested: string): string {
  if (requested.trim() === '' || /[\0\r\n]/.test(requested)) throw new BadRequest('userDataDir is not a valid path.');
  const root = resolve(dataDir, 'user-data');
  const target = isAbsolute(requested) ? resolve(requested) : resolve(root, requested);
  const offset = relative(root, target);
  if (offset === '' || offset.split(/[\\/]/)[0] === '..' || isAbsolute(offset)) {
    throw new BadRequest(`userDataDir must be a name, or a path inside ${root}${sep}.`);
  }
  return target;
}

function parseProxyUrl(value: string, verifyCertificate: boolean): ProxySettings {
  let url: URL;
  try {
    url = new URL(value.includes('://') ? value : `http://${value}`);
  } catch {
    throw new BadRequest('externalProxyServer must be a proxy URL such as http://user:pass@host:8080.');
  }
  const scheme = url.protocol.replace(':', '');
  if (!['http', 'https', 'socks4', 'socks5'].includes(scheme)) {
    throw new BadRequest('externalProxyServer must use http, https, socks4 or socks5.');
  }
  if (url.hostname === '') throw new BadRequest('externalProxyServer has no host.');
  const username = url.username ? decodeURIComponent(url.username) : null;
  const password = url.password ? decodeURIComponent(url.password) : null;
  if ((username !== null || password !== null) && scheme.startsWith('socks')) {
    throw new BadRequest('SOCKS proxies with a username or password are not supported by the browser.');
  }
  const port = url.port || (scheme === 'https' ? '443' : scheme === 'http' ? '80' : '1080');
  return { server: `${scheme}://${url.hostname}:${port}`, username, password, bypass: null, verifyCertificate };
}

export function toUpstreamProxy(proxy: ProxySettings): UpstreamProxy | null {
  const url = new URL(proxy.server);
  const protocol = url.protocol.replace(':', '');
  if (protocol !== 'http' && protocol !== 'https') return null;
  return {
    protocol,
    host: url.hostname,
    port: Number(url.port),
    username: proxy.username,
    password: proxy.password,
    verifyCertificate: proxy.verifyCertificate,
  };
}

function parseTimezone(value: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new BadRequest(`timezone "${value.slice(0, 64)}" is not a known IANA time zone.`);
  }
}

/**
 * The only place that interprets launch-related query parameters. Individual query parameters win
 * over the same key inside `launch`. Anything unknown is refused rather than ignored.
 */
export function parseLaunchQuery(query: URLSearchParams, context: LaunchQueryContext): LaunchOptions {
  const allowed = new Set<string>([...LAUNCH_QUERY_PARAMS, ...(context.extraParams ?? [])]);
  const flagArgs: string[] = [];

  for (const name of new Set(query.keys())) {
    if (name.startsWith('--')) {
      const value = query.get(name) ?? '';
      flagArgs.push(value === '' ? name : `${name}=${value}`);
      continue;
    }
    const reason = UNSUPPORTED_PARAMS[name];
    if (reason) throw new BadRequest(`Query parameter "${name}" is not supported. ${reason}`);
    if (!allowed.has(name)) throw new BadRequest(`Unknown query parameter "${name}".`);
  }

  const launchParam = query.get('launch');
  const launch = launchParam === null ? {} : decodeLaunchParam(launchParam);
  const knownKeys = context.protocol === 'cdp' ? CDP_LAUNCH_KEYS : PLAYWRIGHT_LAUNCH_KEYS;
  for (const key of Object.keys(launch)) {
    if (!knownKeys.has(key)) throw new BadRequest(`Unknown launch option "${key}".`);
  }
  for (const key of ['env', 'downloadsPath', 'tracesDir']) {
    if (launch[key] !== undefined) {
      throw new BadRequest(`launch.${key} is not accepted: requests may not set server environment or paths.`);
    }
  }

  const args = [...checkFlags(launch.args, 'launch.args'), ...checkFlags(flagArgs, 'Flag parameters')];

  let userDataDir: string | null = null;
  const remainingArgs: string[] = [];
  for (const flag of args) {
    if (flagName(flag) === '--user-data-dir') {
      userDataDir = resolveUserDataDir(context.dataDir, flag.slice(flag.indexOf('=') + 1));
    } else {
      remainingArgs.push(flag);
    }
  }
  if (launch.userDataDir !== undefined) {
    if (typeof launch.userDataDir !== 'string') throw new BadRequest('launch.userDataDir must be a string.');
    userDataDir = resolveUserDataDir(context.dataDir, launch.userDataDir);
  }
  if (userDataDir !== null && context.protocol === 'playwright') {
    throw new BadRequest('A user data directory cannot be used on Playwright routes.');
  }

  let ignoreDefaultArgs: boolean | string[] = false;
  if (launch.ignoreDefaultArgs !== undefined) {
    const value = launch.ignoreDefaultArgs;
    if (typeof value === 'boolean') ignoreDefaultArgs = value;
    else if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) {
      ignoreDefaultArgs = value;
    } else {
      throw new BadRequest('launch.ignoreDefaultArgs must be a boolean or an array of strings.');
    }
  }

  const devtools = launch.devtools === undefined ? false : asBoolean(launch.devtools, 'devtools');
  let headless = launch.headless === undefined ? !devtools : parseHeadless(launch.headless);
  const headlessParam = query.get('headless');
  if (headlessParam !== null) headless = parseHeadless(headlessParam.trim() === '' ? 'true' : headlessParam.trim());

  let stealth = context.stealthByDefault ?? false;
  if (launch.stealth !== undefined) stealth = asBoolean(launch.stealth, 'stealth');
  stealth = boolParam(query, 'stealth') ?? stealth;
  if (stealth && context.protocol === 'playwright') {
    throw new BadRequest('stealth is only available on CDP routes.');
  }

  let acceptInsecureCerts = false;
  for (const key of ['ignoreHTTPSErrors', 'acceptInsecureCerts']) {
    if (launch[key] !== undefined) acceptInsecureCerts = asBoolean(launch[key], key) || acceptInsecureCerts;
  }
  acceptInsecureCerts = boolParam(query, 'acceptInsecureCerts') ?? acceptInsecureCerts;

  for (const key of ['dumpio', 'waitForInitialPage']) {
    if (launch[key] !== undefined) asBoolean(launch[key], key);
  }

  const verifyCertificate = boolParam(query, 'verifyUpstreamCertificate') ?? true;
  let proxy: ProxySettings | null = null;
  if (launch.proxy !== undefined) {
    const value = launch.proxy;
    if (!isRecord(value) || typeof value.server !== 'string') {
      throw new BadRequest('launch.proxy must be an object with a "server" string.');
    }
    proxy = parseProxyUrl(value.server, verifyCertificate);
    for (const key of ['username', 'password', 'bypass'] as const) {
      const field = value[key];
      if (field === undefined) continue;
      if (typeof field !== 'string') throw new BadRequest(`launch.proxy.${key} must be a string.`);
      proxy[key] = field;
    }
  }
  const proxyParam = query.get('externalProxyServer');
  if (proxyParam !== null) proxy = parseProxyUrl(proxyParam, verifyCertificate);
  if (proxy && remainingArgs.some((flag) => flagName(flag) === '--proxy-server')) {
    throw new BadRequest('Set the proxy either with externalProxyServer or with --proxy-server, not both.');
  }

  const timezoneParam = query.get('timezone');
  const timezone = timezoneParam === null ? null : parseTimezone(timezoneParam);
  if (timezone !== null && context.protocol === 'playwright') {
    throw new BadRequest('timezone is only available on CDP routes; set timezoneId on the Playwright context instead.');
  }

  const trackingId = query.get('trackingId');
  if (trackingId !== null && (!TRACKING_ID.test(trackingId) || trackingId === 'all')) {
    throw new BadRequest('trackingId must be 1-32 letters, digits, "-" or "_", and may not be "all".');
  }

  const profile = query.get('profile');
  if (profile !== null && !PROFILE_NAME.test(profile)) {
    throw new BadRequest('profile must be 1-64 characters: letters, digits, ".", "-" or "_".');
  }

  let firefoxUserPrefs: Record<string, string | number | boolean> | null = null;
  if (launch.firefoxUserPrefs !== undefined) {
    const prefs = launch.firefoxUserPrefs;
    if (context.kind !== 'firefox') throw new BadRequest('launch.firefoxUserPrefs only applies to Firefox.');
    if (
      !isRecord(prefs) ||
      !Object.values(prefs).every((value) => ['string', 'number', 'boolean'].includes(typeof value))
    ) {
      throw new BadRequest('launch.firefoxUserPrefs must map names to strings, numbers or booleans.');
    }
    firefoxUserPrefs = prefs as Record<string, string | number | boolean>;
  }

  return {
    kind: context.kind,
    protocol: context.protocol,
    headless,
    stealth,
    blockAds: boolParam(query, 'blockAds') ?? false,
    args: remainingArgs,
    ignoreDefaultArgs,
    userDataDir,
    proxy,
    timezone,
    acceptInsecureCerts,
    devtools,
    slowMo: launch.slowMo === undefined ? 0 : asNumber(launch.slowMo, 'launch.slowMo', 0, 60_000),
    defaultViewport: launch.defaultViewport === undefined ? undefined : parseViewport(launch.defaultViewport),
    launchTimeoutMs:
      launch.timeout === undefined
        ? DEFAULT_LAUNCH_TIMEOUT_MS
        : asNumber(launch.timeout, 'launch.timeout', 1000, 180_000),
    record: boolParam(query, 'record') ?? false,
    replay: boolParam(query, 'replay') ?? false,
    trackingId,
    profile,
    chromiumSandbox: launch.chromiumSandbox === undefined ? null : asBoolean(launch.chromiumSandbox, 'chromiumSandbox'),
    firefoxUserPrefs,
  };
}

/** Options for work the server starts on its own behalf, with no request query to read. */
export function defaultLaunchOptions(kind: BrowserKind, protocol: BrowserProtocol = 'cdp'): LaunchOptions {
  return parseLaunchQuery(new URLSearchParams(), { kind, protocol, dataDir: '.' });
}

/** A copy that is safe to show in listings: proxy credentials are removed. */
export function describeLaunchOptions(options: LaunchOptions): Record<string, unknown> {
  return {
    headless: options.headless,
    stealth: options.stealth,
    blockAds: options.blockAds,
    args: options.args,
    ignoreDefaultArgs: options.ignoreDefaultArgs,
    proxy: options.proxy ? { server: options.proxy.server, authenticated: options.proxy.username !== null } : null,
    timezone: options.timezone,
    acceptInsecureCerts: options.acceptInsecureCerts,
    record: options.record,
    replay: options.replay,
    profile: options.profile,
  };
}
