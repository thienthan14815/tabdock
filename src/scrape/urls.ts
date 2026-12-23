/** Parses an absolute http(s) URL without credentials, or returns null. */
export function parseHttpUrl(value: unknown, base?: string): URL | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '' || url.hostname === '') return null;
  return url;
}

/** The form used to recognise a URL that was already seen: no fragment, optionally no query. */
export function canonicalUrl(url: URL, options: { dropQuery?: boolean } = {}): string {
  const copy = new URL(url.href);
  copy.hash = '';
  if (options.dropQuery) copy.search = '';
  return copy.href;
}

/** The host name without a leading `www.`, which by convention names the same site. */
function bareHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

export interface SiteScope {
  /** True for the start host, with or without `www.`, on the start URL's port. */
  isSameSite(url: URL): boolean;
  /** True for the start host and every host below it, on the start URL's port. */
  isUnderParent(url: URL): boolean;
}

/**
 * Describes which hosts belong to the site a request started from. The port is part of a site;
 * the scheme is not, so a site that moves its visitors from http to https stays one site.
 */
export function siteScope(start: URL): SiteScope {
  const host = bareHost(start);
  return {
    isSameSite: (url) => url.port === start.port && bareHost(url) === host,
    isUnderParent: (url) =>
      url.port === start.port && (bareHost(url) === host || url.hostname.toLowerCase().endsWith(`.${host}`)),
  };
}

/** The part of a URL that crawl path filters see: the path alone, without one trailing slash. */
export function pathForMatching(url: URL): string {
  const path = url.pathname;
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'css',
  'js',
  'mjs',
  'map',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'zip',
  'gz',
  'tgz',
  'tar',
  'bz2',
  '7z',
  'rar',
  'exe',
  'msi',
  'dmg',
  'pkg',
  'deb',
  'rpm',
  'apk',
  'iso',
  'bin',
  'mp3',
  'mp4',
  'm4a',
  'm4v',
  'mov',
  'avi',
  'mkv',
  'webm',
  'wav',
  'ogg',
  'flac',
]);

/** True for links that point at files a crawler has no use for, judged by the extension alone. */
export function looksLikeAsset(url: URL): boolean {
  const name = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
