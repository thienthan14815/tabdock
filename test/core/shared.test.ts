import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { runBounded, TimeLimitExceeded } from '../../src/core/bounded.ts';
import { compileValidator } from '../../src/core/validate.ts';
import { BadGateway, BadRequest, Forbidden } from '../../src/errors.ts';
import { guardedFetch } from '../../src/net/guarded-fetch.ts';
import { UrlGuard } from '../../src/net/url-guard.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';

describe('request validation helper', () => {
  const check = compileValidator<{ url: string; depth?: number; mode?: 'a' | 'b' }>({
    type: 'object',
    additionalProperties: false,
    required: ['url'],
    properties: { url: { type: 'string' }, depth: { type: 'integer', minimum: 0 }, mode: { enum: ['a', 'b'] } },
  });

  test('returns valid values unchanged', () => {
    assert.deepEqual(check({ url: 'https://example.com', depth: 2 }), { url: 'https://example.com', depth: 2 });
  });

  test('names every problem in a 400', () => {
    assert.throws(
      () => check({ depth: '2', mode: 'c', extra: true }),
      (error: unknown) => {
        assert.ok(error instanceof BadRequest);
        assert.match(error.message, /missing "url"/);
        assert.match(error.message, /unknown property "extra"/);
        assert.match(error.message, /body\.depth must be integer/);
        assert.match(error.message, /body\.mode must be one of "a", "b"/);
        return true;
      },
    );
    assert.throws(() => check(null), BadRequest);
  });
});

describe('time-limited synchronous work', () => {
  test('returns values, passes errors through and stops a runaway regular expression', () => {
    assert.equal(
      runBounded(() => /b+/.test('abbbc'), 100),
      true,
    );
    assert.throws(
      () =>
        runBounded(() => {
          throw new RangeError('from the work');
        }, 100),
      RangeError,
    );

    const started = Date.now();
    assert.throws(() => runBounded(() => /^(a+)+$/.test(`${'a'.repeat(64)}!`), 50), TimeLimitExceeded);
    assert.ok(Date.now() - started < 2000, 'the expression was stopped, not waited for');

    // Still usable afterwards, and safe to nest.
    assert.equal(
      runBounded(() => runBounded(() => 1, 100) + 1, 100),
      2,
    );
  });
});

describe('guarded fetch', () => {
  let site: FixtureSite;
  const open = new UrlGuard({ blocklistDisabled: true, allowFileProtocol: false });
  const strict = new UrlGuard({ blocklistDisabled: false, allowFileProtocol: false });

  before(async () => {
    site = await startFixtureSite();
  });
  after(async () => {
    await site.close();
  });

  test('follows redirects and reports the chain', async () => {
    const response = await guardedFetch(open, site.url('/redirect?to=/plain'));
    assert.equal(response.status, 200);
    assert.equal(response.body.toString(), 'plain text body');
    assert.equal(response.url, site.url('/plain'));
    assert.deepEqual(response.chain, [site.url('/redirect?to=/plain'), site.url('/plain')]);
  });

  test('credentials stay with their origin when a redirect leaves it', async () => {
    const headers = { Authorization: 'Bearer caller-secret', Cookie: 'sid=1', 'X-Trace': 'kept' };
    const sameOrigin = await guardedFetch(open, site.url('/redirect?to=/headers'), { headers });
    const stayed = JSON.parse(sameOrigin.body.toString()) as Record<string, string>;
    assert.equal(stayed.authorization, 'Bearer caller-secret');
    assert.equal(stayed.cookie, 'sid=1');

    // The same server under another host name is a different origin.
    const elsewhere = site.url('/headers').replace('127.0.0.1', 'localhost');
    const crossOrigin = await guardedFetch(open, site.url(`/redirect?to=${encodeURIComponent(elsewhere)}`), {
      headers,
    });
    const left = JSON.parse(crossOrigin.body.toString()) as Record<string, string>;
    assert.equal(left.authorization, undefined);
    assert.equal(left.cookie, undefined);
    assert.equal(left['x-trace'], 'kept');
  });

  test('refuses blocked destinations, including ones reached by redirect', async () => {
    await assert.rejects(guardedFetch(strict, site.url('/plain')), Forbidden);
    await assert.rejects(guardedFetch(strict, 'file:///etc/passwd'), Forbidden);
    // A guard that allows only the first hop: the redirect target must still be checked.
    const firstHopOnly = new UrlGuard({
      blocklistDisabled: false,
      allowFileProtocol: false,
      resolve: async () => ['93.184.216.34'],
    });
    const seen: string[] = [];
    const guard = {
      inspectsRequests: true,
      check: async (url: string) => {
        seen.push(url);
        return url.includes('/redirect') ? { allowed: true } : firstHopOnly.check(url);
      },
    } as unknown as UrlGuard;
    await assert.rejects(guardedFetch(guard, site.url('/redirect?to=/plain')), Forbidden);
    assert.equal(seen.length, 2);
  });

  test('caps the body, stops redirect loops and times out', async () => {
    const capped = await guardedFetch(open, site.url('/article'), { maxBytes: 100 });
    assert.equal(capped.body.length, 100);
    assert.equal(capped.truncated, true);
    await assert.rejects(
      guardedFetch(open, site.url('/redirect?to=/redirect%3Fto%3D%2Fredirect'), { maxRedirects: 1 }),
      BadGateway,
    );
    await assert.rejects(guardedFetch(open, site.url('/slow?ms=3000'), { timeoutMs: 150 }), BadGateway);
  });
});
