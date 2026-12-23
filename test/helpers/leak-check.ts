import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { AppServices } from '../../src/core/services.ts';

const run = promisify(execFile);

/** Command lines of running processes that mention `marker`. */
export async function processesMentioning(marker: string): Promise<string[]> {
  try {
    if (process.platform === 'win32') {
      const script =
        'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*' +
        marker.replace(/[^A-Za-z0-9_-]/g, '') +
        '*" -and $_.Name -ne "powershell.exe" } | ForEach-Object { $_.Name + " " + $_.ProcessId }';
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: 30_000,
      });
      return stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    }
    const { stdout } = await run('ps', ['-eo', 'pid,args'], { timeout: 30_000 });
    return stdout.split('\n').filter((line) => line.includes(marker) && !line.includes('ps -eo'));
  } catch {
    return [];
  }
}

async function entries(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    return [];
  }
}

/**
 * Fails when the server left something behind: a tracked browser, a temporary browser directory,
 * or an operating-system process started with a path inside this server's data directory.
 */
export async function assertNoLeaks(services: AppServices, dataDir: string): Promise<void> {
  assert.equal(services.browsers.list().length, 0, 'browsers are still tracked after shutdown');

  const marker = basename(dataDir);
  // On Windows a tree kill can miss a helper process the browser starts while the kill is walking
  // the tree. Such a helper exits on its own once it notices its parent is gone, which has been
  // seen to take about fifteen seconds.
  const deadline = Date.now() + 30_000;
  let processes: string[] = [];
  let leftovers: string[] = [];
  for (;;) {
    leftovers = await entries(join(dataDir, 'tmp'));
    processes = await processesMentioning(marker);
    if ((leftovers.length === 0 && processes.length === 0) || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.deepEqual(leftovers, [], 'temporary browser directories were not removed');
  assert.deepEqual(processes, [], 'browser processes are still running');
}
