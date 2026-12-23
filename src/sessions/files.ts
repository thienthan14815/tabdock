import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BadRequest } from '../errors.ts';

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const TEMPORARY_SUFFIX = '.tmp';
const RENAME_ATTEMPTS = 10;
const RENAME_RETRY_MS = 50;

export type JsonFile = { status: 'ok'; value: unknown } | { status: 'missing' | 'unreadable' | 'malformed' };

/** Creates a directory only its owner can enter, on platforms that have such a thing. */
export async function ensurePrivateDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
}

/** Joins `segments` onto `root` and refuses a result that is not strictly inside it. */
export function resolveInside(root: string, ...segments: string[]): string {
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const offset = relative(base, target);
  if (offset === '' || isAbsolute(offset) || offset.split(/[\\/]/)[0] === '..') {
    throw new BadRequest('That name cannot be used as a storage location.');
  }
  return target;
}

function isTransient(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

async function renameOver(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      // Windows refuses the swap while a scanner or indexer briefly holds the destination open.
      if (attempt >= RENAME_ATTEMPTS || !isTransient(error)) throw error;
      await delay(RENAME_RETRY_MS);
    }
  }
}

/**
 * Replaces a JSON file in one step, so a reader sees the old document or the new one and never a
 * half-written mix. These files hold cookies and session secrets, hence the owner-only mode.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString('hex')}${TEMPORARY_SUFFIX}`;
  try {
    const handle = await open(temporary, 'wx', FILE_MODE);
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameOver(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readJsonFile(path: string): Promise<JsonFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    return { status: 'ok', value: JSON.parse(text) as unknown };
  } catch {
    return { status: 'malformed' };
  }
}

/** Deletes a file or directory tree. Returns false when something still holds it open. */
export async function removeTree(path: string): Promise<boolean> {
  try {
    await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    return true;
  } catch {
    return false;
  }
}

/** True for a file an interrupted `writeJsonAtomic` left behind. */
export function isTemporaryFile(name: string): boolean {
  return name.endsWith(TEMPORARY_SUFFIX);
}
