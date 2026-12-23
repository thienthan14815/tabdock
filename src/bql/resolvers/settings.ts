import type { Cookie, CookieData } from 'puppeteer-core';
import { HttpError } from '../../errors.ts';
import { StepError } from '../errors.ts';
import type { RunContext } from '../runtime/context.ts';
import { elapsed, now, withTimeout } from '../runtime/timing.ts';
import { given, step, type Optional, type StepResolver } from './shared.ts';

interface ViewportArgs {
  width: number;
  height: number;
  deviceScaleFactor?: Optional<number>;
  mobile?: Optional<boolean>;
  hasTouch?: Optional<boolean>;
  landscape?: Optional<boolean>;
}

interface TagArgs {
  url?: Optional<string>;
  content?: Optional<string>;
  id?: Optional<string>;
  type?: Optional<string>;
}

interface CookieArgs {
  domain?: Optional<string>;
  expires?: Optional<number>;
  httpOnly?: Optional<boolean>;
  name: string;
  path?: Optional<string>;
  priority?: Optional<'Low' | 'Medium' | 'High'>;
  sourceScheme?: Optional<'Unset' | 'NonSecure' | 'Secure'>;
  partitionKey?: Optional<{ sourceOrigin: string; hasCrossSiteAncestor?: Optional<boolean> }>;
  sameSite?: Optional<'Strict' | 'Lax' | 'None'>;
  secure?: Optional<boolean>;
  url?: Optional<string>;
  value: string;
}

const MAX_VIEWPORT_EDGE = 16_384;
const MAX_COOKIES_PER_STEP = 500;
const SAME_SITE = new Set(['Strict', 'Lax', 'None']);

const userAgent = step<{ userAgent: string }>(async (args, ctx) => {
  const startedAt = now();
  if (args.userAgent.trim() === '' || args.userAgent.length > 2000 || /[\r\n\0]/.test(args.userAgent)) {
    throw new StepError('"userAgent" must be a single line of 1 to 2000 characters.');
  }
  await ctx.page.setUserAgent({ userAgent: args.userAgent });
  return { userAgent: args.userAgent, time: elapsed(startedAt) };
});

function edge(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_VIEWPORT_EDGE) {
    throw new StepError(`"${name}" must be a whole number between 1 and ${MAX_VIEWPORT_EDGE}.`);
  }
  return value;
}

const viewport = step<ViewportArgs>(async (args, ctx) => {
  const startedAt = now();
  const deviceScaleFactor = args.deviceScaleFactor ?? 1;
  if (!(deviceScaleFactor > 0 && deviceScaleFactor <= 10)) {
    throw new StepError('"deviceScaleFactor" must be greater than 0 and at most 10.');
  }
  const settings = {
    width: edge(args.width, 'width'),
    height: edge(args.height, 'height'),
    deviceScaleFactor,
    mobile: args.mobile === true,
    hasTouch: args.hasTouch === true,
    landscape: args.landscape === true,
  };
  await ctx.page.setViewport({
    width: settings.width,
    height: settings.height,
    deviceScaleFactor,
    isMobile: settings.mobile,
    hasTouch: settings.hasTouch,
    isLandscape: settings.landscape,
  });
  return { ...settings, time: elapsed(startedAt) };
});

const emulateMediaType = step<{ type: string }>(async (args, ctx) => {
  const startedAt = now();
  await ctx.page.emulateMediaType(args.type);
  return { type: args.type, time: elapsed(startedAt) };
});

const javaScriptEnabled = step<{ enabled?: Optional<boolean> }>(async (args, ctx) => {
  const startedAt = now();
  if (given(args.enabled)) await ctx.page.setJavaScriptEnabled(args.enabled);
  return { enabled: ctx.page.isJavaScriptEnabled(), time: elapsed(startedAt) };
});

/** Resolves a tag's address against the page and makes sure the server may let the page load it. */
async function tagUrl(ctx: RunContext, value: string): Promise<string> {
  const base = ctx.page.url();
  const resolved = URL.canParse(value, base) ? new URL(value, base).href : value;
  try {
    return (await ctx.services.urlGuard.assertNavigable(resolved)).href;
  } catch (error) {
    if (error instanceof HttpError) throw new StepError(`The tag cannot load that URL: ${error.message}`);
    throw error;
  }
}

function tagSource(args: TagArgs, name: string): void {
  if (given(args.url) === given(args.content)) throw new StepError(`${name} needs either "url" or "content".`);
}

const addScriptTag = step<TagArgs>(async (args, ctx) => {
  const startedAt = now();
  tagSource(args, 'addScriptTag');
  const timeoutMs = ctx.timeout(null);
  // Inline source becomes a script element of the page, so it runs there and nowhere else.
  const handle = await withTimeout(
    ctx.page.addScriptTag({
      ...(given(args.url) ? { url: await tagUrl(ctx, args.url) } : { content: args.content ?? '' }),
      ...(given(args.id) ? { id: args.id } : {}),
      ...(given(args.type) ? { type: args.type } : {}),
    }),
    timeoutMs,
    `The script did not load within ${Math.round(timeoutMs)} ms.`,
  );
  ctx.track(handle);
  return { time: elapsed(startedAt) };
});

const addStyleTag = step<TagArgs>(async (args, ctx) => {
  const startedAt = now();
  tagSource(args, 'addStyleTag');
  const timeoutMs = ctx.timeout(null);
  const handle = await withTimeout(
    ctx.page.addStyleTag(given(args.url) ? { url: await tagUrl(ctx, args.url) } : { content: args.content ?? '' }),
    timeoutMs,
    `The stylesheet did not load within ${Math.round(timeoutMs)} ms.`,
  );
  ctx.track(handle);
  return { time: elapsed(startedAt) };
});

/** Works out where a cookie belongs: from its own domain, from its `url`, or from the page it is set on. */
function cookieData(cookie: CookieArgs, pageUrl: string): CookieData {
  const source = cookie.url ?? (given(cookie.domain) ? null : pageUrl);
  let origin: URL | null = null;
  if (source !== null) {
    origin = URL.canParse(source) ? new URL(source) : null;
    if (!origin || (origin.protocol !== 'http:' && origin.protocol !== 'https:')) {
      throw new StepError(
        given(cookie.url)
          ? `Cookie "${cookie.name}": "url" must be an http or https URL.`
          : `Cookie "${cookie.name}" needs a "domain" or a "url": the page has no web address to take them from.`,
      );
    }
  }
  const domain = cookie.domain ?? origin?.hostname ?? '';
  if (domain === '') throw new StepError(`Cookie "${cookie.name}" needs a "domain" or a "url".`);
  if (given(cookie.expires) && !Number.isFinite(cookie.expires)) {
    throw new StepError(`Cookie "${cookie.name}": "expires" must be a number of seconds.`);
  }
  return {
    name: cookie.name,
    value: cookie.value,
    domain,
    path: cookie.path ?? '/',
    secure: cookie.secure ?? origin?.protocol === 'https:',
    ...(given(cookie.httpOnly) ? { httpOnly: cookie.httpOnly } : {}),
    ...(given(cookie.sameSite) ? { sameSite: cookie.sameSite } : {}),
    ...(given(cookie.expires) ? { expires: cookie.expires } : {}),
    ...(given(cookie.priority) ? { priority: cookie.priority } : {}),
    ...(given(cookie.sourceScheme) ? { sourceScheme: cookie.sourceScheme } : {}),
    ...(given(cookie.partitionKey)
      ? {
          partitionKey: {
            sourceOrigin: cookie.partitionKey.sourceOrigin,
            ...(given(cookie.partitionKey.hasCrossSiteAncestor)
              ? { hasCrossSiteAncestor: cookie.partitionKey.hasCrossSiteAncestor }
              : {}),
          },
        }
      : {}),
  };
}

function describeCookie(cookie: Cookie): Record<string, unknown> {
  const host = cookie.domain.replace(/^\./, '');
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    httpOnly: cookie.httpOnly ?? false,
    secure: cookie.secure,
    sameSite: cookie.sameSite !== undefined && SAME_SITE.has(cookie.sameSite) ? cookie.sameSite : null,
    url: host === '' ? null : `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path}`,
  };
}

const cookies = step<{ cookies?: Optional<Array<CookieArgs | null>> }>(async (args, ctx) => {
  const startedAt = now();
  const context = ctx.page.browserContext();
  const wanted = (args.cookies ?? []).filter(given);
  if (wanted.length > MAX_COOKIES_PER_STEP) {
    throw new StepError(`At most ${MAX_COOKIES_PER_STEP} cookies can be set in one step.`);
  }
  if (wanted.length > 0) {
    const pageUrl = ctx.page.url();
    await context.setCookie(...wanted.map((cookie) => cookieData(cookie, pageUrl)));
  }
  return { cookies: (await context.cookies()).map(describeCookie), time: elapsed(startedAt) };
});

const preferences = step<{ timeout?: Optional<number> }>((args, ctx) => {
  ctx.defaultTimeoutMs = ctx.timeout(args.timeout);
  return { timeout: ctx.defaultTimeoutMs };
});

export const settingSteps: Record<string, StepResolver> = {
  userAgent,
  viewport,
  emulateMediaType,
  javaScriptEnabled,
  addScriptTag,
  addStyleTag,
  cookies,
  preferences,
};
