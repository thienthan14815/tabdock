import type { JsonSchema } from '../core/validate.ts';
import { BadRequest } from '../errors.ts';
import type { UrlGuard } from '../net/url-guard.ts';
import { assertSelectors, type ContentOptions } from './html.ts';
import { LIMITS } from './limits.ts';
import { parseHttpUrl } from './urls.ts';

/** Schema fragments shared by the request bodies of this module. */

export const HEADERS_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'Extra request headers. Credentials and connection headers are not forwarded.',
  maxProperties: 200,
  additionalProperties: { type: 'string' },
};

export const SELECTOR_LIST_SCHEMA: JsonSchema = {
  type: 'array',
  maxItems: LIMITS.maxSelectors,
  items: { type: 'string', minLength: 1, maxLength: LIMITS.maxSelectorLength },
};

export const PROXY_SCHEMA: JsonSchema = {
  enum: ['datacenter', 'residential'],
  description: 'Always refused: this server has no proxy network.',
};

export const SCREENSHOT_OPTIONS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fullPage: { type: 'boolean', description: 'Capture the whole page instead of the viewport. Default true.' },
    type: { enum: ['png', 'jpeg'] },
    quality: { type: 'integer', minimum: 1, maximum: 100, description: 'JPEG only.' },
    viewport: {
      type: 'object',
      additionalProperties: false,
      required: ['width', 'height'],
      properties: {
        width: { type: 'integer', minimum: 1, maximum: 4096 },
        height: { type: 'integer', minimum: 1, maximum: 4096 },
      },
    },
  },
};

export const WEBHOOK_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: { type: 'string', maxLength: 2048 },
    events: {
      type: 'array',
      items: { enum: ['page', 'completed', 'failed'] },
      description: 'Defaults to ["completed"].',
    },
  },
};

export interface ScreenshotSettings {
  fullPage: boolean;
  type: 'png' | 'jpeg';
  quality: number | null;
  viewport: { width: number; height: number } | null;
}

export interface ScreenshotInput {
  fullPage?: boolean;
  type?: 'png' | 'jpeg';
  quality?: number;
  viewport?: { width: number; height: number };
}

export type WebhookEvent = 'page' | 'completed' | 'failed';

export interface WebhookInput {
  url: string;
  events?: WebhookEvent[];
}

export interface WebhookTarget {
  url: string;
  events: WebhookEvent[];
}

export interface ContentInput {
  onlyMainContent?: boolean;
  includeTags?: string[];
  excludeTags?: string[];
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Bodies name a proxy tier of a hosted proxy network; there is none here, so the field is refused. */
export function refuseProxy(proxy: unknown, field = 'proxy'): void {
  if (proxy === undefined) return;
  throw new BadRequest(
    `"${field}" is not supported: this server has no built-in proxy network and sends requests directly.`,
  );
}

export function screenshotSettings(input: ScreenshotInput | undefined, formats: readonly string[]): ScreenshotSettings {
  if (input !== undefined && !formats.includes('screenshot')) {
    throw new BadRequest('"screenshotOptions" is only valid when "formats" contains "screenshot".');
  }
  const type = input?.type ?? 'png';
  if (input?.quality !== undefined && type !== 'jpeg') {
    throw new BadRequest('"screenshotOptions.quality" only applies to the "jpeg" type.');
  }
  return {
    fullPage: input?.fullPage ?? true,
    type,
    quality: input?.quality ?? null,
    viewport: input?.viewport ?? null,
  };
}

/**
 * Resolves the three content-selection fields into one consistent set. Selecting elements to keep
 * excludes both other mechanisms; asking for main content explicitly together with it is an error.
 */
export function contentOptions(
  input: ContentInput,
  defaults: { onlyMainContent: boolean; stripNonContentTags: boolean; removeBase64Images?: boolean },
  prefix = '',
): ContentOptions {
  const includeTags = input.includeTags ?? [];
  const excludeTags = input.excludeTags ?? [];
  if (includeTags.length > 0 && excludeTags.length > 0) {
    throw new BadRequest(`"${prefix}includeTags" and "${prefix}excludeTags" cannot be used together.`);
  }
  if (includeTags.length > 0 && input.onlyMainContent === true) {
    throw new BadRequest(`"${prefix}includeTags" cannot be combined with "${prefix}onlyMainContent": true.`);
  }
  assertSelectors(includeTags, `${prefix}includeTags`);
  assertSelectors(excludeTags, `${prefix}excludeTags`);
  return {
    onlyMainContent: includeTags.length > 0 ? false : (input.onlyMainContent ?? defaults.onlyMainContent),
    includeTags,
    excludeTags,
    stripNonContentTags: defaults.stripNonContentTags,
    removeBase64Images: defaults.removeBase64Images ?? false,
  };
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_HEADER_CHARS = /[\r\n\0]/;

/**
 * Headers that are never forwarded. Credentials are on the list because the same headers go to
 * every page of a job, whichever host it is on, and in a browser to every request a page makes,
 * other sites' scripts and images included. The fetch helper only keeps credentials from following
 * a redirect to another origin, which covers neither case.
 */
const WITHHELD_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'content-length',
  'connection',
  'proxy-connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'expect',
]);

export interface RequestHeaders {
  /** Lower-cased names. */
  headers: Record<string, string>;
  /** Names that were supplied but are not forwarded. */
  withheld: string[];
}

export function requestHeaders(input: Record<string, string> | undefined, field = 'headers'): RequestHeaders {
  const headers: Record<string, string> = {};
  const withheld: string[] = [];
  let bytes = 0;
  for (const [name, value] of Object.entries(input ?? {})) {
    if (!HEADER_NAME.test(name)) throw new BadRequest(`"${field}" contains an invalid header name.`);
    if (FORBIDDEN_HEADER_CHARS.test(value)) {
      throw new BadRequest(`"${field}.${name}" contains a line break or NUL character.`);
    }
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (bytes > LIMITS.maxHeaderBytes) {
      throw new BadRequest(`"${field}" is larger than ${LIMITS.maxHeaderBytes} bytes in total.`);
    }
    const key = name.toLowerCase();
    if (WITHHELD_HEADERS.has(key)) withheld.push(key);
    else headers[key] = value;
  }
  return { headers, withheld };
}

export function withheldHeadersWarning(withheld: readonly string[]): string | null {
  if (withheld.length === 0) return null;
  return `These request headers were not sent, because credentials and connection headers are never forwarded: ${withheld.join(', ')}.`;
}

/**
 * Checks where job notifications should go. The address is validated now so a bad one is a 400
 * instead of a silently missing notification; each delivery is checked again when it is sent.
 */
export async function webhookTarget(guard: UrlGuard, input: WebhookInput | undefined): Promise<WebhookTarget | null> {
  if (input === undefined) return null;
  const url = parseHttpUrl(input.url);
  if (!url) throw new BadRequest('"webhook.url" must be an absolute http(s) URL without credentials.');
  const verdict = await guard.check(url.href);
  if (!verdict.allowed) throw new BadRequest(`"webhook.url" is not allowed: ${verdict.reason ?? 'blocked'}`);
  const events = [...new Set<WebhookEvent>(input.events ?? ['completed'])];
  if (events.length === 0) throw new BadRequest('"webhook.events" must name at least one event.');
  return { url: url.href, events };
}
