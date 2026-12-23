const FALLBACK_NAME = 'download';
const MAX_NAME_LENGTH = 200;

/** A file name with nothing that could be read as a path, a control character or a quote. */
export function safeFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\p{Cc}/gu, '')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  return cleaned === '' ? FALLBACK_NAME : cleaned;
}

/** A `Content-Disposition` value that offers the body as a file, with a plain-ASCII fallback name. */
export function attachment(name: string): string {
  const fileName = safeFileName(name);
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
