import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'tabdock';

let cachedRoot: string | null = null;

/** The package root, found by walking up from this file so it works from source and from a build. */
export function packageRoot(): string {
  if (cachedRoot) return cachedRoot;
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest)) {
      try {
        if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name === PACKAGE_NAME) {
          cachedRoot = directory;
          return directory;
        }
      } catch {
        // Keep looking further up.
      }
    }
    directory = dirname(directory);
  }
  throw new Error('Could not locate the package root.');
}

export function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as { version?: string };
  return manifest.version ?? '0.0.0';
}

/** Directory of a group of static pages, e.g. `staticDir('docs')`. */
export function staticDir(...segments: string[]): string {
  return join(packageRoot(), 'src', 'static', ...segments);
}

/** Version of an installed dependency, or null when it is not installed. */
export function dependencyVersion(name: string): string | null {
  try {
    const manifest = join(packageRoot(), 'node_modules', ...name.split('/'), 'package.json');
    return (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}
