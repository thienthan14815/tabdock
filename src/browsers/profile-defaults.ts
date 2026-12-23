import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Folder inside a browser's data directory that receives downloads nobody asked to handle. */
export const DOWNLOADS_FOLDER = 'Downloads';

/** Where the browser keeps the tabs of its last run. Builds differ in which of the two they read. */
const SAVED_TABS_FOLDERS = ['Sessions', 'Sessions_Encrypted'];

/** The start-up setting under which the browser keeps cookies that carry no expiry date. */
const CONTINUE_LAST_RUN = 1;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Prepares the profile of a data directory before its browser starts. The browser reads these files
 * only at start-up, so this must finish before the process is launched.
 *
 * Downloads go inside the data directory. A browser that was given no download instructions saves
 * files to the operating-system user's Downloads folder, where files from every client would pile
 * up and outlive their browser. Inside the data directory they are removed together with it.
 *
 * A directory that outlives its browser brings back what was stored and nothing else. The browser
 * keeps cookies without an expiry date across a restart only when it is set to continue its last
 * run, and that setting also reopens the last run's tabs: pages would reload before any client
 * asked for them and pile up from one process to the next. So the setting is switched on and the
 * saved tabs are removed.
 */
export async function seedProfileDefaults(userDataDir: string, outlivesBrowser: boolean): Promise<void> {
  const profile = join(userDataDir, 'Default');
  if (outlivesBrowser) {
    await Promise.all(
      SAVED_TABS_FOLDERS.map((folder) =>
        rm(join(profile, folder), { recursive: true, force: true }).catch(() => undefined),
      ),
    );
  }

  const file = join(profile, 'Preferences');
  let preferences: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    preferences = parsed as Record<string, unknown>;
  } catch (error) {
    // A missing file is a new profile. Anything else is the browser's to repair; leave it alone.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }

  let changed = false;
  const target = join(userDataDir, DOWNLOADS_FOLDER);
  const download = asRecord(preferences.download);
  if (download.default_directory !== target || download.prompt_for_download !== false) {
    preferences.download = { ...download, default_directory: target, prompt_for_download: false };
    changed = true;
  }
  const session = asRecord(preferences.session);
  if (outlivesBrowser && session.restore_on_startup !== CONTINUE_LAST_RUN) {
    preferences.session = { ...session, restore_on_startup: CONTINUE_LAST_RUN };
    changed = true;
  }
  if (!changed) return;

  await mkdir(profile, { recursive: true });
  await writeFile(file, JSON.stringify(preferences));
}
