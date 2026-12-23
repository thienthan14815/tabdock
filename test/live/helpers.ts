import { inflateSync } from 'node:zlib';
import type { CDPSession, Page } from 'puppeteer-core';
import { WebSocket } from 'ws';
import { waitFor } from '../helpers/server.ts';

export type Result = Record<string, unknown>;

/** Other suites drive browsers on the same machine, so nothing here assumes a quick answer. */
export const PATIENCE_MS = 30_000;

/** Sends a protocol-extension command, which Puppeteer's typings do not know about. */
export function extension(session: CDPSession, method: string, params: object = {}): Promise<Result> {
  return (session as unknown as { send(method: string, params: object): Promise<Result> }).send(method, params);
}

/** Collects every occurrence of a protocol-extension event on a session. */
export function collectEvents(session: CDPSession, name: string): Result[] {
  const events: Result[] = [];
  (session as unknown as { on(event: string, listener: (params: Result) => void): void }).on(name, (params) => {
    events.push(params);
  });
  return events;
}

/** Resolves with the HTTP status of a WebSocket handshake that the server refused. */
export function handshakeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.on('open', () => {
      socket.close();
      reject(new Error('The handshake unexpectedly succeeded.'));
    });
    socket.on('error', () => undefined);
  });
}

/** The WebSocket address of the stream behind a live link. */
export function streamUrl(liveURL: string): string {
  const url = new URL(liveURL);
  const id = url.searchParams.get('i') ?? '';
  return `${url.origin.replace(/^http/, 'ws')}/live/${id}`;
}

/** A viewer as the stream sees it: a bare WebSocket client that records what it is sent. */
export class Viewer {
  readonly socket: WebSocket;
  readonly messages: Result[] = [];
  readonly frames: Buffer[] = [];
  closeCode: number | null = null;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', (data, isBinary) => {
      if (isBinary) this.frames.push(data as Buffer);
      else this.messages.push(JSON.parse(String(data)) as Result);
    });
    socket.on('close', (code) => {
      this.closeCode = code;
    });
    socket.on('error', () => undefined);
  }

  static async open(liveURL: string): Promise<Viewer> {
    const socket = new WebSocket(streamUrl(liveURL));
    const viewer = new Viewer(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        reject(new Error(`The stream answered ${response.statusCode}.`));
      });
    });
    return viewer;
  }

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message));
  }

  async message(type: string): Promise<Result> {
    return (await waitFor(() => this.messages.find((candidate) => candidate.type === type), PATIENCE_MS)) as Result;
  }

  /** Waits for a frame that arrives after this call. */
  async nextFrame(): Promise<Buffer> {
    const seen = this.frames.length;
    await waitFor(() => this.frames.length > seen, PATIENCE_MS);
    return this.frames[this.frames.length - 1] as Buffer;
  }

  async firstFrame(): Promise<Buffer> {
    await waitFor(() => this.frames.length > 0, PATIENCE_MS);
    return this.frames[0] as Buffer;
  }

  click(point: { x: number; y: number }): void {
    this.send({ type: 'mouse', action: 'move', x: point.x, y: point.y });
    this.send({ type: 'mouse', action: 'down', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
    this.send({ type: 'mouse', action: 'up', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  }

  /** What the stream last said about the page it shows: `{ title, address }`, or null before it said anything. */
  shownPage(): Result | null {
    const told = this.messages.filter((message) => message.type === 'page');
    const hello = this.messages.find((message) => message.type === 'hello');
    return told[told.length - 1] ?? ((hello?.page ?? null) as Result | null);
  }

  /** How often the stream said that the view went to another page. */
  moves(): number {
    return this.messages.filter((message) => message.type === 'page' && message.moved === true).length;
  }

  /** Size of the page as last announced by the stream. */
  geometry(): Result | null {
    const told = this.messages.filter((message) => message.type === 'geometry');
    return told[told.length - 1] ?? null;
  }

  type(text: string): void {
    for (const character of text) {
      const code = /[a-z]/i.test(character) ? `Key${character.toUpperCase()}` : `Digit${character}`;
      this.send({ type: 'key', action: 'down', key: character, code });
      this.send({ type: 'key', action: 'up', key: character, code });
    }
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    this.socket.close();
    await waitFor(() => this.socket.readyState === WebSocket.CLOSED, PATIENCE_MS);
  }

  closed(): Promise<number> {
    return waitFor(() => this.closeCode, PATIENCE_MS) as Promise<number>;
  }
}

/** Centre of an element in CSS pixels of its page, which is what the viewer sends as coordinates. */
export function centreOf(page: Page, selector: string): Promise<{ x: number; y: number }> {
  return page.$eval(selector, (element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
}

/** Size of a page and its pixel ratio, as the page itself sees them. */
export function sizeOf(page: Page): Promise<[number, number, number]> {
  return page.evaluate(
    () => [window.innerWidth, window.innerHeight, window.devicePixelRatio] as [number, number, number],
  );
}

/**
 * Colour of the pixel eight pixels in from the lower right corner of a PNG frame, as [red, green, blue].
 * Reads the kind of PNG a browser produces: eight bits per channel, with or without alpha, not interlaced.
 */
export function cornerColour(png: Buffer): [number, number, number] {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : 3;
  if (png[24] !== 8 || (png[25] !== 2 && png[25] !== 6) || png[28] !== 0) throw new Error('Unexpected kind of PNG.');
  const parts: Buffer[] = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString('latin1', offset + 4, offset + 8) === 'IDAT')
      parts.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const data = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const paeth = (left: number, up: number, upLeft: number): number => {
    const estimate = left + up - upLeft;
    const [toLeft, toUp, toUpLeft] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - upLeft)];
    return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
  };
  // Every row is stored as a difference from the row above it, so the rows are rebuilt from the top.
  let above = Buffer.alloc(stride);
  for (let row = 0; row <= height - 8; row += 1) {
    const start = row * (stride + 1);
    const filter = data[start] ?? 0;
    const line = Buffer.from(data.subarray(start + 1, start + 1 + stride));
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? (line[index - channels] ?? 0) : 0;
      const up = above[index] ?? 0;
      const upLeft = index >= channels ? (above[index - channels] ?? 0) : 0;
      const predicted = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter] ?? 0;
      line[index] = ((line[index] ?? 0) + predicted) & 255;
    }
    above = line;
  }
  const at = (width - 8) * channels;
  return [above[at] ?? 0, above[at + 1] ?? 0, above[at + 2] ?? 0];
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
