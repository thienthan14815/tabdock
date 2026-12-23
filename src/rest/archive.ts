import { createHash } from 'node:crypto';
import { zip, type Zippable } from 'fflate';

const RESOURCE_ROOT = 'resources';
const MAX_SEGMENT_LENGTH = 80;
const MAX_DEPTH = 12;
/** Device names Windows refuses as file names, with or without an extension. */
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

/**
 * Reduces one piece of a URL to a harmless file-system name: only letters, digits, `.`, `_` and
 * `-` survive, and it can never contain `..`, be `.`, be hidden, or end in a dot.
 */
function cleanSegment(raw: string): string {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    // Not valid percent-encoding; the raw text is cleaned as it is.
  }
  const cleaned = text
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .slice(0, MAX_SEGMENT_LENGTH)
    .replace(/^\./, '_')
    .replace(/\.$/, '_');
  return RESERVED_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
}

function splitExtension(name: string): [stem: string, extension: string] {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

/**
 * Where a resource is stored inside an export archive: `resources/<host>/<path>`. The result is
 * always a relative path of cleaned segments, whatever the URL contains.
 */
export function archiveEntryName(resourceUrl: URL): string {
  const host = cleanSegment(resourceUrl.port ? `${resourceUrl.hostname}_${resourceUrl.port}` : resourceUrl.hostname);
  const parts = resourceUrl.pathname
    .split('/')
    .map(cleanSegment)
    .filter((part) => part !== '')
    .slice(-MAX_DEPTH);
  if (parts.length === 0 || resourceUrl.pathname.endsWith('/')) parts.push('index');

  if (resourceUrl.search !== '') {
    // Two URLs that differ only in their query are different resources and need different names.
    const digest = createHash('sha256').update(resourceUrl.search).digest('hex').slice(0, 8);
    const [stem, extension] = splitExtension(parts[parts.length - 1] ?? 'index');
    parts[parts.length - 1] = `${stem}_${digest}${extension}`;
  }
  return [RESOURCE_ROOT, host === '' ? '_' : host, ...parts].join('/');
}

/** Collects the files of an archive and keeps their names from colliding once extracted. */
export class Archive {
  readonly #files = new Map<string, Uint8Array>();
  /** Lower-cased, because the archive may be extracted onto a case-insensitive file system. */
  readonly #taken = new Set<string>();
  readonly #folders = new Set<string>();
  #bytes = 0;

  get size(): number {
    return this.#files.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** Stores a file under `name`, or a close variant when that name is in use, and returns the name used. */
  add(name: string, content: Uint8Array): string {
    const used = this.#claim(name);
    this.#files.set(used, content);
    this.#bytes += content.byteLength;
    return used;
  }

  build(): Promise<Uint8Array> {
    const entries: Zippable = Object.fromEntries(this.#files);
    return new Promise<Uint8Array>((resolve, reject) => {
      zip(entries, { level: 6 }, (error, data) => (error ? reject(error) : resolve(data)));
    });
  }

  #claim(name: string): string {
    const segments = name.split('/');
    const folders = segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join('/'));
    // A file cannot live under a path that is itself a file; such an entry moves next to it instead.
    const blocked = folders.some((folder) => this.#taken.has(folder.toLowerCase()));
    const base = blocked ? `${RESOURCE_ROOT}/${segments.slice(1).join('_')}` : name;
    const folder = base.slice(0, base.lastIndexOf('/') + 1);
    const [stem, extension] = splitExtension(base.slice(folder.length));

    let candidate = base;
    for (let attempt = 1; this.#isUsed(candidate); attempt += 1) candidate = `${folder}${stem}_${attempt}${extension}`;

    this.#taken.add(candidate.toLowerCase());
    const parts = candidate.split('/');
    for (let depth = 1; depth < parts.length; depth += 1)
      this.#folders.add(parts.slice(0, depth).join('/').toLowerCase());
    return candidate;
  }

  #isUsed(name: string): boolean {
    const key = name.toLowerCase();
    return this.#taken.has(key) || this.#folders.has(key);
  }
}
