import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { Conflict, NotFound, ServerError, TooManyRequests } from '../errors.ts';
import type { Logger } from '../logger.ts';
import {
  ensurePrivateDir,
  isTemporaryFile,
  readJsonFile,
  removeTree,
  resolveInside,
  writeJsonAtomic,
} from './files.ts';
import {
  assertProfileName,
  describeDomainAuth,
  normalizeState,
  summarizeDomains,
  withoutDomains,
  type DomainAuth,
  type DomainSummary,
  type ProfileState,
} from './profile-state.ts';

/** Each profile is a file of up to two megabytes that is read in full when the server starts. */
export const MAX_PROFILES = 100;

const FILE_VERSION = 1;
const PROFILE_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;

/** How a client-side tool gathered an uploaded state. Stored and returned, never interpreted. */
export interface CaptureSettings {
  browser?: string;
  profile?: string;
  profileDir?: string;
  excludeDomains?: string[];
  onlyDomains?: string[];
  keepDomains?: string[];
  autoFit?: boolean;
  passwordStore?: string;
  cliVersion?: string;
}

/** A profile as listings describe it: counts and dates, never cookie values. */
export interface ProfileInfo {
  id: string;
  name: string;
  cookieCount: number;
  originCount: number;
  captureSettings: CaptureSettings;
  domainAuth: DomainAuth[];
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredProfile {
  version: number;
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  captureSettings: CaptureSettings;
  state: ProfileState;
}

/** What stays in memory per profile. The state itself is read from disk when it is needed. */
interface Entry {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  captureSettings: CaptureSettings;
  cookieCount: number;
  originCount: number;
  domains: DomainSummary[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStored(value: unknown, id: string): StoredProfile | null {
  if (!isRecord(value) || value.version !== FILE_VERSION || value.id !== id) return null;
  const { name, createdAt, updatedAt, lastUsedAt, captureSettings } = value;
  if (typeof name !== 'string' || typeof createdAt !== 'number' || typeof updatedAt !== 'number') return null;
  if (lastUsedAt !== null && typeof lastUsedAt !== 'number') return null;
  try {
    return {
      version: FILE_VERSION,
      id,
      name: assertProfileName(name),
      createdAt,
      updatedAt,
      lastUsedAt,
      captureSettings: isRecord(captureSettings) ? (captureSettings as CaptureSettings) : {},
      state: normalizeState(value.state).state,
    };
  } catch {
    return null;
  }
}

function toEntry(stored: StoredProfile): Entry {
  return {
    id: stored.id,
    name: stored.name,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    lastUsedAt: stored.lastUsedAt,
    captureSettings: stored.captureSettings,
    cookieCount: stored.state.cookies.length,
    originCount: stored.state.origins.length,
    domains: summarizeDomains(stored.state),
  };
}

function describe(entry: Entry): ProfileInfo {
  return {
    id: entry.id,
    name: entry.name,
    cookieCount: entry.cookieCount,
    originCount: entry.originCount,
    captureSettings: entry.captureSettings,
    domainAuth: describeDomainAuth(entry.domains, Date.now()),
    lastUsedAt: entry.lastUsedAt === null ? null : new Date(entry.lastUsedAt).toISOString(),
    createdAt: new Date(entry.createdAt).toISOString(),
    updatedAt: new Date(entry.updatedAt).toISOString(),
  };
}

/**
 * Saved login profiles on disk, one file each, named by a server-generated id so that a profile
 * name never becomes part of a path. Operations run one at a time, which keeps a read-modify-write
 * (marking a profile as used, for example) from overwriting a newer state.
 */
export class ProfileStore {
  readonly #root: string;
  readonly #logger: Logger;
  readonly #entries = new Map<string, Entry>();
  #loaded = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(root: string, logger: Logger) {
    this.#root = root;
    this.#logger = logger;
  }

  list(): Promise<ProfileInfo[]> {
    return this.#exclusive(async () =>
      [...this.#entries.values()].sort((a, b) => a.name.localeCompare(b.name)).map(describe),
    );
  }

  get(name: string): Promise<ProfileInfo> {
    return this.#exclusive(async () => describe(this.#require(name)));
  }

  has(name: string): Promise<boolean> {
    return this.#exclusive(async () => this.#entries.has(name));
  }

  /** Stores a new profile. Fails when the name is taken. */
  create(name: string, state: ProfileState, captureSettings: CaptureSettings = {}): Promise<ProfileInfo> {
    return this.#exclusive(() => this.#create(name, state, captureSettings));
  }

  /** Replaces the state of an existing profile. `captureSettings` is kept when not given. */
  replace(name: string, state: ProfileState, captureSettings?: CaptureSettings): Promise<ProfileInfo> {
    return this.#exclusive(() => this.#replace(name, state, captureSettings));
  }

  /** Stores a state captured from a browser, replacing an existing profile only when asked to. */
  save(name: string, state: ProfileState, overwrite: boolean): Promise<ProfileInfo> {
    return this.#exclusive(async () => {
      if (!this.#entries.has(name)) return this.#create(name, state, {});
      if (!overwrite) throw new Conflict(`A profile named "${name}" already exists.`);
      return this.#replace(name, state, undefined);
    });
  }

  rename(name: string, newName: string): Promise<ProfileInfo> {
    return this.#exclusive(async () => {
      const entry = this.#require(name);
      if (newName === name) return describe(entry);
      if (this.#entries.has(newName)) throw new Conflict(`A profile named "${newName}" already exists.`);
      const stored = await this.#read(entry);
      const renamed = await this.#write({ ...stored, name: newName, updatedAt: Date.now() });
      this.#entries.delete(name);
      return describe(renamed);
    });
  }

  remove(name: string): Promise<void> {
    return this.#exclusive(async () => {
      const entry = this.#require(name);
      if (!(await removeTree(this.#file(entry.id)))) throw new ServerError('The profile could not be deleted.');
      this.#entries.delete(name);
    });
  }

  /** Forgets the saved logins of the given hosts within one profile. */
  removeDomains(name: string, domains: readonly string[]): Promise<ProfileInfo> {
    return this.#exclusive(async () => {
      const stored = await this.#read(this.#require(name));
      const state = withoutDomains(stored.state, domains);
      return describe(await this.#write({ ...stored, state, updatedAt: Date.now() }));
    });
  }

  read(name: string): Promise<ProfileState> {
    return this.#exclusive(async () => (await this.#read(this.#require(name))).state);
  }

  /** Reads a profile for loading into a browser and records the moment of use. */
  use(name: string): Promise<ProfileState> {
    return this.#exclusive(async () => {
      const stored = await this.#read(this.#require(name));
      await this.#write({ ...stored, lastUsedAt: Date.now() });
      return stored.state;
    });
  }

  /** Resolves when every operation already under way has finished. */
  async close(): Promise<void> {
    await this.#queue;
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      await this.#load();
      return work();
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  #file(id: string): string {
    return resolveInside(this.#root, `${id}.json`);
  }

  #require(name: string): Entry {
    const entry = this.#entries.get(name);
    if (!entry) throw new NotFound(`No saved profile is named "${name}".`);
    return entry;
  }

  async #create(name: string, state: ProfileState, captureSettings: CaptureSettings): Promise<ProfileInfo> {
    if (this.#entries.has(name)) throw new Conflict(`A profile named "${name}" already exists.`);
    if (this.#entries.size >= MAX_PROFILES) {
      throw new TooManyRequests(
        `The server already holds ${MAX_PROFILES} profiles, which is its limit. Delete one first.`,
      );
    }
    const now = Date.now();
    const stored: StoredProfile = {
      version: FILE_VERSION,
      id: randomUUID(),
      name,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
      captureSettings,
      state,
    };
    return describe(await this.#write(stored));
  }

  async #replace(
    name: string,
    state: ProfileState,
    captureSettings: CaptureSettings | undefined,
  ): Promise<ProfileInfo> {
    const stored = await this.#read(this.#require(name));
    return describe(
      await this.#write({
        ...stored,
        state,
        captureSettings: captureSettings ?? stored.captureSettings,
        updatedAt: Date.now(),
      }),
    );
  }

  async #read(entry: Entry): Promise<StoredProfile> {
    const file = await readJsonFile(this.#file(entry.id));
    const stored = file.status === 'ok' ? readStored(file.value, entry.id) : null;
    if (!stored) throw new ServerError(`The stored data of profile "${entry.name}" could not be read.`);
    return stored;
  }

  async #write(stored: StoredProfile): Promise<Entry> {
    await writeJsonAtomic(this.#file(stored.id), stored);
    const entry = toEntry(stored);
    this.#entries.set(entry.name, entry);
    return entry;
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    this.#entries.clear();
    await ensurePrivateDir(this.#root);
    for (const name of await readdir(this.#root)) {
      if (isTemporaryFile(name)) {
        await removeTree(resolveInside(this.#root, name));
        continue;
      }
      const id = PROFILE_FILE.exec(name)?.[1];
      if (!id) continue;
      const file = await readJsonFile(this.#file(id));
      const stored = file.status === 'ok' ? readStored(file.value, id) : null;
      // An operator may be able to repair such a file; it is skipped, never deleted.
      if (!stored || this.#entries.has(stored.name)) {
        this.#logger.warn('A stored profile is unreadable or duplicates another and was skipped', { file: name });
        continue;
      }
      this.#entries.set(stored.name, toEntry(stored));
    }
    this.#loaded = true;
  }
}
