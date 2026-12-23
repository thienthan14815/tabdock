import { KEY_CODES, NAMED_KEYS } from './keys.ts';

/** A viewer message is a small JSON document; anything bigger is not input. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const MAX_TEXT_LENGTH = 2000;
const MAX_FEEDBACK_LENGTH = 1000;
const MAX_COORDINATE = 100_000;
const MAX_WHEEL_DELTA = 5000;
const MAX_TOUCH_POINTS = 10;
const MAX_TOUCH_ID = 31;

/** Bounds, in CSS pixels, of the size a viewer may give the page. */
const MIN_VIEWPORT_SIDE = 240;
const MAX_VIEWPORT_SIDE = 2560;
const MAX_VIEWPORT_SCALE = 3;
/** Longest side in device pixels, so a large window at a high scale does not cost too much to paint. */
const MAX_DEVICE_SIDE = 3840;

const MODIFIER_CTRL = 2;
const MODIFIER_META = 4;
const MODIFIER_SHIFT = 8;
const MODIFIER_MASK = 15;

const MOUSE_BUTTONS = ['none', 'left', 'middle', 'right', 'back', 'forward'] as const;
type MouseButton = (typeof MOUSE_BUTTONS)[number];

export const FEEDBACK_CATEGORIES = ['missingInfo', 'other', 'pageBroken', 'unexpected', 'verification'] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

export interface ViewerFeedback {
  category: FeedbackCategory | null;
  message: string | null;
}

/** Size of the page viewport in CSS pixels, taken from the most recent frame. */
export interface Geometry {
  width: number;
  height: number;
}

interface TouchPoint {
  id: number;
  x: number;
  y: number;
}

/** A page size asked for by a viewer, already brought inside the bounds. */
export interface ViewportSize {
  width: number;
  height: number;
  /** Device pixels per CSS pixel. */
  scale: number;
}

export type ViewerMessage =
  | {
      type: 'mouse';
      action: 'move' | 'down' | 'up';
      x: number;
      y: number;
      button: MouseButton;
      buttons: number;
      clickCount: number;
      modifiers: number;
    }
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers: number }
  | { type: 'key'; action: 'down' | 'up'; key: string; code: string; modifiers: number; repeat: boolean }
  | { type: 'text'; text: string }
  | { type: 'touch'; action: 'start' | 'move' | 'end' | 'cancel'; points: TouchPoint[]; modifiers: number }
  | { type: 'size'; size: ViewportSize }
  | { type: 'verdict'; result: 'done' | 'failed'; feedback: ViewerFeedback | null };

export interface InputCommand {
  method: string;
  params: Record<string, unknown>;
  /** Pointer movement can be skipped when the page is slow; presses and releases cannot. */
  droppable: boolean;
}

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnly(fields: Fields, allowed: readonly string[]): boolean {
  return Object.keys(fields).every((key) => allowed.includes(key));
}

function numberIn(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function integerIn(value: unknown, min: number, max: number, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function isControlCharacter(codePoint: number): boolean {
  return codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
}

/** True for a `key` value that is one visible character, as opposed to a key name. */
function isCharacterKey(key: string): boolean {
  const characters = [...key];
  const codePoint = characters[0]?.codePointAt(0);
  return characters.length === 1 && codePoint !== undefined && !isControlCharacter(codePoint);
}

function parseMouse(fields: Fields): ViewerMessage | null {
  if (!hasOnly(fields, ['type', 'action', 'x', 'y', 'button', 'buttons', 'clickCount', 'modifiers'])) return null;
  const action = oneOf(fields.action, ['move', 'down', 'up'] as const);
  const x = numberIn(fields.x, -MAX_COORDINATE, MAX_COORDINATE);
  const y = numberIn(fields.y, -MAX_COORDINATE, MAX_COORDINATE);
  const button = fields.button === undefined ? 'none' : oneOf(fields.button, MOUSE_BUTTONS);
  const buttons = integerIn(fields.buttons, 0, 31, 0);
  const clickCount = integerIn(fields.clickCount, 0, 3, action === 'move' ? 0 : 1);
  const modifiers = integerIn(fields.modifiers, 0, MODIFIER_MASK, 0);
  if (action === null || x === null || y === null || button === null) return null;
  if (buttons === null || clickCount === null || modifiers === null) return null;
  if (action !== 'move' && (button === 'none' || clickCount === 0)) return null;
  return { type: 'mouse', action, x, y, button, buttons, clickCount, modifiers };
}

function parseWheel(fields: Fields): ViewerMessage | null {
  if (!hasOnly(fields, ['type', 'x', 'y', 'deltaX', 'deltaY', 'modifiers'])) return null;
  const x = numberIn(fields.x, -MAX_COORDINATE, MAX_COORDINATE);
  const y = numberIn(fields.y, -MAX_COORDINATE, MAX_COORDINATE);
  const deltaX = numberIn(fields.deltaX ?? 0, -MAX_COORDINATE, MAX_COORDINATE);
  const deltaY = numberIn(fields.deltaY ?? 0, -MAX_COORDINATE, MAX_COORDINATE);
  const modifiers = integerIn(fields.modifiers, 0, MODIFIER_MASK, 0);
  if (x === null || y === null || deltaX === null || deltaY === null || modifiers === null) return null;
  const limit = (delta: number): number => Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, delta));
  return { type: 'wheel', x, y, deltaX: limit(deltaX), deltaY: limit(deltaY), modifiers };
}

function parseKey(fields: Fields): ViewerMessage | null {
  if (!hasOnly(fields, ['type', 'action', 'key', 'code', 'modifiers', 'repeat'])) return null;
  const action = oneOf(fields.action, ['down', 'up'] as const);
  const modifiers = integerIn(fields.modifiers, 0, MODIFIER_MASK, 0);
  const { key, code, repeat } = fields;
  if (action === null || modifiers === null) return null;
  if (typeof code !== 'string' || !KEY_CODES.has(code)) return null;
  if (typeof key !== 'string' || !(NAMED_KEYS.has(key) || isCharacterKey(key))) return null;
  if (repeat !== undefined && typeof repeat !== 'boolean') return null;
  return { type: 'key', action, key, code, modifiers, repeat: repeat === true };
}

function parseText(fields: Fields): ViewerMessage | null {
  if (!hasOnly(fields, ['type', 'text'])) return null;
  if (typeof fields.text !== 'string') return null;
  const text = fields.text.replace(/\r\n?/g, '\n');
  if (text.length === 0 || text.length > MAX_TEXT_LENGTH) return null;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (isControlCharacter(codePoint) && character !== '\n' && character !== '\t') return null;
  }
  return { type: 'text', text };
}

function parseTouch(fields: Fields): ViewerMessage | null {
  if (!hasOnly(fields, ['type', 'action', 'points', 'modifiers'])) return null;
  const action = oneOf(fields.action, ['start', 'move', 'end', 'cancel'] as const);
  const modifiers = integerIn(fields.modifiers, 0, MODIFIER_MASK, 0);
  const rawPoints = fields.points ?? [];
  if (action === null || modifiers === null) return null;
  if (!Array.isArray(rawPoints) || rawPoints.length > MAX_TOUCH_POINTS) return null;
  const points: TouchPoint[] = [];
  for (const raw of rawPoints as unknown[]) {
    if (!isRecord(raw) || !hasOnly(raw, ['id', 'x', 'y'])) return null;
    const id = integerIn(raw.id, 0, MAX_TOUCH_ID, -1);
    const x = numberIn(raw.x, -MAX_COORDINATE, MAX_COORDINATE);
    const y = numberIn(raw.y, -MAX_COORDINATE, MAX_COORDINATE);
    if (id === null || id < 0 || x === null || y === null || points.some((point) => point.id === id)) return null;
    points.push({ id, x, y });
  }
  if ((action === 'start' || action === 'move') && points.length === 0) return null;
  return { type: 'touch', action, points, modifiers };
}

/** Brings a requested page size inside the bounds instead of refusing it: any window is a valid window. */
function clampViewport(width: number, height: number, scale: number): ViewportSize {
  const side = (value: number): number => Math.max(MIN_VIEWPORT_SIDE, Math.min(MAX_VIEWPORT_SIDE, Math.round(value)));
  const bounded = { width: side(width), height: side(height) };
  const limit = Math.min(MAX_VIEWPORT_SCALE, MAX_DEVICE_SIDE / bounded.width, MAX_DEVICE_SIDE / bounded.height);
  // Quarter steps: screens report many slightly different ratios, and each change repaints the page.
  return { ...bounded, scale: Math.max(1, Math.min(limit, Math.round(scale * 4) / 4)) };
}

function parseSize(fields: Fields): ViewerMessage | null {
  if (!hasOnly(fields, ['type', 'width', 'height', 'scale'])) return null;
  const width = numberIn(fields.width, 1, MAX_COORDINATE);
  const height = numberIn(fields.height, 1, MAX_COORDINATE);
  const scale = numberIn(fields.scale ?? 1, 0.1, 100);
  if (width === null || height === null || scale === null) return null;
  return { type: 'size', size: clampViewport(width, height, scale) };
}

function parseVerdict(fields: Fields): ViewerMessage | null {
  if (fields.result === 'done') {
    return hasOnly(fields, ['type', 'result']) ? { type: 'verdict', result: 'done', feedback: null } : null;
  }
  if (fields.result !== 'failed' || !hasOnly(fields, ['type', 'result', 'category', 'message'])) return null;
  const category = fields.category === undefined || fields.category === null ? null : fields.category;
  const message = fields.message === undefined || fields.message === null ? '' : fields.message;
  if (category !== null && oneOf(category, FEEDBACK_CATEGORIES) === null) return null;
  if (typeof message !== 'string' || message.length > MAX_FEEDBACK_LENGTH) return null;
  return {
    type: 'verdict',
    result: 'failed',
    feedback: { category: category as FeedbackCategory | null, message: message.trim() || null },
  };
}

/**
 * Decodes one message from a viewer. Returns null for anything that is not exactly one of the
 * known shapes, so the caller can drop it without acting on a partly understood request.
 */
export function parseViewerMessage(data: Buffer, isBinary: boolean): ViewerMessage | null {
  if (isBinary || data.length === 0 || data.length > MAX_MESSAGE_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case 'mouse':
      return parseMouse(raw);
    case 'wheel':
      return parseWheel(raw);
    case 'key':
      return parseKey(raw);
    case 'text':
      return parseText(raw);
    case 'touch':
      return parseTouch(raw);
    case 'size':
      return parseSize(raw);
    case 'verdict':
      return parseVerdict(raw);
    default:
      return null;
  }
}

function clamp(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

/**
 * Copy, cut and paste would act on the clipboard of the machine the browser runs on, which belongs
 * to the operator and not to the viewer. The viewer page sends pasted text as a `text` message.
 */
function isClipboardShortcut(code: string, modifiers: number): boolean {
  const command = (modifiers & (MODIFIER_CTRL | MODIFIER_META)) !== 0;
  const shift = (modifiers & MODIFIER_SHIFT) !== 0;
  if (command && (code === 'KeyC' || code === 'KeyX' || code === 'KeyV' || code === 'Insert')) return true;
  return shift && (code === 'Insert' || code === 'Delete');
}

const MOUSE_EVENT_TYPES = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' } as const;
const TOUCH_EVENT_TYPES = { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' } as const;

/** Turns a validated input message into DevTools-protocol commands, with points kept inside the page. */
export function toInputCommands(
  message: Exclude<ViewerMessage, { type: 'verdict' } | { type: 'size' }>,
  geometry: Geometry,
): InputCommand[] {
  switch (message.type) {
    case 'mouse':
      return [
        {
          method: 'Input.dispatchMouseEvent',
          params: {
            type: MOUSE_EVENT_TYPES[message.action],
            x: clamp(message.x, geometry.width),
            y: clamp(message.y, geometry.height),
            button: message.button,
            buttons: message.buttons,
            clickCount: message.clickCount,
            modifiers: message.modifiers,
          },
          droppable: message.action === 'move',
        },
      ];
    case 'wheel':
      return [
        {
          method: 'Input.dispatchMouseEvent',
          params: {
            type: 'mouseWheel',
            x: clamp(message.x, geometry.width),
            y: clamp(message.y, geometry.height),
            deltaX: message.deltaX,
            deltaY: message.deltaY,
            modifiers: message.modifiers,
          },
          droppable: true,
        },
      ];
    case 'key': {
      const definition = KEY_CODES.get(message.code);
      if (!definition || isClipboardShortcut(message.code, message.modifiers)) return [];
      const command = (message.modifiers & (MODIFIER_CTRL | MODIFIER_META)) !== 0;
      let text: string | null = null;
      if (message.action === 'down') {
        if (message.key === 'Enter') text = '\r';
        else if (!NAMED_KEYS.has(message.key) && !command) text = message.key;
      }
      return [
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: message.action === 'up' ? 'keyUp' : text === null ? 'rawKeyDown' : 'keyDown',
            key: message.key,
            code: message.code,
            windowsVirtualKeyCode: definition.keyCode,
            nativeVirtualKeyCode: definition.keyCode,
            modifiers: message.modifiers,
            autoRepeat: message.repeat,
            location: definition.location ?? 0,
            isKeypad: definition.location === 3,
            ...(text === null ? {} : { text, unmodifiedText: text }),
          },
          droppable: false,
        },
      ];
    }
    case 'text':
      return [{ method: 'Input.insertText', params: { text: message.text }, droppable: false }];
    case 'touch':
      return [
        {
          method: 'Input.dispatchTouchEvent',
          params: {
            type: TOUCH_EVENT_TYPES[message.action],
            touchPoints: message.points.map((point) => ({
              id: point.id,
              x: clamp(point.x, geometry.width),
              y: clamp(point.y, geometry.height),
            })),
            modifiers: message.modifiers,
          },
          droppable: message.action === 'move',
        },
      ];
  }
}
