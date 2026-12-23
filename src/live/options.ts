import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest } from '../errors.ts';

export const MAX_VIEWERS = 5;
export const MIN_TIMEOUT_MS = 1000;
/** Links made with the protocol command live this long unless the caller says otherwise. */
export const COMMAND_DEFAULT_TIMEOUT_MS = 30_000;
export const COMMAND_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** Links made over HTTP default to, and are capped at, a quarter of an hour. */
export const HTTP_DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
export const HTTP_MAX_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_QUALITY = 70;

export const TARGET_ID_PATTERN = '^[A-Za-z0-9_-]{1,128}$';
export const LIVE_ID_PATTERN = '^[A-Za-z0-9_-]{32}$';

export type LiveTransport = 'command' | 'http';
export type ImageType = 'jpeg' | 'png';
/** `tab` stays on one page; `follow` moves to pages that open and back when they close. */
export type LiveMode = 'tab' | 'follow';

export interface InstructionCard {
  layout: 'modal' | 'panel';
  format: 'text' | 'markdown';
  title: string | null;
  summary: string | null;
  steps: string[];
  /** Zero-based index into `steps`, or null when no step is highlighted. */
  currentStep: number | null;
  doneLabel: string;
  failLabel: string;
  requesterName: string | null;
}

export interface LiveOptions {
  /** Null means "the page the caller is on" (command) or "the visible page" (HTTP). */
  targetId: string | null;
  mode: LiveMode;
  interactable: boolean;
  /** The page takes the size of the viewer's window. Only interactable views act on it. */
  resizable: boolean;
  timeoutMs: number;
  quality: number;
  type: ImageType;
  showTimer: boolean;
  card: InstructionCard | null;
}

interface StructuredInstructions {
  layout?: 'modal' | 'panel';
  format?: 'text' | 'markdown';
  title?: string;
  summary?: string;
  steps?: string[];
  currentStep?: number;
}

interface CardInput {
  instructions?: string | StructuredInstructions;
  instructionsLayout?: 'modal' | 'panel';
  instructionsFormat?: 'text' | 'markdown';
  instructionsTitle?: string;
  steps?: string[];
  currentStep?: number;
  doneLabel?: string;
  failLabel?: string;
  requesterName?: string;
}

interface LiveInput extends CardInput {
  targetId?: string;
  mode?: LiveMode;
  interactable?: boolean;
  timeout?: number;
  quality?: number;
  type?: ImageType;
  showTimer?: boolean;
  resizable?: boolean;
  showBrowserInterface?: boolean;
  allowCloseBrowser?: boolean;
  allowUserNavigation?: boolean;
  fileUpload?: boolean;
  detached?: boolean;
  compressed?: boolean;
  captureScale?: number;
  emulateComponents?: boolean;
  downloadToViewer?: boolean;
}

const LAYOUT = { enum: ['modal', 'panel'] };
const FORMAT = { enum: ['text', 'markdown'] };
const TITLE = { type: 'string', maxLength: 80 };
const TEXT = { type: 'string', maxLength: 2048 };
const STEPS = { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 300 } };
const CURRENT_STEP = { type: 'integer', minimum: 0, maximum: 9 };

const CARD_PROPERTIES: Record<string, JsonSchema> = {
  instructions: {
    anyOf: [
      TEXT,
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          layout: LAYOUT,
          format: FORMAT,
          title: TITLE,
          summary: TEXT,
          steps: STEPS,
          currentStep: CURRENT_STEP,
        },
      },
    ],
  },
  instructionsLayout: LAYOUT,
  instructionsFormat: FORMAT,
  instructionsTitle: TITLE,
  steps: STEPS,
  currentStep: CURRENT_STEP,
  doneLabel: { type: 'string', minLength: 1, maxLength: 40 },
  failLabel: { type: 'string', minLength: 1, maxLength: 40 },
  requesterName: { type: 'string', maxLength: 60 },
};

/** Options shared by the `liveURL` command, `POST /browser/:id/live` and `services.live.create`. */
export const LIVE_OPTIONS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    targetId: { type: 'string', pattern: TARGET_ID_PATTERN },
    mode: { enum: ['tab', 'follow'] },
    interactable: { type: 'boolean' },
    timeout: { type: 'number', minimum: MIN_TIMEOUT_MS },
    quality: { type: 'integer', minimum: 1, maximum: 100 },
    type: { enum: ['jpeg', 'png'] },
    showTimer: { type: 'boolean' },
    resizable: { type: 'boolean' },
    showBrowserInterface: { type: 'boolean' },
    allowCloseBrowser: { type: 'boolean' },
    allowUserNavigation: { type: 'boolean' },
    fileUpload: { type: 'boolean' },
    detached: { type: 'boolean' },
    compressed: { type: 'boolean' },
    captureScale: { enum: [1, 2] },
    emulateComponents: { type: 'boolean' },
    downloadToViewer: { type: 'boolean' },
    ...CARD_PROPERTIES,
  },
};

export const CARD_UPDATE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['liveURLId'],
  properties: { liveURLId: { type: 'string', pattern: LIVE_ID_PATTERN }, ...CARD_PROPERTIES },
};

/**
 * Values that ask for something this viewer does not do and that go beyond what a link gets by
 * default. They are refused instead of being accepted and quietly not honoured.
 *
 * Options whose usual value names a feature this viewer lacks (`fileUpload`, `emulateComponents`,
 * `downloadToViewer`, `compressed`) are accepted and not applied: a client that spells out its
 * defaults must keep working. The route notes say which those are.
 */
const NOT_PROVIDED: Array<{ key: keyof LiveInput; value: unknown; reason: string }> = [
  { key: 'showBrowserInterface', value: true, reason: 'The viewer shows the page only, without browser controls.' },
  { key: 'allowCloseBrowser', value: true, reason: 'A viewer cannot close the browser.' },
  { key: 'allowUserNavigation', value: true, reason: 'The viewer has no address bar.' },
  { key: 'captureScale', value: 2, reason: 'Frames are captured at the scale of the page.' },
];

const DEFAULT_DONE_LABEL = "I'm finished";
const DEFAULT_FAIL_LABEL = "I can't finish this";

const validateLive = compileValidator<LiveInput>(LIVE_OPTIONS_SCHEMA);
const validateCardUpdate = compileValidator<CardInput & { liveURLId: string }>(CARD_UPDATE_SCHEMA);

function buildCard(input: CardInput): InstructionCard | null {
  const structured: StructuredInstructions = typeof input.instructions === 'object' ? input.instructions : {};
  const summary = typeof input.instructions === 'string' ? input.instructions : (structured.summary ?? null);
  const title = input.instructionsTitle ?? structured.title ?? null;
  const steps = input.steps ?? structured.steps ?? [];
  const currentStep = input.currentStep ?? structured.currentStep ?? null;
  const requesterName = input.requesterName?.trim() || null;

  const hasContent =
    [title, summary, requesterName, input.doneLabel, input.failLabel].some(Boolean) || steps.length > 0;
  if (!hasContent) return null;
  if (currentStep !== null && currentStep >= steps.length) {
    throw new BadRequest(
      `Invalid request: currentStep is a zero-based index and must be below the number of steps (${steps.length}).`,
    );
  }
  return {
    layout: input.instructionsLayout ?? structured.layout ?? 'modal',
    format: input.instructionsFormat ?? structured.format ?? 'text',
    title: title?.trim() || null,
    summary: summary?.trim() || null,
    steps,
    currentStep,
    doneLabel: input.doneLabel ?? DEFAULT_DONE_LABEL,
    failLabel: input.failLabel ?? DEFAULT_FAIL_LABEL,
    requesterName,
  };
}

/** Checks caller-supplied live-view options and fills in the defaults of the given transport. */
export function parseLiveOptions(raw: unknown, transport: LiveTransport): LiveOptions {
  const input = validateLive(raw);
  const http = transport === 'http';
  for (const { key, value, reason } of NOT_PROVIDED) {
    // Over HTTP a link made without naming a page shows the browser interface by default, so there
    // `true` only repeats the default. It is accepted and, like that default, not applied.
    const repeatsDefault = key === 'showBrowserInterface' && http && input.targetId === undefined;
    if (input[key] === value && !repeatsDefault) {
      throw new BadRequest(`Invalid request: ${key}=${JSON.stringify(value)} is not supported. ${reason}`);
    }
  }
  const requested = input.timeout ?? (http ? HTTP_DEFAULT_TIMEOUT_MS : COMMAND_DEFAULT_TIMEOUT_MS);
  return {
    targetId: input.targetId ?? null,
    mode: input.mode ?? (input.targetId === undefined ? 'follow' : 'tab'),
    interactable: input.interactable ?? !http,
    resizable: input.resizable ?? !http,
    timeoutMs: Math.min(Math.round(requested), http ? HTTP_MAX_TIMEOUT_MS : COMMAND_MAX_TIMEOUT_MS),
    quality: input.quality ?? DEFAULT_QUALITY,
    type: input.type ?? 'jpeg',
    showTimer: input.showTimer ?? false,
    card: buildCard(input),
  };
}

export function parseCardUpdate(raw: unknown): { liveURLId: string; card: InstructionCard | null } {
  const input = validateCardUpdate(raw);
  return { liveURLId: input.liveURLId, card: buildCard(input) };
}
