import type { ExtensionContext } from '../cdp/extensions.ts';
import { assertAllowedQuery, numberParam, parseJson, sendJson } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { compileValidator, type JsonSchema } from '../core/validate.ts';
import { BadRequest, Conflict, HttpError } from '../errors.ts';
import { applyState, captureState } from './profile-browser.ts';
import {
  assertProfileName,
  MAX_PROFILE_ORIGINS,
  MAX_PROFILE_STATE_BYTES,
  normalizeState,
  type ProfileState,
  type StateDiagnostics,
} from './profile-state.ts';
import { MAX_PROFILES, type CaptureSettings, type ProfileStore } from './profile-store.ts';
import type { SessionManager } from './session-manager.ts';
import { sessionUrls } from './session-routes.ts';
import {
  ARGS_SCHEMA,
  BROWSER_SCHEMA,
  readLaunchFields,
  refuseUnsupported,
  type LaunchFields,
} from './session-settings.ts';

const TAG = 'Profiles';
/** A login session lasts as long as the interface this server mirrors allows for creating a profile. */
const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;
const MAX_DOMAINS = 200;
const NO_STORE = { 'Cache-Control': 'no-store' };

const NO_SECRET_STORE = 'Third-party secret-store integrations are not part of this server.';
const UNSUPPORTED_LOGIN_FIELDS: Record<string, string> = {
  proxy:
    'There is no built-in proxy network. To log in through your own proxy, create a session with POST /session and an external proxy, then save the profile from it.',
  integrationId: NO_SECRET_STORE,
  credentials: NO_SECRET_STORE,
  allowedDomains: NO_SECRET_STORE,
  credentialOrigins: NO_SECRET_STORE,
};

const LIMITS_NOTE =
  `Names are 1-64 characters (letters, digits, ".", "-", "_"). A profile holds cookies and the localStorage of up to ` +
  `${MAX_PROFILE_ORIGINS} origins, ${MAX_PROFILE_STATE_BYTES} bytes at most; the server keeps up to ${MAX_PROFILES} profiles. ` +
  'IndexedDB content is not stored.';

const NAME_SCHEMA: JsonSchema = { type: 'string', description: 'Profile name.' };
const TEXT = { type: 'string', maxLength: 512 };
const DOMAIN_LIST = { type: 'array', maxItems: MAX_DOMAINS, items: { type: 'string', maxLength: 255 } };

const CAPTURE_SETTINGS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    browser: TEXT,
    profile: TEXT,
    profileDir: TEXT,
    excludeDomains: DOMAIN_LIST,
    onlyDomains: DOMAIN_LIST,
    keepDomains: DOMAIN_LIST,
    autoFit: { type: 'boolean' },
    passwordStore: TEXT,
    cliVersion: TEXT,
  },
  description: 'How the state was gathered. Stored with the profile and returned as given.',
};

const LOGIN_BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: NAME_SCHEMA,
    stealth: { type: 'boolean', description: 'Hide the automation flag and the headless marker.' },
    browser: BROWSER_SCHEMA,
    args: ARGS_SCHEMA,
    ...Object.fromEntries(
      Object.entries(UNSUPPORTED_LOGIN_FIELDS).map(([name, reason]) => [
        name,
        { description: `Not supported; answers 400. ${reason}` },
      ]),
    ),
  },
};

const STATE_BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'state'],
  properties: {
    name: NAME_SCHEMA,
    state: {
      type: 'object',
      description:
        'The state as GET /profile/<name>/download returns it: { cookies: [...], origins: [{ origin, localStorage }] }.',
    },
    captureSettings: CAPTURE_SETTINGS_SCHEMA,
  },
};

const RENAME_BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: { name: { type: 'string', description: 'The new name.' } },
};

const FORGET_BODY_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'domains'],
  properties: {
    name: NAME_SCHEMA,
    domains: {
      ...DOMAIN_LIST,
      minItems: 1,
      description: 'Hosts whose cookies and stored origins are removed. Exact match.',
    },
  },
};

interface LoginBody extends LaunchFields {
  name: string;
  [key: string]: unknown;
}

interface StateBody {
  name: string;
  state: unknown;
  captureSettings?: CaptureSettings;
}

const validateLoginBody = compileValidator<LoginBody>(LOGIN_BODY_SCHEMA);
const validateStateBody = compileValidator<StateBody>(STATE_BODY_SCHEMA);
const validateRenameBody = compileValidator<{ name: string }>(RENAME_BODY_SCHEMA);
const validateForgetBody = compileValidator<{ name: string; domains: string[] }>(FORGET_BODY_SCHEMA);

function pageParam(query: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const value = numberParam(query, name) ?? fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BadRequest(`Query parameter "${name}" must be a whole number between ${min} and ${max}.`);
  }
  return value;
}

/** Reads the `name` of a protocol command and refuses parameters the command does not have. */
function commandName(params: Record<string, unknown>, known: readonly string[]): string {
  const extra = Object.keys(params).find((key) => !known.includes(key));
  if (extra !== undefined) throw new BadRequest(`Unknown parameter "${extra}".`);
  return assertProfileName(params.name);
}

/** Expected failures of a protocol command are part of its result, as clients of this command expect. */
function commandFailure(error: unknown, hint = ''): Record<string, unknown> {
  if (!(error instanceof HttpError)) throw error;
  return { ok: false, error: hint === '' ? error.message : `${error.message} ${hint}` };
}

async function captureFrom(ctx: ExtensionContext): Promise<{ state: ProfileState; diagnostics: StateDiagnostics }> {
  // A call that does not come from a page (browser level, or a worker) saves the default context.
  const targetId = ctx.sessionId === null ? null : await ctx.targetId().catch(() => null);
  return normalizeState(await captureState(ctx.browser, targetId));
}

/** Registers saved login profiles: their HTTP interface, the launch parameter and the protocol commands. */
export function registerProfiles(services: AppServices, profiles: ProfileStore, sessions: SessionManager): void {
  const { routes, browsers, extensions } = services;
  const logger = services.logger.child('profiles');

  browsers.provide('profile');
  browsers.onLaunch(async (browser) => {
    const name = browser.options.profile;
    if (name === null) return;
    if (browser.protocol !== 'cdp') {
      throw new BadRequest('A saved profile can only be loaded on DevTools-protocol routes.');
    }
    const state = await profiles.use(assertProfileName(name));
    const outcome = await applyState(browser, state);
    if (outcome.rejectedCookies > 0 || outcome.failedOrigins > 0) {
      logger.warn('Part of a saved profile could not be loaded into the browser', { profile: name, ...outcome });
    }
  });

  extensions.register('saveProfile', async (ctx) => {
    try {
      const name = commandName(ctx.params, ['name', 'overwrite']);
      const { state } = await captureFrom(ctx);
      const info = await profiles.save(name, state, ctx.params.overwrite === true);
      return {
        ok: true,
        profileId: info.id,
        name: info.name,
        cookieCount: info.cookieCount,
        originCount: info.originCount,
      };
    } catch (error) {
      const hint = error instanceof Conflict ? 'Pass "overwrite": true to replace it, or use refreshProfile.' : '';
      return commandFailure(error, hint);
    }
  });

  extensions.register('refreshProfile', async (ctx) => {
    try {
      const name = commandName(ctx.params, ['name']);
      // Checked before the capture so a mistyped name does not cost a read of the whole browser.
      await profiles.get(name);
      const { state, diagnostics } = await captureFrom(ctx);
      const info = await profiles.replace(name, state);
      return {
        ok: true,
        profileId: info.id,
        name: info.name,
        cookieCount: info.cookieCount,
        originCount: info.originCount,
        skippedOriginsCount: diagnostics.truncatedOrigins + diagnostics.skippedMalformedOrigins,
        skippedIdbDatabasesCount: 0,
        skippedIdbStoresCount: 0,
      };
    } catch (error) {
      return commandFailure(error);
    }
  });

  routes.addHttp({
    id: 'profiles.create',
    method: 'POST',
    paths: ['/profile'],
    summary: 'Start a login session for a new profile: connect, log in, then send the saveProfile command.',
    tag: TAG,
    status: 'partial',
    notes:
      `The login session lasts ${LOGIN_SESSION_TTL_MS / 60_000} minutes and is an ordinary session: "connect" and "stop" carry its own secret. ` +
      'Nothing is stored until saveProfile is called with the name. Built-in proxies, secret-store fields and emulationOs answer 400. ' +
      LIMITS_NOTE,
    bodySchema: LOGIN_BODY_SCHEMA,
    handler: async (ctx) => {
      if (ctx.query.has('emulationOs')) {
        throw new BadRequest(
          'Query parameter "emulationOs" is not supported. Fingerprint emulation is not part of this server.',
        );
      }
      assertAllowedQuery(ctx.query, ['token']);
      const body = validateLoginBody(parseJson(await ctx.body()));
      refuseUnsupported(body, UNSUPPORTED_LOGIN_FIELDS);
      const name = assertProfileName(body.name);
      if (await profiles.has(name)) {
        throw new Conflict(
          `A profile named "${name}" already exists. Delete it first, or update it with the refreshProfile command.`,
        );
      }
      const launch = readLaunchFields({ stealth: body.stealth, browser: body.browser, args: body.args });
      browsers.registry.require(launch.browser);
      const { session, secret } = await sessions.create({
        ttl: LOGIN_SESSION_TTL_MS,
        processKeepAlive: 0,
        label: `Login for profile ${name}`,
        profile: null,
        launch,
      });
      const { connect, stop } = sessionUrls(services.publicBase(ctx.req), session.id, secret);
      sendJson(ctx.res, 200, { id: session.id, name, connect, stop }, NO_STORE);
    },
  });

  routes.addHttp({
    id: 'profiles.list',
    method: 'GET',
    paths: ['/profiles'],
    summary: 'List saved profiles, ordered by name.',
    tag: TAG,
    status: 'stable',
    notes: `Query: limit (default ${DEFAULT_PAGE_SIZE}, at most ${MAX_PAGE_SIZE}) and offset. Listings never contain cookie values.`,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token', 'limit', 'offset']);
      const limit = pageParam(ctx.query, 'limit', DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
      const offset = pageParam(ctx.query, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
      sendJson(ctx.res, 200, (await profiles.list()).slice(offset, offset + limit));
    },
  });

  routes.addHttp({
    id: 'profiles.get',
    method: 'GET',
    paths: ['/profile/:name'],
    summary: 'Describe one saved profile.',
    tag: TAG,
    status: 'partial',
    notes:
      'domainAuth is derived from cookie expiry alone: "valid" until the last lasting cookie of a host ends, "expiring_soon" in its final 7 days, ' +
      '"unknown" for hosts with session cookies only. lastUsedAt is null until the profile is first loaded.',
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      sendJson(ctx.res, 200, await profiles.get(assertProfileName(ctx.params.name)));
    },
  });

  routes.addHttp({
    id: 'profiles.download',
    method: 'GET',
    paths: ['/profile/:name/download'],
    summary: 'Download the cookies and localStorage of a saved profile.',
    tag: TAG,
    status: 'stable',
    notes: 'The answer contains credentials. IndexedDB content is not stored, so origins have no indexedDBs field.',
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      sendJson(ctx.res, 200, await profiles.read(assertProfileName(ctx.params.name)), NO_STORE);
    },
  });

  routes.addHttp({
    id: 'profiles.rename',
    method: 'PUT',
    paths: ['/profile/:name'],
    summary: 'Rename a saved profile.',
    tag: TAG,
    status: 'stable',
    bodySchema: RENAME_BODY_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const name = assertProfileName(ctx.params.name);
      const body = validateRenameBody(parseJson(await ctx.body()));
      sendJson(ctx.res, 200, await profiles.rename(name, assertProfileName(body.name)));
    },
  });

  routes.addHttp({
    id: 'profiles.delete',
    method: 'DELETE',
    paths: ['/profile/:name'],
    summary: 'Delete a saved profile.',
    tag: TAG,
    status: 'stable',
    notes: 'Browsers that already loaded the profile keep their copy of the state.',
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const name = assertProfileName(ctx.params.name);
      await profiles.remove(name);
      sendJson(ctx.res, 200, { success: true, message: `Profile "${name}" was deleted.`, name });
    },
  });

  routes.addHttp({
    id: 'profiles.forget-domains',
    method: 'DELETE',
    paths: ['/profile'],
    summary: 'Remove the saved logins of some hosts from a profile.',
    tag: TAG,
    status: 'stable',
    notes:
      'Removes the cookies of each named host and the stored origins on it. Hosts are matched exactly, not by suffix.',
    bodySchema: FORGET_BODY_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const body = validateForgetBody(parseJson(await ctx.body()));
      sendJson(ctx.res, 200, await profiles.removeDomains(assertProfileName(body.name), body.domains));
    },
  });

  routes.addHttp({
    id: 'profiles.upload',
    method: 'POST',
    paths: ['/profile/upload'],
    summary: 'Create a profile from a state document.',
    tag: TAG,
    status: 'partial',
    notes:
      'Unusable cookies, origins and storage entries are left out and counted in "diagnostics". Databases under indexedDBs are dropped and counted as truncatedIdbDatabases. ' +
      'Private addresses are not filtered, so the "skippedPrivate" counters stay 0. A name that is taken answers 409. ' +
      LIMITS_NOTE,
    bodySchema: STATE_BODY_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const body = validateStateBody(parseJson(await ctx.body()));
      const name = assertProfileName(body.name);
      if (await profiles.has(name)) {
        throw new Conflict(`A profile named "${name}" already exists. Use POST /profile/refresh to replace its state.`);
      }
      const { state, diagnostics } = normalizeState(body.state);
      const info = await profiles.create(name, state, body.captureSettings ?? {});
      sendJson(ctx.res, 200, { diagnostics, ...info });
    },
  });

  routes.addHttp({
    id: 'profiles.refresh',
    method: 'POST',
    paths: ['/profile/refresh'],
    summary: 'Replace the state of an existing profile with a state document.',
    tag: TAG,
    status: 'partial',
    notes: `The same handling of unusable entries and IndexedDB as POST /profile/upload. An unknown name answers 404. ${LIMITS_NOTE}`,
    bodySchema: STATE_BODY_SCHEMA,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, ['token']);
      const body = validateStateBody(parseJson(await ctx.body()));
      const name = assertProfileName(body.name);
      await profiles.get(name);
      const { state, diagnostics } = normalizeState(body.state);
      const info = await profiles.replace(name, state, body.captureSettings);
      sendJson(ctx.res, 200, { diagnostics, ...info });
    },
  });
}
