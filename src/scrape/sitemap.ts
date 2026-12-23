import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { isAbortError } from '../errors.ts';
import { guardedFetch } from '../net/guarded-fetch.ts';
import type { UrlGuard } from '../net/url-guard.ts';
import { LIMITS } from './limits.ts';
import { parseHttpUrl } from './urls.ts';

const gunzipAsync = promisify(gunzip);

export interface SitemapContent {
  kind: 'index' | 'urls';
  locations: string[];
}

export interface SitemapSurvey {
  /** Page URLs in the order they were read, without duplicates. */
  urls: string[];
  /** True when at least one sitemap file could be read. */
  found: boolean;
  /** True when a limit stopped the reading early. */
  truncated: boolean;
}

export interface SitemapFetchOptions {
  signal: AbortSignal;
  headers: Record<string, string>;
  /** Stop once this many URLs are known. */
  maxUrls: number;
  /** Keeps only URLs the caller is interested in; applied before `maxUrls`. */
  accept?: (url: URL) => boolean;
}

const XML_ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };

function decodeXmlText(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('<![CDATA[') && text.endsWith(']]>')) text = text.slice(9, -3).trim();
  return text.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity] ?? entity);
}

/**
 * Reads the `<loc>` values of a sitemap or sitemap index, or the lines of a plain-text sitemap.
 * It scans for the tags instead of parsing XML: the files can be large and come from the site
 * being mapped, and only this one element matters.
 */
export function parseSitemap(text: string, maxLocations: number): SitemapContent {
  if (!text.includes('<')) {
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    return { kind: 'urls', locations: lines.slice(0, maxLocations) };
  }

  const lower = text.toLowerCase();
  const kind = lower.includes('<sitemapindex') ? 'index' : 'urls';
  const locations: string[] = [];
  let position = 0;
  while (locations.length < maxLocations) {
    const open = lower.indexOf('<loc', position);
    if (open === -1) break;
    const start = lower.indexOf('>', open);
    if (start === -1) break;
    const end = lower.indexOf('</loc', start);
    if (end === -1) break;
    // `<loc` also begins other element names; only an exact `<loc>` or `<loc ...>` counts.
    const afterName = lower[open + 4];
    if (afterName === '>' || afterName === ' ' || afterName === '\t' || afterName === '\n' || afterName === '\r') {
      const value = decodeXmlText(text.slice(start + 1, end));
      if (value !== '') locations.push(value);
    }
    position = end + 5;
  }
  return { kind, locations };
}

function isGzip(body: Buffer): boolean {
  return body.length > 2 && body[0] === 0x1f && body[1] === 0x8b;
}

interface Reader {
  bytesLeft: number;
  filesLeft: number;
  truncated: boolean;
}

async function readSitemap(
  guard: UrlGuard,
  url: string,
  options: SitemapFetchOptions,
  reader: Reader,
): Promise<SitemapContent | null> {
  if (reader.filesLeft <= 0 || reader.bytesLeft <= 0) {
    reader.truncated = true;
    return null;
  }
  reader.filesLeft -= 1;
  try {
    const response = await guardedFetch(guard, url, {
      signal: options.signal,
      headers: options.headers,
      timeoutMs: LIMITS.sitemapTimeoutMs,
      maxBytes: Math.min(LIMITS.sitemapFileMaxBytes, reader.bytesLeft),
    });
    if (response.status < 200 || response.status > 299) return null;
    if (response.truncated) reader.truncated = true;
    let body = response.body;
    if (isGzip(body)) {
      // A truncated archive cannot be unpacked, and the unpacked size is capped like any other file.
      if (response.truncated) return null;
      body = await gunzipAsync(body, { maxOutputLength: Math.min(LIMITS.sitemapFileMaxBytes * 3, reader.bytesLeft) });
    }
    reader.bytesLeft -= body.length;
    return parseSitemap(body.toString('utf8'), LIMITS.sitemapMaxLocations);
  } catch (error) {
    if (options.signal.aborted || isAbortError(error)) throw error;
    return null;
  }
}

/**
 * Reads the given sitemaps and, one level deep, the sitemaps an index points at. Unreadable files
 * are skipped. Every request goes through the URL guard.
 */
export async function surveySitemaps(
  guard: UrlGuard,
  candidates: readonly string[],
  options: SitemapFetchOptions,
): Promise<SitemapSurvey> {
  const reader: Reader = {
    bytesLeft: LIMITS.sitemapTotalMaxBytes,
    filesLeft: LIMITS.sitemapMaxFiles,
    truncated: false,
  };
  const seen = new Set<string>();
  const urls: string[] = [];
  let found = false;

  const collect = (locations: string[]): void => {
    for (const location of locations) {
      if (urls.length >= options.maxUrls) {
        reader.truncated = true;
        return;
      }
      const url = parseHttpUrl(location);
      if (!url || seen.has(url.href)) continue;
      seen.add(url.href);
      if (options.accept && !options.accept(url)) continue;
      urls.push(url.href);
    }
  };

  const visited = new Set<string>();
  for (const candidate of candidates) {
    if (urls.length >= options.maxUrls) break;
    if (visited.has(candidate)) continue;
    visited.add(candidate);
    const content = await readSitemap(guard, candidate, options, reader);
    if (!content) continue;
    found = true;
    if (content.kind === 'urls') {
      collect(content.locations);
      continue;
    }
    for (const child of content.locations) {
      if (urls.length >= options.maxUrls) break;
      const childUrl = parseHttpUrl(child);
      if (!childUrl || visited.has(childUrl.href)) continue;
      visited.add(childUrl.href);
      const nested = await readSitemap(guard, childUrl.href, options, reader);
      // Indexes inside an index are not followed: one level is enough for real sites and bounds the work.
      if (nested?.kind === 'urls') collect(nested.locations);
    }
  }
  return { urls, found, truncated: reader.truncated };
}

/** Where to look for a site's sitemaps: what robots.txt advertises, or the two conventional names. */
export function sitemapCandidates(origin: string, advertised: readonly string[]): string[] {
  const listed = advertised
    .map((entry) => parseHttpUrl(entry, origin)?.href)
    .filter((entry): entry is string => entry !== undefined);
  return listed.length > 0 ? listed : [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
}
