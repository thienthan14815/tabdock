export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export type LogFormat = 'plain' | 'json';
export type LogFields = Record<string, unknown>;

export interface Logger {
  trace(message: string, fields?: LogFields): void;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  fatal(message: string, fields?: LogFields): void;
  child(scope: string): Logger;
}

export interface LoggerOptions {
  level: LogLevel;
  format: LogFormat;
  write?: (line: string) => void;
}

const SECRET_QUERY = /([?&](?:token|password|auth)=)[^&\s"']+/gi;

export function redactSecrets(text: string): string {
  return text.replace(SECRET_QUERY, '$1<redacted>');
}

function renderValue(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(options: LoggerOptions, scope = 'tabdock'): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level);
  const write = options.write ?? ((line: string) => void process.stderr.write(`${line}\n`));

  const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LOG_LEVELS.indexOf(level) < threshold || options.level === 'silent') return;
    const time = new Date().toISOString();
    if (options.format === 'json') {
      const record: Record<string, unknown> = { time, level, scope, message: redactSecrets(message) };
      for (const [key, value] of Object.entries(fields ?? {})) {
        record[key] = value instanceof Error ? redactSecrets(value.message) : value;
      }
      write(redactSecrets(JSON.stringify(record)));
      return;
    }
    const extra = Object.entries(fields ?? {})
      .map(([key, value]) => `${key}=${renderValue(value)}`)
      .join(' ');
    write(redactSecrets(`${time} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${extra ? ` ${extra}` : ''}`));
  };

  return {
    trace: (message, fields) => emit('trace', message, fields),
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    fatal: (message, fields) => emit('fatal', message, fields),
    child: (childScope) => createLogger(options, `${scope}:${childScope}`),
  };
}
