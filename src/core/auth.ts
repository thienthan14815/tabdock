import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export function extractToken(req: IncomingMessage, url: URL): string | null {
  const fromQuery = url.searchParams.get('token');
  if (fromQuery) return fromQuery;

  const header = req.headers.authorization?.trim();
  if (!header) return null;

  const separator = header.indexOf(' ');
  if (separator === -1) return header;

  const scheme = header.slice(0, separator).toLowerCase();
  const value = header.slice(separator + 1).trim();
  if (scheme === 'bearer') return value || null;
  if (scheme === 'basic') {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon === -1) return decoded || null;
    return decoded.slice(0, colon) || decoded.slice(colon + 1) || null;
  }
  return null;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Compares fixed-length digests so the comparison time does not depend on the token. */
export function tokenMatches(expected: string, provided: string | null): boolean {
  if (provided === null) return false;
  return timingSafeEqual(digest(expected), digest(provided));
}
