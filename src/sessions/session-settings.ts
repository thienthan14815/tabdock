import { parseLaunchQuery, type LaunchOptions, type ViewportOptions } from '../browsers/launch-options.ts';
import { MAX_KEEP_ALIVE_MS } from '../browsers/manager.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest } from '../errors.ts';

/** Ninety days: the longest retention the interface this server mirrors documents for stored session data. */
export const MAX_SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const MAX_ARGS = 100;
const MAX_ARG_LENGTH = 2048;
const MAX_LABEL_LENGTH = 128;

const NO_PROXY_NETWORK = 'There is no built-in proxy network.';
const EXTERNAL_PROXY_HINT =
  'To use your own proxy send { "type": "external", "server": "http://host:port", "username": "...", "password": "..." }.';
const NO_SECRET_STORE = 'Third-party secret-store integrations are not part of this server.';
const NO_FINGERPRINTS = 'Fingerprint emulation is not part of this server.';

/** Fields that clients of the mirrored interface may send but that need services this server does not have. */
const UNSUPPORTED_SESSION_FIELDS: Record<string, string> = {
  url: 'Open the page from your client after connecting instead.',
  blockAdsInclude: 'Custom ad-block lists per session are not supported. Operators can set AD_HOSTS_FILE.',
  caCertificates: 'Managed certificate stores are not part of this server.',
  emulationOs: NO_FINGERPRINTS,
  emulatedDevice: NO_FINGERPRINTS,
  extensions: 'Stored browser extensions are not part of this server.',
  integrationId: NO_SECRET_STORE,
  credentials: NO_SECRET_STORE,
  allowedDomains: NO_SECRET_STORE,
  credentialOrigins: NO_SECRET_STORE,
  navigationAllowedDomains: 'Navigation allow-lists are not part of this server.',
  navigationIncludeSubdomains: 'Navigation allow-lists are not part of this server.',
};

const BUILT_IN_PROXY_FIELDS = ['sticky', 'country', 'city', 'state', 'preset'] as const;

export interface SessionProxy {
  server: string;
  username: string | null;
  password: string | null;
}

/** How a session's browser is started. Fixed when the session is created. */
export interface SessionLaunchSettings {
  browser: 'chromium' | 'chrome';
  stealth: boolean;
  /** `null` leaves the choice to the server's default. */
  headless: boolean | null;
  blockAds: boolean;
  args: string[];
  defaultViewport: ViewportOptions | null;
  proxy: SessionProxy | null;
}

export interface SessionSettings {
  ttl: number;
  processKeepAlive: number;
  label: string | null;
  /** Saved login profile to load the first time the session's browser starts. */
  profile: string | null;
  launch: SessionLaunchSettings;
}

interface ProxyBody {
  type?: string;
  server?: string;
  username?: string;
  password?: string;
  [key: string]: unknown;
}

export interface LaunchFields {
  stealth?: boolean;
  blockAds?: boolean;
  headless?: boolean;
  defaultViewport?: ViewportOptions;
  args?: string[];
  browser?: 'chromium' | 'chrome' | 'stealth';
  proxy?: ProxyBody | null;
}

interface SessionBody extends LaunchFields {
  ttl: number;
  processKeepAlive?: number;
  profile?: string;
  label?: string;
  replay?: boolean;
  [key: string]: unknown;
}

const unsupported = (reason: string): JsonSchema => ({ description: `Not supported; answers 400. ${reason}` });

export const ARGS_SCHEMA: JsonSchema = {
  type: 'array',
  maxItems: MAX_ARGS,
  items: { type: 'string', maxLength: MAX_ARG_LENGTH },
  description: 'Extra browser flags, each starting with "--". Flags the server manages itself are refused.',
};

export const BROWSER_SCHEMA: JsonSchema = {
  enum: ['chromium', 'chrome', 'stealth'],
  description: 'Browser to start. "stealth" is Chromium with the stealth option on.',
};

export const SESSION_BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ttl'],
  properties: {
    ttl: {
      type: 'number',
      exclusiveMinimum: 0,
      maximum: MAX_SESSION_TTL_MS,
      description: 'Lifetime of the session in milliseconds. The session and its data are deleted when it passes.',
    },
    processKeepAlive: {
      type: 'number',
      minimum: 0,
      // The browser manager never idles a process for longer, so a longer request could not be honoured.
      maximum: MAX_KEEP_ALIVE_MS,
      description:
        'Milliseconds the browser process keeps running after its client disconnects. 0 closes it at once; the next client then gets a new process on the same stored data.',
    },
    stealth: { type: 'boolean', description: 'Hide the automation flag and the headless marker.' },
    blockAds: { type: 'boolean', description: 'Block requests to known advertising hosts.' },
    headless: { type: 'boolean', description: 'Run without a window. Defaults to the server default (true).' },
    defaultViewport: {
      type: 'object',
      additionalProperties: false,
      required: ['width', 'height'],
      properties: {
        width: { type: 'number' },
        height: { type: 'number' },
        deviceScaleFactor: { type: 'number' },
        isMobile: { type: 'boolean' },
        isLandscape: { type: 'boolean' },
        hasTouch: { type: 'boolean' },
      },
      description: 'Viewport for pages the server drives itself in this session.',
    },
    args: ARGS_SCHEMA,
    browser: BROWSER_SCHEMA,
    proxy: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: {
        type: { type: 'string', description: 'Must be "external".' },
        server: { type: 'string', maxLength: 2048, description: 'Proxy URL, for example http://proxy.example:8080.' },
        username: { type: 'string', maxLength: 1024 },
        password: { type: 'string', maxLength: 1024 },
        ...Object.fromEntries(BUILT_IN_PROXY_FIELDS.map((name) => [name, unsupported(NO_PROXY_NETWORK)])),
      },
      description: 'Your own proxy for the session. Only type "external" exists on this server.',
    },
    profile: { type: 'string', description: 'Saved login profile to load when the browser first starts.' },
    label: { type: 'string', maxLength: MAX_LABEL_LENGTH, description: 'Free text stored with the session.' },
    replay: { type: 'boolean', description: 'Only false is accepted: session replay is not part of this server.' },
    ...Object.fromEntries(
      Object.entries(UNSUPPORTED_SESSION_FIELDS).map(([name, reason]) => [name, unsupported(reason)]),
    ),
  },
};

const validateSessionBody = compileValidator<SessionBody>(SESSION_BODY_SCHEMA);

/** Answers 400, naming the reason, for the first field present that this server cannot honour. */
export function refuseUnsupported(body: Record<string, unknown>, reasons: Record<string, string>): void {
  for (const [name, reason] of Object.entries(reasons)) {
    if (body[name] !== undefined) throw new BadRequest(`"${name}" is not supported. ${reason}`);
  }
}

function readProxy(proxy: ProxyBody | null | undefined): SessionProxy | null {
  if (proxy === undefined || proxy === null) return null;
  if (proxy.type !== 'external') {
    throw new BadRequest(`proxy.type must be "external". ${NO_PROXY_NETWORK} ${EXTERNAL_PROXY_HINT}`);
  }
  for (const name of BUILT_IN_PROXY_FIELDS) {
    if (proxy[name] !== undefined) throw new BadRequest(`proxy.${name} is not supported. ${NO_PROXY_NETWORK}`);
  }
  const server = proxy.server?.trim() ?? '';
  if (server === '') throw new BadRequest('proxy.server is required for an external proxy.');
  let url: URL;
  try {
    url = new URL(server.includes('://') ? server : `http://${server}`);
  } catch {
    throw new BadRequest('proxy.server must be a proxy URL such as http://host:8080.');
  }
  const inUrl = url.username !== '' || url.password !== '';
  if (inUrl && (proxy.username !== undefined || proxy.password !== undefined)) {
    throw new BadRequest(
      'Give the proxy credentials either inside proxy.server or as proxy.username and proxy.password, not both.',
    );
  }
  return { server, username: proxy.username ?? null, password: proxy.password ?? null };
}

/** Reads the launch-related fields shared by session creation and profile login sessions. */
export function readLaunchFields(body: LaunchFields): SessionLaunchSettings {
  if (body.browser === 'stealth' && body.stealth === true) {
    throw new BadRequest('browser "stealth" already turns stealth on; leave the "stealth" field out.');
  }
  const args = body.args ?? [];
  if (args.some((flag) => flag.split('=')[0]?.toLowerCase() === '--user-data-dir')) {
    throw new BadRequest('--user-data-dir cannot be set: every session has its own data directory.');
  }
  return {
    browser: body.browser === 'chrome' ? 'chrome' : 'chromium',
    stealth: body.browser === 'stealth' || body.stealth === true,
    headless: body.headless ?? null,
    blockAds: body.blockAds === true,
    args,
    defaultViewport: body.defaultViewport ?? null,
    proxy: readProxy(body.proxy),
  };
}

export function readSessionBody(value: unknown): SessionSettings {
  const body = validateSessionBody(value);
  refuseUnsupported(body, UNSUPPORTED_SESSION_FIELDS);
  if (body.replay === true)
    throw new BadRequest('"replay" is not supported. Session replay is not part of this server.');
  const processKeepAlive = body.processKeepAlive ?? 0;
  if (processKeepAlive > body.ttl) throw new BadRequest('processKeepAlive cannot be longer than ttl.');
  return {
    ttl: body.ttl,
    processKeepAlive,
    label: body.label ?? null,
    profile: body.profile ?? null,
    launch: readLaunchFields(body),
  };
}

function proxyUrl(proxy: SessionProxy): string {
  const url = new URL(proxy.server.includes('://') ? proxy.server : `http://${proxy.server}`);
  if (proxy.username !== null) url.username = proxy.username;
  if (proxy.password !== null) url.password = proxy.password;
  return url.toString();
}

/** The launch parser words its errors for query parameters; a body carries the same facts under other names. */
function inBodyTerms(error: unknown): unknown {
  if (!(error instanceof BadRequest)) return error;
  return new BadRequest(
    error.message.replaceAll('externalProxyServer', 'proxy.server').replace(/\blaunch\.(?=[a-z])/gi, ''),
  );
}

/**
 * Turns stored session settings into launch options. The settings are fed through the launch
 * parser, so flags, viewport and proxy pass the same checks as on every other route. The data
 * directory is always the one the server chose for the session.
 */
export function buildLaunchOptions(
  settings: SessionLaunchSettings,
  target: { dataDir: string; userDataDir: string; profile: string | null },
): LaunchOptions {
  const query = new URLSearchParams();
  const launch: Record<string, unknown> = {};
  if (settings.args.length > 0) launch.args = settings.args;
  if (settings.defaultViewport) launch.defaultViewport = settings.defaultViewport;
  if (Object.keys(launch).length > 0) query.set('launch', JSON.stringify(launch));
  if (settings.headless !== null) query.set('headless', String(settings.headless));
  if (settings.stealth) query.set('stealth', 'true');
  if (settings.blockAds) query.set('blockAds', 'true');
  if (settings.proxy) query.set('externalProxyServer', proxyUrl(settings.proxy));
  if (target.profile !== null) query.set('profile', target.profile);
  try {
    const options = parseLaunchQuery(query, { kind: settings.browser, protocol: 'cdp', dataDir: target.dataDir });
    return { ...options, userDataDir: target.userDataDir };
  } catch (error) {
    throw inBodyTerms(error);
  }
}
