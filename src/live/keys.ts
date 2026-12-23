export interface KeyDefinition {
  /** Windows virtual-key code, which is what the DevTools protocol expects. */
  keyCode: number;
  /** DOM key location: 1 left, 2 right, 3 numeric keypad. */
  location?: number;
}

function range(prefix: string, from: number, count: number, firstCode: number, location?: number) {
  const entries: Array<[string, KeyDefinition]> = [];
  for (let index = 0; index < count; index += 1) {
    entries.push([`${prefix}${from + index}`, { keyCode: firstCode + index, ...(location ? { location } : {}) }]);
  }
  return entries;
}

function letters(): Array<[string, KeyDefinition]> {
  const entries: Array<[string, KeyDefinition]> = [];
  for (let code = 65; code <= 90; code += 1) entries.push([`Key${String.fromCharCode(code)}`, { keyCode: code }]);
  return entries;
}

/** Physical keys a viewer may press, by DOM `code`. Anything else is dropped. */
export const KEY_CODES: ReadonlyMap<string, KeyDefinition> = new Map<string, KeyDefinition>([
  ...letters(),
  ...range('Digit', 0, 10, 48),
  ...range('F', 1, 12, 112),
  ...range('Numpad', 0, 10, 96, 3),
  ['Backspace', { keyCode: 8 }],
  ['Tab', { keyCode: 9 }],
  ['Enter', { keyCode: 13 }],
  ['ShiftLeft', { keyCode: 16, location: 1 }],
  ['ShiftRight', { keyCode: 16, location: 2 }],
  ['ControlLeft', { keyCode: 17, location: 1 }],
  ['ControlRight', { keyCode: 17, location: 2 }],
  ['AltLeft', { keyCode: 18, location: 1 }],
  ['AltRight', { keyCode: 18, location: 2 }],
  ['Pause', { keyCode: 19 }],
  ['CapsLock', { keyCode: 20 }],
  ['Escape', { keyCode: 27 }],
  ['Space', { keyCode: 32 }],
  ['PageUp', { keyCode: 33 }],
  ['PageDown', { keyCode: 34 }],
  ['End', { keyCode: 35 }],
  ['Home', { keyCode: 36 }],
  ['ArrowLeft', { keyCode: 37 }],
  ['ArrowUp', { keyCode: 38 }],
  ['ArrowRight', { keyCode: 39 }],
  ['ArrowDown', { keyCode: 40 }],
  ['Insert', { keyCode: 45 }],
  ['Delete', { keyCode: 46 }],
  ['MetaLeft', { keyCode: 91, location: 1 }],
  ['MetaRight', { keyCode: 92, location: 2 }],
  ['ContextMenu', { keyCode: 93 }],
  ['NumpadMultiply', { keyCode: 106, location: 3 }],
  ['NumpadAdd', { keyCode: 107, location: 3 }],
  ['NumpadSubtract', { keyCode: 109, location: 3 }],
  ['NumpadDecimal', { keyCode: 110, location: 3 }],
  ['NumpadDivide', { keyCode: 111, location: 3 }],
  ['NumpadEnter', { keyCode: 13, location: 3 }],
  ['NumLock', { keyCode: 144 }],
  ['ScrollLock', { keyCode: 145 }],
  ['Semicolon', { keyCode: 186 }],
  ['Equal', { keyCode: 187 }],
  ['Comma', { keyCode: 188 }],
  ['Minus', { keyCode: 189 }],
  ['Period', { keyCode: 190 }],
  ['Slash', { keyCode: 191 }],
  ['Backquote', { keyCode: 192 }],
  ['BracketLeft', { keyCode: 219 }],
  ['Backslash', { keyCode: 220 }],
  ['BracketRight', { keyCode: 221 }],
  ['Quote', { keyCode: 222 }],
  ['IntlBackslash', { keyCode: 226 }],
]);

/** Values of DOM `key` that are names rather than the character the key types. */
export const NAMED_KEYS: ReadonlySet<string> = new Set([
  'Alt',
  'AltGraph',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'Backspace',
  'CapsLock',
  'Clear',
  'ContextMenu',
  'Control',
  'Dead',
  'Delete',
  'End',
  'Enter',
  'Escape',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'Home',
  'Insert',
  'Meta',
  'NumLock',
  'PageDown',
  'PageUp',
  'Pause',
  'ScrollLock',
  'Shift',
  'Tab',
]);
