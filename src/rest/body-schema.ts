import type { CookieParam, Protocol, Viewport } from 'puppeteer-core';
import type { JsonSchema } from '../core/validate.ts';

export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2';

export interface GotoOptionsBody {
  referer?: string;
  referrerPolicy?: string;
  timeout?: number;
  waitUntil?: WaitUntil | WaitUntil[];
}

export interface WaitForSelectorBody {
  selector: string;
  hidden?: boolean;
  visible?: boolean;
  timeout?: number;
}

export interface WaitForFunctionBody {
  fn: string;
  polling?: 'raf' | 'mutation' | number;
  timeout?: number;
}

export interface WaitForEventBody {
  event: string;
  timeout?: number;
}

export interface ScriptTagBody {
  url?: string;
  content?: string;
  type?: string;
  id?: string;
}

export interface StyleTagBody {
  url?: string;
  content?: string;
}

export interface InterceptorBody {
  pattern: string;
  response: { status?: number; headers?: Record<string, string>; contentType?: string; body?: string };
}

export interface UserAgentBody {
  userAgent?: string;
  userAgentMetadata?: Protocol.Emulation.UserAgentMetadata;
  platform?: string;
}

/** The fields every page-loading operation understands. Each one is applied by the page pipeline. */
export interface PageBody {
  url?: string;
  html?: string;
  gotoOptions?: GotoOptionsBody;
  waitForSelector?: WaitForSelectorBody;
  waitForFunction?: WaitForFunctionBody;
  waitForEvent?: WaitForEventBody;
  waitForTimeout?: number;
  addScriptTag?: ScriptTagBody[];
  addStyleTag?: StyleTagBody[];
  cookies?: CookieParam[];
  authenticate?: { username: string; password: string } | null;
  setExtraHTTPHeaders?: Record<string, string>;
  userAgent?: string | UserAgentBody;
  viewport?: Viewport | null;
  emulateMediaType?: 'screen' | 'print';
  setJavaScriptEnabled?: boolean;
  rejectResourceTypes?: string[];
  rejectRequestPattern?: string[];
  requestInterceptors?: InterceptorBody[];
  bestAttempt?: boolean;
}

const TEXT: JsonSchema = { type: 'string' };
const NON_EMPTY_TEXT: JsonSchema = { type: 'string', minLength: 1 };
const FLAG: JsonSchema = { type: 'boolean' };
const MILLISECONDS: JsonSchema = { type: 'number', minimum: 0 };
const WAIT_UNTIL: JsonSchema = { enum: ['load', 'domcontentloaded', 'networkidle0', 'networkidle2'] };
const TEXT_MAP: JsonSchema = { type: 'object', additionalProperties: TEXT };

function record(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: 'object', additionalProperties: false, required, properties };
}

/** Resource types as the browser reports them, lower-cased. */
export const RESOURCE_TYPES = [
  'cspviolationreport',
  'document',
  'eventsource',
  'fedcm',
  'fetch',
  'font',
  'image',
  'manifest',
  'media',
  'other',
  'ping',
  'prefetch',
  'preflight',
  'script',
  'signedexchange',
  'stylesheet',
  'texttrack',
  'websocket',
  'xhr',
] as const;

const BRAND_LIST: JsonSchema = { type: 'array', items: record({ brand: TEXT, version: TEXT }, ['brand', 'version']) };

const VIEWPORT_PROPERTIES: Record<string, JsonSchema> = {
  width: { type: 'integer', minimum: 1, maximum: 16_384 },
  height: { type: 'integer', minimum: 1, maximum: 16_384 },
  deviceScaleFactor: { type: 'number', minimum: 0, maximum: 10 },
  isMobile: FLAG,
  isLandscape: FLAG,
  hasTouch: FLAG,
};

const PAGE_PROPERTIES = {
  url: NON_EMPTY_TEXT,
  html: TEXT,
  gotoOptions: record({
    referer: TEXT,
    referrerPolicy: TEXT,
    timeout: MILLISECONDS,
    waitUntil: { anyOf: [WAIT_UNTIL, { type: 'array', items: WAIT_UNTIL, minItems: 1 }] },
  }),
  waitForSelector: record({ selector: NON_EMPTY_TEXT, hidden: FLAG, visible: FLAG, timeout: MILLISECONDS }, [
    'selector',
  ]),
  waitForFunction: record(
    {
      fn: NON_EMPTY_TEXT,
      polling: { anyOf: [{ enum: ['raf', 'mutation'] }, { type: 'number', exclusiveMinimum: 0 }] },
      timeout: MILLISECONDS,
    },
    ['fn'],
  ),
  waitForEvent: record({ event: NON_EMPTY_TEXT, timeout: MILLISECONDS }, ['event']),
  waitForTimeout: MILLISECONDS,
  addScriptTag: {
    type: 'array',
    items: {
      ...record({ url: NON_EMPTY_TEXT, content: TEXT, type: TEXT, id: TEXT }),
      anyOf: [{ required: ['url'] }, { required: ['content'] }],
    },
  },
  addStyleTag: {
    type: 'array',
    items: {
      ...record({ url: NON_EMPTY_TEXT, content: TEXT }),
      anyOf: [{ required: ['url'] }, { required: ['content'] }],
    },
  },
  cookies: {
    type: 'array',
    items: record(
      {
        name: NON_EMPTY_TEXT,
        value: TEXT,
        url: TEXT,
        domain: TEXT,
        path: TEXT,
        secure: FLAG,
        httpOnly: FLAG,
        sameSite: { enum: ['Strict', 'Lax', 'None', 'Default'] },
        expires: { type: 'number' },
        priority: { enum: ['Low', 'Medium', 'High'] },
        sourceScheme: { enum: ['Unset', 'NonSecure', 'Secure'] },
        partitionKey: {
          anyOf: [TEXT, record({ sourceOrigin: TEXT, hasCrossSiteAncestor: FLAG }, ['sourceOrigin'])],
        },
      },
      ['name', 'value'],
    ),
  },
  authenticate: {
    type: ['object', 'null'],
    additionalProperties: false,
    required: ['username', 'password'],
    properties: { username: TEXT, password: TEXT },
  },
  setExtraHTTPHeaders: TEXT_MAP,
  userAgent: {
    anyOf: [
      NON_EMPTY_TEXT,
      record({
        userAgent: NON_EMPTY_TEXT,
        platform: TEXT,
        userAgentMetadata: record(
          {
            brands: BRAND_LIST,
            fullVersionList: BRAND_LIST,
            fullVersion: TEXT,
            platform: TEXT,
            platformVersion: TEXT,
            architecture: TEXT,
            model: TEXT,
            mobile: FLAG,
            bitness: TEXT,
            wow64: FLAG,
            formFactors: { type: 'array', items: TEXT },
          },
          ['platform', 'platformVersion', 'architecture', 'model', 'mobile'],
        ),
      }),
    ],
  },
  viewport: {
    type: ['object', 'null'],
    additionalProperties: false,
    required: ['width', 'height'],
    properties: VIEWPORT_PROPERTIES,
  },
  emulateMediaType: { enum: ['screen', 'print'] },
  setJavaScriptEnabled: FLAG,
  rejectResourceTypes: { type: 'array', items: { enum: [...RESOURCE_TYPES] } },
  rejectRequestPattern: { type: 'array', items: NON_EMPTY_TEXT },
  requestInterceptors: {
    type: 'array',
    items: record(
      {
        pattern: NON_EMPTY_TEXT,
        response: record({
          status: { type: 'integer', minimum: 100, maximum: 599 },
          headers: TEXT_MAP,
          contentType: TEXT,
          body: TEXT,
        }),
      },
      ['pattern', 'response'],
    ),
  },
  bestAttempt: FLAG,
} satisfies Record<keyof PageBody, JsonSchema>;

export type PageField = keyof typeof PAGE_PROPERTIES;

/** The smaller set of page fields that the export and unblock operations accept. */
export const NAVIGATION_FIELDS = [
  'url',
  'gotoOptions',
  'waitForSelector',
  'waitForFunction',
  'waitForEvent',
  'waitForTimeout',
  'bestAttempt',
] as const satisfies readonly PageField[];

export interface BodySchemaOptions {
  /** Page fields to accept; all of them when omitted. */
  fields?: readonly PageField[];
  /** Fields that belong to one operation only. */
  extra?: Record<string, JsonSchema>;
  required?: string[];
}

/** Builds the body schema of an operation from the shared page fields plus its own. */
export function bodySchema(options: BodySchemaOptions = {}): JsonSchema {
  const fields = options.fields ?? (Object.keys(PAGE_PROPERTIES) as PageField[]);
  const shared = Object.fromEntries(fields.map((field) => [field, PAGE_PROPERTIES[field]]));
  return record({ ...shared, ...options.extra }, options.required ?? []);
}

export const schemaParts = { record, TEXT, NON_EMPTY_TEXT, FLAG, MILLISECONDS, TEXT_MAP } as const;
