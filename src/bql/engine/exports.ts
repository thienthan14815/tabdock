import { StepError } from '../errors.ts';
import { MAX_EXPORTS, MAX_EXPORT_CHARS } from '../limits.ts';

export type ExportValue = string | number | boolean;

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** Values remembered by `@export`, and the `${name}` substitution into later arguments. */
export class ExportStore {
  readonly #values = new Map<string, ExportValue | undefined>();

  /**
   * Notes that a step is about to export `name`. Should that step fail, references to the name
   * read "undefined" rather than staying as written, which tells the two cases apart.
   */
  declare(name: string): void {
    if (this.#values.has(name)) return;
    if (this.#values.size >= MAX_EXPORTS) throw new StepError(`At most ${MAX_EXPORTS} values can be exported.`);
    this.#values.set(name, undefined);
  }

  set(name: string, value: ExportValue): void {
    if (typeof value === 'string' && value.length > MAX_EXPORT_CHARS) {
      throw new StepError(`The value exported as "${name}" is longer than ${MAX_EXPORT_CHARS} characters.`);
    }
    if (!this.#values.has(name) && this.#values.size >= MAX_EXPORTS) {
      throw new StepError(`At most ${MAX_EXPORTS} values can be exported.`);
    }
    this.#values.set(name, value);
  }

  get(name: string): ExportValue | undefined {
    return this.#values.get(name);
  }

  /** Replaces `${name}` in every string of an argument value. Unknown names are left alone. */
  substitute<T>(value: T): T {
    if (this.#values.size === 0) return value;
    return this.#walk(value) as T;
  }

  #walk(value: unknown): unknown {
    if (typeof value === 'string') {
      if (!value.includes('${')) return value;
      return value.replace(REFERENCE, (match, name: string) =>
        this.#values.has(name) ? String(this.#values.get(name)) : match,
      );
    }
    if (Array.isArray(value)) return value.map((item) => this.#walk(item));
    if (isPlainObject(value)) {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) copy[key] = this.#walk(item);
      return copy;
    }
    return value;
  }
}
