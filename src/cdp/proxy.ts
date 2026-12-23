import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { ManagedBrowser } from '../browsers/manager.ts';
import type { WsContext } from '../core/router.ts';
import { CdpError } from './client.ts';
import {
  EXTENSION_DOMAINS,
  ExtensionError,
  parseExtensionMethod,
  type ExtensionConnection,
  type ExtensionContext,
  type ExtensionDomain,
} from './extensions.ts';
import { openUpstream, pipeSockets } from './pipe.ts';

export interface CdpSessionOptions {
  ctx: WsContext;
  browser: ManagedBrowser;
  /** Loopback endpoint to attach to; defaults to the browser-level endpoint. */
  upstreamUrl?: string;
}

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const INTERNAL_REPLY_PREFIX = Buffer.from('{"id":-');
const EXTENSION_MARKERS = EXTENSION_DOMAINS.map((domain) => Buffer.from(`"${domain}.`));
const INTERNAL_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Connects a client to a browser's DevTools endpoint. Frames pass through untouched; the only ones
 * decoded are those that mention an extension domain, and the replies to commands this proxy sent
 * itself, which use negative ids so they can never collide with the client's.
 */
export async function runCdpSession(options: CdpSessionOptions): Promise<void> {
  const { ctx, browser } = options;
  const { services } = ctx;
  const logger = services.logger.child('cdp');

  const upstream = await openUpstream(options.upstreamUrl ?? browser.wsEndpoint);
  let client: WebSocket;
  try {
    client = await ctx.accept();
  } catch (error) {
    upstream.terminate();
    throw error;
  }

  const pending = new Map<number, PendingCommand>();
  const closeListeners = new Set<() => void>();
  const bases = services.publicBase(ctx.req);
  let nextInternalId = -1;
  let eventDomain: ExtensionDomain | null = null;
  let closed = false;

  const connection: ExtensionConnection = {
    id: randomUUID(),
    httpBase: bases.http,
    wsBase: bases.ws,
    state: new Map(),
    onClose: (listener) => {
      if (closed) listener();
      else closeListeners.add(listener);
    },
  };

  const toClient = (message: Record<string, unknown>): void => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message), () => undefined);
  };

  const sendInternal = <T>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId: string | null = null,
  ): Promise<T> => {
    if (upstream.readyState !== WebSocket.OPEN)
      return Promise.reject(new CdpError(-32000, 'The browser connection is closed.'));
    const id = nextInternalId--;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CdpError(-32000, `${method} timed out.`));
      }, INTERNAL_TIMEOUT_MS);
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      const message: Record<string, unknown> = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      upstream.send(JSON.stringify(message), () => undefined);
    });
  };

  const emit = (name: string, params: Record<string, unknown>, sessionId: string | null = null): void => {
    const message: Record<string, unknown> = { method: `${eventDomain ?? EXTENSION_DOMAINS[0]}.${name}`, params };
    if (sessionId) message.sessionId = sessionId;
    toClient(message);
  };

  const runExtension = async (
    message: Record<string, unknown>,
    domain: ExtensionDomain,
    name: string,
  ): Promise<void> => {
    const id = message.id;
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : null;
    const reply = (body: Record<string, unknown>): void =>
      toClient({ id, ...body, ...(sessionId ? { sessionId } : {}) });

    eventDomain = domain;
    const handler = services.extensions.get(name);
    if (!handler) {
      reply({ error: { code: -32601, message: `'${domain}.${name}' wasn't found` } });
      return;
    }

    const context: ExtensionContext = {
      services,
      browser,
      connection,
      params: isRecord(message.params) ? message.params : {},
      sessionId,
      send: (method, params, targetSession) =>
        sendInternal(method, params, targetSession === undefined ? sessionId : targetSession),
      emit: (eventName, params, targetSession) =>
        emit(eventName, params, targetSession === undefined ? sessionId : targetSession),
      targetId: async () => {
        const info = await sendInternal<{ targetInfo?: { targetId?: string; type?: string } }>(
          'Target.getTargetInfo',
          {},
          sessionId,
        );
        if (info.targetInfo?.type !== 'page' || typeof info.targetInfo.targetId !== 'string') {
          throw new ExtensionError('This command must be sent on a page session.');
        }
        return info.targetInfo.targetId;
      },
    };

    try {
      reply({ result: await handler(context) });
    } catch (error) {
      if (error instanceof ExtensionError || error instanceof CdpError) {
        reply({ error: { code: error.code, message: error.message } });
      } else {
        logger.error('Protocol extension failed', { command: name, error });
        reply({ error: { code: -32603, message: 'Internal error' } });
      }
    }
  };

  const onClientFrame = (data: Buffer, isBinary: boolean): boolean => {
    if (isBinary || !EXTENSION_MARKERS.some((marker) => data.includes(marker))) return false;
    let message: unknown;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return false;
    }
    if (!isRecord(message)) return false;
    const parsed = parseExtensionMethod(message.method);
    if (!parsed) return false;
    void runExtension(message, parsed.domain, parsed.name);
    return true;
  };

  const onUpstreamFrame = (data: Buffer, isBinary: boolean): boolean => {
    if (isBinary || data.length < INTERNAL_REPLY_PREFIX.length) return false;
    if (data.compare(INTERNAL_REPLY_PREFIX, 0, INTERNAL_REPLY_PREFIX.length, 0, INTERNAL_REPLY_PREFIX.length) !== 0)
      return false;
    try {
      const message = JSON.parse(data.toString('utf8')) as {
        id: number;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error)
          entry.reject(new CdpError(message.error.code ?? -32000, message.error.message ?? 'Protocol error'));
        else entry.resolve(message.result ?? {});
      }
    } catch {
      // A reply to one of our own commands that cannot be decoded is dropped; the command times out.
    }
    return true;
  };

  try {
    await pipeSockets({
      client,
      upstream,
      signal: ctx.signal,
      heartbeatMs: services.config.heartbeatIntervalMs,
      onClientFrame,
      onUpstreamFrame,
      onHeartbeat: () => {
        // Only clients that already speak the extension dialect get the extra event.
        if (eventDomain) emit('heartbeat', {}, null);
      },
    });
  } finally {
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new CdpError(-32000, 'The session ended.'));
    }
    pending.clear();
    for (const listener of closeListeners) {
      try {
        listener();
      } catch (error) {
        logger.warn('A connection close listener failed', { error });
      }
    }
    closeListeners.clear();
  }
}
