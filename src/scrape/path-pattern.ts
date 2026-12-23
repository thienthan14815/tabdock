import { BadRequest } from '../errors.ts';
import { LIMITS } from './limits.ts';

/**
 * Regular expressions for crawl path filters, matched without backtracking.
 *
 * Callers send these patterns, so they cannot be handed to the built-in engine: a pattern such as
 * `(a+)+$` would stall the whole server on one URL. Patterns are compiled to a small instruction
 * list and run as a set of parallel threads, which costs at most (path length x program size) steps.
 * Backreferences and lookaround cannot be expressed this way and are refused.
 */

type Assertion = 'start' | 'end' | 'word' | 'not-word';

type Node =
  | { type: 'char'; code: number }
  | { type: 'set'; ranges: number[]; negated: boolean }
  | { type: 'assert'; kind: Assertion }
  | { type: 'concat'; items: Node[] }
  | { type: 'alt'; options: Node[] }
  | { type: 'repeat'; node: Node; min: number; max: number };

type Instruction =
  | { op: 'char'; code: number }
  | { op: 'set'; ranges: number[]; negated: boolean }
  | { op: 'assert'; kind: Assertion }
  | { op: 'split'; first: number; second: number }
  | { op: 'jump'; to: number }
  | { op: 'match' };

export interface PathPattern {
  readonly source: string;
  test(path: string): boolean;
}

const MAX_REPEAT = 100;
const MAX_COMPILE_STEPS = 20_000;
const MAX_CODE_UNIT = 0xffff;
const DIGITS = [0x30, 0x39];
const WORD = [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a];
const SPACE = [0x09, 0x0d, 0x20, 0x20, 0xa0, 0xa0, 0x2028, 0x2029, 0xfeff, 0xfeff];
const CONTROL_ESCAPES: Record<string, number> = { t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, '0': 0x00 };

function complement(ranges: number[]): number[] {
  const sorted: Array<[number, number]> = [];
  for (let index = 0; index < ranges.length; index += 2) {
    sorted.push([ranges[index] ?? 0, ranges[index + 1] ?? 0]);
  }
  sorted.sort((a, b) => a[0] - b[0]);
  const result: number[] = [];
  let next = 0;
  for (const [low, high] of sorted) {
    if (low > next) result.push(next, low - 1);
    next = Math.max(next, high + 1);
  }
  if (next <= MAX_CODE_UNIT) result.push(next, MAX_CODE_UNIT);
  return result;
}

function isWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || code === 0x5f || (code >= 0x61 && code <= 0x7a)
  );
}

class Parser {
  readonly #source: string;
  #position = 0;

  constructor(source: string) {
    this.#source = source;
  }

  parse(): Node {
    const node = this.#alternation();
    if (this.#position < this.#source.length) throw this.#error('an unmatched ")"');
    return node;
  }

  #error(problem: string): Error {
    return new Error(`${problem} at position ${this.#position}`);
  }

  #peek(): string {
    return this.#source[this.#position] ?? '';
  }

  #take(): string {
    const char = this.#source[this.#position] ?? '';
    this.#position += 1;
    return char;
  }

  #eat(text: string): boolean {
    if (!this.#source.startsWith(text, this.#position)) return false;
    this.#position += text.length;
    return true;
  }

  #alternation(): Node {
    const options = [this.#sequence()];
    while (this.#eat('|')) options.push(this.#sequence());
    return options.length === 1 && options[0] ? options[0] : { type: 'alt', options };
  }

  #sequence(): Node {
    const items: Node[] = [];
    while (this.#position < this.#source.length && this.#peek() !== '|' && this.#peek() !== ')') {
      items.push(this.#quantified());
    }
    return items.length === 1 && items[0] ? items[0] : { type: 'concat', items };
  }

  #quantified(): Node {
    const atom = this.#atom();
    const bounds = this.#quantifier();
    if (!bounds) return atom;
    if (atom.type === 'assert') throw this.#error('a quantifier after an anchor');
    // A trailing "?" only changes which match is preferred, which does not matter for a yes/no test.
    this.#eat('?');
    if ('*+{'.includes(this.#peek()) && this.#peek() !== '') throw this.#error('a quantifier with nothing to repeat');
    return { type: 'repeat', node: atom, min: bounds.min, max: bounds.max };
  }

  #quantifier(): { min: number; max: number } | null {
    if (this.#eat('*')) return { min: 0, max: Infinity };
    if (this.#eat('+')) return { min: 1, max: Infinity };
    if (this.#eat('?')) return { min: 0, max: 1 };
    if (this.#peek() !== '{') return null;
    const match = /^\{(\d{1,4})(?:(,)(\d{1,4})?)?\}/.exec(this.#source.slice(this.#position, this.#position + 12));
    if (!match) throw this.#error('a "{" that is not a repeat count (write \\{ for a literal brace)');
    this.#position += match[0].length;
    const min = Number(match[1]);
    const max = match[2] === undefined ? min : match[3] === undefined ? Infinity : Number(match[3]);
    if (max < min) throw this.#error('a repeat count whose maximum is below its minimum');
    if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) {
      throw this.#error(`a repeat count above ${MAX_REPEAT}`);
    }
    return { min, max };
  }

  #atom(): Node {
    const char = this.#take();
    switch (char) {
      case '(':
        return this.#group();
      case '[':
        return this.#set();
      case '.':
        // Like the built-in engine without the "s" flag: everything except line breaks.
        return { type: 'set', ranges: [0x0a, 0x0a, 0x0d, 0x0d, 0x2028, 0x2029], negated: true };
      case '^':
        return { type: 'assert', kind: 'start' };
      case '$':
        return { type: 'assert', kind: 'end' };
      case '\\':
        return this.#escape(false);
      case '*':
      case '+':
      case '?':
        this.#position -= 1;
        throw this.#error('a quantifier with nothing to repeat');
      case '{':
        this.#position -= 1;
        throw this.#error('a "{" that is not a repeat count (write \\{ for a literal brace)');
      default:
        return { type: 'char', code: char.charCodeAt(0) };
    }
  }

  #group(): Node {
    if (this.#eat('?')) {
      if (this.#eat(':')) {
        // Non-capturing: nothing to record, since captures are never read.
      } else if (this.#peek() === '<' && /^<[A-Za-z_$][\w$]*>/.test(this.#source.slice(this.#position))) {
        this.#position = this.#source.indexOf('>', this.#position) + 1;
      } else {
        throw this.#error('lookahead, lookbehind or an inline flag, which are not supported');
      }
    }
    const node = this.#alternation();
    if (!this.#eat(')')) throw this.#error('a group without its closing ")"');
    return node;
  }

  #escape(inSet: boolean): Node {
    if (this.#position >= this.#source.length) throw this.#error('a trailing backslash');
    const char = this.#take();
    switch (char) {
      case 'd':
        return { type: 'set', ranges: [...DIGITS], negated: false };
      case 'D':
        return { type: 'set', ranges: complement(DIGITS), negated: false };
      case 'w':
        return { type: 'set', ranges: [...WORD], negated: false };
      case 'W':
        return { type: 'set', ranges: complement(WORD), negated: false };
      case 's':
        return { type: 'set', ranges: [...SPACE], negated: false };
      case 'S':
        return { type: 'set', ranges: complement(SPACE), negated: false };
      case 'b':
        return inSet ? { type: 'char', code: 0x08 } : { type: 'assert', kind: 'word' };
      case 'B':
        if (inSet) break;
        return { type: 'assert', kind: 'not-word' };
      case 'x':
        return { type: 'char', code: this.#hex(2) };
      case 'u':
        return { type: 'char', code: this.#hex(4) };
      default:
    }
    const control = CONTROL_ESCAPES[char];
    if (control !== undefined && !(char === '0' && /\d/.test(this.#peek()))) return { type: 'char', code: control };
    if (/[1-9k]/.test(char)) throw this.#error('a backreference, which is not supported');
    if (/[A-Za-z0-9]/.test(char)) throw this.#error(`the unsupported escape "\\${char}"`);
    return { type: 'char', code: char.charCodeAt(0) };
  }

  #hex(digits: number): number {
    const text = this.#source.slice(this.#position, this.#position + digits);
    if (text.length !== digits || !/^[0-9A-Fa-f]+$/.test(text)) throw this.#error('an incomplete hexadecimal escape');
    this.#position += digits;
    return Number.parseInt(text, 16);
  }

  #setMember(): { ranges: number[]; single: number | null } {
    const char = this.#take();
    if (char !== '\\') return { ranges: [], single: char.charCodeAt(0) };
    const node = this.#escape(true);
    if (node.type === 'char') return { ranges: [], single: node.code };
    if (node.type === 'set') return { ranges: node.ranges, single: null };
    throw this.#error('an escape that cannot be used inside "[...]"');
  }

  #set(): Node {
    const negated = this.#eat('^');
    const ranges: number[] = [];
    for (;;) {
      if (this.#position >= this.#source.length) throw this.#error('a "[" without its closing "]"');
      if (this.#eat(']')) break;
      const low = this.#setMember();
      if (low.single === null) {
        ranges.push(...low.ranges);
        continue;
      }
      const isRange = this.#peek() === '-' && this.#source[this.#position + 1] !== ']';
      if (!isRange || this.#position + 1 >= this.#source.length) {
        ranges.push(low.single, low.single);
        continue;
      }
      this.#position += 1;
      const high = this.#setMember();
      if (high.single === null) {
        // "a-\d" is three separate members, as in the built-in engine.
        ranges.push(low.single, low.single, 0x2d, 0x2d, ...high.ranges);
        continue;
      }
      if (high.single < low.single) throw this.#error('a character range that is out of order');
      ranges.push(low.single, high.single);
    }
    return { type: 'set', ranges, negated };
  }
}

function compile(root: Node): Instruction[] {
  const program: Instruction[] = [];

  const push = (instruction: Instruction): number => {
    if (program.length >= LIMITS.pathPatternMaxProgram) throw new Error('more repetition than this server allows');
    program.push(instruction);
    return program.length - 1;
  };

  // Nested repeat counts multiply, so the work is capped as well as the output.
  let steps = 0;

  const emit = (node: Node): void => {
    steps += 1;
    if (steps > MAX_COMPILE_STEPS) throw new Error('more repetition than this server allows');
    switch (node.type) {
      case 'char':
        push({ op: 'char', code: node.code });
        return;
      case 'set':
        push({ op: 'set', ranges: node.ranges, negated: node.negated });
        return;
      case 'assert':
        push({ op: 'assert', kind: node.kind });
        return;
      case 'concat':
        for (const item of node.items) emit(item);
        return;
      case 'alt': {
        const exits: Array<{ op: 'jump'; to: number }> = [];
        node.options.forEach((option, index) => {
          if (index === node.options.length - 1) {
            emit(option);
            return;
          }
          const split: Instruction = { op: 'split', first: 0, second: 0 };
          push(split);
          split.first = program.length;
          emit(option);
          const exit: { op: 'jump'; to: number } = { op: 'jump', to: 0 };
          push(exit);
          exits.push(exit);
          split.second = program.length;
        });
        for (const exit of exits) exit.to = program.length;
        return;
      }
      case 'repeat': {
        for (let count = 0; count < node.min; count += 1) emit(node.node);
        if (node.max === Infinity) {
          const split: Instruction = { op: 'split', first: 0, second: 0 };
          const start = push(split);
          split.first = program.length;
          emit(node.node);
          push({ op: 'jump', to: start });
          split.second = program.length;
          return;
        }
        const optional: Array<{ op: 'split'; first: number; second: number }> = [];
        for (let count = node.min; count < node.max; count += 1) {
          const split: { op: 'split'; first: number; second: number } = { op: 'split', first: 0, second: 0 };
          push(split);
          split.first = program.length;
          emit(node.node);
          optional.push(split);
        }
        for (const split of optional) split.second = program.length;
        return;
      }
    }
  };

  emit(root);
  push({ op: 'match' });
  return program;
}

function inRanges(ranges: number[], code: number): boolean {
  for (let index = 0; index < ranges.length; index += 2) {
    if (code >= (ranges[index] ?? 0) && code <= (ranges[index + 1] ?? 0)) return true;
  }
  return false;
}

function holds(kind: Assertion, input: string, position: number): boolean {
  if (kind === 'start') return position === 0;
  if (kind === 'end') return position === input.length;
  const before = position > 0 && isWordCode(input.charCodeAt(position - 1));
  const after = position < input.length && isWordCode(input.charCodeAt(position));
  return kind === 'word' ? before !== after : before === after;
}

/** True when the program matches anywhere in the input. */
function search(program: Instruction[], input: string): boolean {
  const seenAt = new Int32Array(program.length).fill(-1);
  let current: number[] = [];
  let next: number[] = [];
  const stack: number[] = [];

  // Follows the instructions that consume nothing. Returns true when a match was reached.
  const add = (list: number[], start: number, position: number): boolean => {
    stack.push(start);
    while (stack.length > 0) {
      const pc = stack.pop() ?? 0;
      if (seenAt[pc] === position) continue;
      seenAt[pc] = position;
      const instruction = program[pc];
      if (!instruction) continue;
      switch (instruction.op) {
        case 'jump':
          stack.push(instruction.to);
          break;
        case 'split':
          stack.push(instruction.second, instruction.first);
          break;
        case 'assert':
          if (holds(instruction.kind, input, position)) stack.push(pc + 1);
          break;
        case 'match':
          stack.length = 0;
          return true;
        default:
          list.push(pc);
      }
    }
    return false;
  };

  for (let position = 0; position <= input.length; position += 1) {
    // A new attempt starts at every position because patterns are not anchored unless they say so.
    if (add(current, 0, position)) return true;
    if (position === input.length) break;
    const code = input.charCodeAt(position);
    for (const pc of current) {
      const instruction = program[pc];
      if (!instruction) continue;
      const consumed =
        instruction.op === 'char'
          ? instruction.code === code
          : instruction.op === 'set' && inRanges(instruction.ranges, code) !== instruction.negated;
      if (consumed && add(next, pc + 1, position + 1)) return true;
    }
    current = next;
    next = [];
  }
  return false;
}

/** Compiles one caller-supplied path filter, or answers 400 saying what is wrong with it. */
export function compilePathPattern(source: string, field: string): PathPattern {
  if (source.length === 0) throw new BadRequest(`${field} must not be empty.`);
  if (source.length > LIMITS.pathPatternMaxLength) {
    throw new BadRequest(`${field} is longer than ${LIMITS.pathPatternMaxLength} characters.`);
  }
  let program: Instruction[];
  try {
    program = compile(new Parser(source).parse());
  } catch (error) {
    throw new BadRequest(
      `${field} is not a usable regular expression: it has ${(error as Error).message}. ` +
        'Patterns are regular expressions tested against the URL path, for example "^/blog/" or "\\.pdf$".',
    );
  }
  return { source, test: (path) => search(program, path) };
}
