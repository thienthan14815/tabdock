import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Folder inside a browser's data directory that receives downloads nobody asked to handle. */
export const DOWNLOADS_FOLDER = 'Downloads';

/**
 * Points the profile's default download location inside its own data directory.
 *
 * A browser that was given no download instructions saves files to the operating-system user's
 * Downloads folder, where files from every client would pile up and outlive their browser. Inside
 * the data directory they are removed together with it. The browser reads this file only at
 * start-up, so it must be written before the process is launched.
 */
export async function seedProfileDefaults(userDataDir: string): Promise<void> {
  const profile = join(userDataDir, 'Default');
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

  const target = join(userDataDir, DOWNLOADS_FOLDER);
  const current = preferences.download;
  const download = typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : {};
  if (download.default_directory === target && download.prompt_for_download === false) return;

  preferences.download = { ...download, default_directory: target, prompt_for_download: false };
  await mkdir(profile, { recursive: true });
  await writeFile(file, JSON.stringify(preferences));
}
