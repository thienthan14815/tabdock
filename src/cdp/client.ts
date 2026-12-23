import { WebSocket } from 'ws';

export const WS_MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;

export class CdpError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

export type CdpEventListener = (params: Record<string, unknown>, sessionId: string | null) => void;

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/** A small DevTools-protocol client for the server's own housekeeping connections. */
export class CdpClient {
  readonly #socket: WebSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Map<string, Set<CdpEventListener>>();
  readonly #closeListeners = new Set<() => void>();
  #nextId = 1;
  #closed = false;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.on('message', (data) => this.#onMessage(data.toString()));
    socket.on('close', () => this.#onClose());
    socket.on('error', () => undefined);
  }

  static connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise<CdpClient>((resolve, reject) => {
      const socket = new WebSocket(url, {
        perMessageDeflate: false,
        maxPayload: WS_MAX_PAYLOAD_BYTES,
        handshakeTimeout: timeoutMs,
      });
      const onError = (error: Error): void => reject(error);
      socket.once('error', onError);
      socket.once('open', () => {
        socket.off('error', onError);
        resolve(new CdpClient(socket));
      });
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId: string | null = null,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new CdpError(-32000, 'The browser connection is closed.'));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpError(-32000, `${method} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      const message: CdpMessage = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      this.#socket.send(JSON.stringify(message), (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      });
    });
  }

  on(event: string, listener: CdpEventListener): () => void {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  onClose(listener: () => void): void {
    if (this.#closed) listener();
    else this.#closeListeners.add(listener);
  }

  close(): void {
    if (this.#socket.readyState === WebSocket.OPEN || this.#socket.readyState === WebSocket.CONNECTING) {
      this.#socket.close();
    }
    this.#onClose();
  }

  #onMessage(text: string): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(text) as CdpMessage;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new CdpError(message.error.code ?? -32000, message.error.message ?? 'Protocol error'));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === 'string') {
      const params = (message.params ?? {}) as Record<string, unknown>;
      for (const listener of this.#listeners.get(message.method) ?? []) {
        try {
          listener(params, message.sessionId ?? null);
        } catch {
          // A listener failure must not break message dispatch.
        }
      }
    }
  }

  #onClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new CdpError(-32000, 'The browser connection closed.'));
    }
    this.#pending.clear();
    for (const listener of this.#closeListeners) listener();
    this.#closeListeners.clear();
  }
}
