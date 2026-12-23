import type { ManagedBrowser } from '../browsers/manager.ts';
import type { AppServices } from '../core/services.ts';

/** Command prefixes clients may use. The second exists for clients written against the older name. */
export const EXTENSION_DOMAINS = ['Tabdock', 'Browserless'] as const;
export type ExtensionDomain = (typeof EXTENSION_DOMAINS)[number];

export interface ExtensionConnection {
  /** Unique per client connection. */
  readonly id: string;
  /** Public base URLs of the server as this client reached it, without a trailing slash. */
  readonly httpBase: string;
  readonly wsBase: string;
  /** Per-connection scratch space for feature modules, keyed by module-owned symbols. */
  readonly state: Map<symbol, unknown>;
  onClose(listener: () => void): void;
}

export interface ExtensionContext {
  readonly services: AppServices;
  readonly browser: ManagedBrowser;
  readonly connection: ExtensionConnection;
  /** Parameters exactly as the client sent them; handlers must validate. */
  readonly params: Record<string, unknown>;
  /** The client's protocol session for the page it called from, or null for a browser-level call. */
  readonly sessionId: string | null;
  /** Sends a protocol command over the client's own connection. The reply never reaches the client. */
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string | null,
  ): Promise<T>;
  /** Sends an event to the client. `name` has no domain prefix. */
  emit(name: string, params: Record<string, unknown>, sessionId?: string | null): void;
  /** Target id of the page the command was called from. Rejects for browser-level calls. */
  targetId(): Promise<string>;
}

/** Returns the `result` object for the client. Throw `ExtensionError` to answer with a protocol error. */
export type ExtensionHandler = (context: ExtensionContext) => Promise<Record<string, unknown>>;

export class ExtensionError extends Error {
  readonly code: number;

  constructor(message: string, code = -32000) {
    super(message);
    this.name = 'ExtensionError';
    this.code = code;
  }
}

export class ExtensionRegistry {
  readonly #handlers = new Map<string, ExtensionHandler>();

  /** `name` is the command without its domain, e.g. `reconnect`. */
  register(name: string, handler: ExtensionHandler): void {
    if (this.#handlers.has(name)) throw new Error(`Duplicate protocol extension: ${name}`);
    this.#handlers.set(name, handler);
  }

  get(name: string): ExtensionHandler | null {
    return this.#handlers.get(name) ?? null;
  }

  names(): string[] {
    return [...this.#handlers.keys()].sort();
  }
}

/** Splits `Tabdock.reconnect` into its domain and command, or returns null for ordinary methods. */
export function parseExtensionMethod(method: unknown): { domain: ExtensionDomain; name: string } | null {
  if (typeof method !== 'string') return null;
  for (const domain of EXTENSION_DOMAINS) {
    if (method.startsWith(`${domain}.`)) return { domain, name: method.slice(domain.length + 1) };
  }
  return null;
}
