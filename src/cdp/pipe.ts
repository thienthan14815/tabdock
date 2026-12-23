import { WebSocket, type RawData } from 'ws';
import { ServerError } from '../errors.ts';
import { WS_MAX_PAYLOAD_BYTES } from './client.ts';

/** A client that stops reading is cut off once this much data is waiting for it. */
const MAX_BUFFERED_BYTES = 512 * 1024 * 1024;

export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_POLICY = 1008;
export const CLOSE_ERROR = 1011;

export interface PipeOptions {
  client: WebSocket;
  upstream: WebSocket;
  /** Ends the pipe when aborted (session time limit or server shutdown). */
  signal: AbortSignal;
  heartbeatMs: number;
  /** Return true to consume a client frame instead of forwarding it. */
  onClientFrame?: (data: Buffer, isBinary: boolean) => boolean;
  /** Return true to consume a browser frame instead of forwarding it. */
  onUpstreamFrame?: (data: Buffer, isBinary: boolean) => boolean;
  onHeartbeat?: () => void;
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function openUpstream(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      handshakeTimeout: timeoutMs,
      headers,
    });
    const onError = (): void => reject(new ServerError('The browser did not accept the connection.'));
    socket.once('error', onError);
    socket.once('open', () => {
      socket.off('error', onError);
      socket.on('error', () => undefined);
      resolve(socket);
    });
  });
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.close(code, reason.slice(0, 120));
    // A peer that never answers the close frame must not hold the socket open.
    setTimeout(() => socket.terminate(), 3000).unref();
  } else if (socket.readyState === WebSocket.CONNECTING) {
    socket.terminate();
  }
}

/** Forwards frames in both directions, unchanged, until either side goes away. */
export function pipeSockets(options: PipeOptions): Promise<void> {
  const { client, upstream, signal } = options;

  return new Promise<void>((resolve) => {
    let finished = false;
    let alive = true;

    const finish = (code: number, reason: string): void => {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      signal.removeEventListener('abort', onAbort);
      closeSocket(client, code, reason);
      closeSocket(upstream, CLOSE_NORMAL, '');
      resolve();
    };

    const onAbort = (): void => {
      const reason = signal.reason instanceof Error ? signal.reason.message : 'Session ended by the server.';
      finish(CLOSE_POLICY, reason);
    };

    const heartbeat = setInterval(() => {
      if (!alive) {
        client.terminate();
        finish(CLOSE_GOING_AWAY, 'Client stopped responding.');
        return;
      }
      alive = false;
      client.ping();
      options.onHeartbeat?.();
    }, options.heartbeatMs);
    heartbeat.unref();

    client.on('pong', () => {
      alive = true;
    });
    client.on('message', (raw, isBinary) => {
      alive = true;
      const data = toBuffer(raw);
      if (options.onClientFrame?.(data, isBinary)) return;
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary }, () => undefined);
    });
    upstream.on('message', (raw, isBinary) => {
      const data = toBuffer(raw);
      if (options.onUpstreamFrame?.(data, isBinary)) return;
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > MAX_BUFFERED_BYTES) {
        finish(CLOSE_POLICY, 'Client is not reading fast enough.');
        return;
      }
      client.send(data, { binary: isBinary }, () => undefined);
    });

    client.on('close', () => finish(CLOSE_NORMAL, ''));
    client.on('error', () => finish(CLOSE_ERROR, 'Connection error.'));
    upstream.on('close', () => finish(CLOSE_NORMAL, 'Browser closed.'));
    upstream.on('error', () => finish(CLOSE_ERROR, 'Browser connection error.'));

    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    if (upstream.readyState !== WebSocket.OPEN) finish(CLOSE_ERROR, 'Browser closed.');
    else if (client.readyState !== WebSocket.OPEN) finish(CLOSE_NORMAL, '');
  });
}
