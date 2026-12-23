import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LOG_LEVELS, type LogFormat, type LogLevel } from './logger.ts';

export interface CorsConfig {
  enabled: boolean;
  allowOrigin: string;
  allowMethods: string;
  allowHeaders: string;
  maxAgeSeconds: number;
}

export interface AlertUrls {
  queue: string | null;
  reject: string | null;
  timeout: string | null;
  error: string | null;
  failedHealth: string | null;
}

export interface ExecutableOverrides {
  chromium: string | null;
  chrome: string | null;
  edge: string | null;
  firefox: string | null;
  webkit: string | null;
  ffmpeg: string | null;
}

export interface OptionalProviders {
  searchProviderUrl: string | null;
  /** `anthropic` when a language model is configured, otherwise null. */
  llmProvider: 'anthropic' | null;
  /** Null lets the provider's SDK look for credentials in its own environment variables. */
  llmApiKey: string | null;
  /** Null means the provider module's default model. */
  llmModel: string | null;
  /** Alternative API endpoint, for example a gateway. */
  llmBaseUrl: string | null;
  /** Let the provider retry a request the model declined on a substitute model. */
  llmRefusalFallback: boolean;
}

export interface Config {
  host: string;
  port: number;
  token: string | null;
  concurrent: number;
  queued: number;
  /** Session time limit in milliseconds; -1 disables it. */
  timeoutMs: number;
  healthCheck: boolean;
  maxCpuPercent: number;
  maxMemoryPercent: number;
  cors: CorsConfig;
  allowGet: boolean;
  allowFileProtocol: boolean;
  blocklistDisabled: boolean;
  external: URL | null;
  dataDir: string;
  downloadDir: string;
  metricsJsonPath: string | null;
  alerts: AlertUrls;
  maxPayloadBytes: number;
  heartbeatIntervalMs: number;
  enableDebugger: boolean;
  logLevel: LogLevel;
  logFormat: LogFormat;
  executables: ExecutableOverrides;
  defaultLaunchArgs: string[];
  adHostsFile: string | null;
  providers: OptionalProviders;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];

  const raw = (...names: string[]): { name: string; value: string } | null => {
    for (const name of names) {
      const value = env[name];
      if (value !== undefined && value.trim() !== '') return { name, value: value.trim() };
    }
    return null;
  };

  const text = (names: string[], fallback: string | null): string | null => raw(...names)?.value ?? fallback;

  const bool = (names: string[], fallback: boolean): boolean => {
    const entry = raw(...names);
    if (!entry) return fallback;
    const value = entry.value.toLowerCase();
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    problems.push(`${entry.name} must be "true" or "false" (got "${entry.value}")`);
    return fallback;
  };

  const integer = (names: string[], fallback: number, min: number, max: number): number => {
    const entry = raw(...names);
    if (!entry) return fallback;
    const value = Number(entry.value);
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${entry.name} must be an integer between ${min} and ${max} (got "${entry.value}")`);
      return fallback;
    }
    return value;
  };

  const httpUrl = (names: string[]): string | null => {
    const entry = raw(...names);
    if (!entry) return null;
    try {
      const parsed = new URL(entry.value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported protocol');
      return parsed.toString();
    } catch {
      problems.push(`${entry.name} must be an http(s) URL`);
      return null;
    }
  };

  let token = text(['TOKEN'], null);
  const tokenFile = raw('TOKEN_FILE');
  if (tokenFile) {
    if (token !== null) {
      problems.push('Set only one of TOKEN and TOKEN_FILE');
    } else {
      try {
        token = readFileSync(tokenFile.value, 'utf8').trim() || null;
        if (token === null) problems.push('TOKEN_FILE is empty');
      } catch {
        problems.push(`TOKEN_FILE could not be read: ${tokenFile.value}`);
      }
    }
  }

  const timeoutMs = integer(['TIMEOUT'], 30_000, -1, 24 * 60 * 60 * 1000);
  if (timeoutMs === 0) problems.push('TIMEOUT must be a positive number of milliseconds, or -1 to disable it');

  const logLevelRaw = (text(['LOG_LEVEL'], 'info') ?? 'info').toLowerCase();
  const logLevel = (LOG_LEVELS as readonly string[]).includes(logLevelRaw) ? (logLevelRaw as LogLevel) : null;
  if (!logLevel) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  const logFormatRaw = (text(['LOG_FORMAT'], 'plain') ?? 'plain').toLowerCase();
  if (logFormatRaw !== 'plain' && logFormatRaw !== 'json') problems.push('LOG_FORMAT must be "plain" or "json"');

  const externalRaw = httpUrl(['EXTERNAL', 'PROXY_URL']);

  let defaultLaunchArgs: string[] = [];
  const argsEntry = raw('DEFAULT_LAUNCH_ARGS');
  if (argsEntry) {
    try {
      const parsed: unknown = JSON.parse(argsEntry.value);
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string' && item.startsWith('--'))) {
        throw new Error('not an array of flags');
      }
      defaultLaunchArgs = parsed as string[];
    } catch {
      problems.push('DEFAULT_LAUNCH_ARGS must be a JSON array of strings that each start with "--"');
    }
  }

  const llmApiKey = text(['LLM_API_KEY'], null);
  const llmProviderRaw = text(['LLM_PROVIDER'], null)?.toLowerCase() ?? null;
  if (llmProviderRaw !== null && llmProviderRaw !== 'anthropic') {
    problems.push('LLM_PROVIDER must be "anthropic", the only provider this version supports');
  }
  // A key on its own is enough to turn the provider on.
  const llmProvider = llmProviderRaw === 'anthropic' || llmApiKey !== null ? ('anthropic' as const) : null;

  const dataDir = resolve(text(['DATA_DIR'], join(tmpdir(), 'tabdock-data')) ?? '');
  const downloadDir = resolve(text(['DOWNLOAD_DIR'], join(tmpdir(), 'tabdock-downloads')) ?? '');
  const metricsPath = text(['METRICS_JSON_PATH'], null);

  const config: Config = {
    host: text(['HOST'], '0.0.0.0') ?? '0.0.0.0',
    port: integer(['PORT'], 3000, 0, 65_535),
    token,
    concurrent: integer(['CONCURRENT', 'MAX_CONCURRENT_SESSIONS'], 10, 1, 10_000),
    queued: integer(['QUEUED', 'QUEUE_LENGTH'], 10, 0, 100_000),
    timeoutMs,
    healthCheck: bool(['HEALTH', 'PRE_REQUEST_HEALTH_CHECK'], false),
    maxCpuPercent: integer(['MAX_CPU_PERCENT'], 99, 1, 100),
    maxMemoryPercent: integer(['MAX_MEMORY_PERCENT'], 99, 1, 100),
    cors: {
      enabled: bool(['CORS', 'ENABLE_CORS'], false),
      allowOrigin: text(['CORS_ALLOW_ORIGIN'], '*') ?? '*',
      allowMethods: text(['CORS_ALLOW_METHODS'], 'OPTIONS, POST, GET') ?? 'OPTIONS, POST, GET',
      allowHeaders: text(['CORS_ALLOW_HEADERS'], '*') ?? '*',
      maxAgeSeconds: integer(['CORS_MAX_AGE'], 2_592_000, 0, 31_536_000),
    },
    allowGet: bool(['ALLOW_GET'], false),
    allowFileProtocol: bool(['ALLOW_FILE_PROTOCOL'], false),
    blocklistDisabled: bool(['DISABLE_BLOCKLIST'], false),
    external: externalRaw ? new URL(externalRaw) : null,
    dataDir,
    downloadDir,
    metricsJsonPath: metricsPath ? resolve(metricsPath) : null,
    alerts: {
      queue: httpUrl(['QUEUE_ALERT_URL']),
      reject: httpUrl(['REJECT_ALERT_URL']),
      timeout: httpUrl(['TIMEOUT_ALERT_URL']),
      error: httpUrl(['ERROR_ALERT_URL']),
      failedHealth: httpUrl(['FAILED_HEALTH_URL']),
    },
    maxPayloadBytes: integer(['MAX_PAYLOAD_SIZE'], 32 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
    heartbeatIntervalMs: integer(['HEARTBEAT_INTERVAL'], 30_000, 1000, 600_000),
    enableDebugger: bool(['ENABLE_DEBUGGER'], true),
    logLevel: logLevel ?? 'info',
    logFormat: logFormatRaw === 'json' ? 'json' : 'plain',
    executables: {
      chromium: text(['CHROMIUM_PATH'], null),
      chrome: text(['CHROME_PATH'], null),
      edge: text(['EDGE_PATH'], null),
      firefox: text(['FIREFOX_PATH'], null),
      webkit: text(['WEBKIT_PATH'], null),
      ffmpeg: text(['FFMPEG_PATH'], null),
    },
    defaultLaunchArgs,
    adHostsFile: text(['AD_HOSTS_FILE'], null),
    providers: {
      searchProviderUrl: httpUrl(['SEARCH_PROVIDER_URL']),
      llmProvider,
      llmApiKey,
      llmModel: text(['LLM_MODEL'], null),
      llmBaseUrl: httpUrl(['LLM_BASE_URL']),
      llmRefusalFallback: bool(['LLM_REFUSAL_FALLBACK'], true),
    },
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
