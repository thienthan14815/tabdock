import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { HttpError } from '../../src/errors.ts';
import { loadAuditor } from '../../src/rest/performance.ts';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { closeAll, expectBrowsersGone, expectStatus, expectTextError, jsonOf, post, restPaths } from './helpers.ts';

interface AuditReply {
  data: {
    lighthouseVersion: string;
    requestedUrl: string;
    audits: Record<string, { score: number | null }>;
    categories: Record<string, unknown>;
  };
}

describe('POST /performance', { timeout: 300_000 }, () => {
  let server: TestServer;
  let site: FixtureSite;
  /** The audit package is optional; without it the operation can only be checked for its 501. */
  let installed = true;

  before(async () => {
    installed = await loadAuditor().then(
      () => true,
      () => false,
    );
    site = await startFixtureSite();
    server = await startTestServer({ TIMEOUT: '120000' });
  });

  after(() => closeAll(server, site));

  test('says so when the audit package is not installed', async () => {
    await assert.rejects(loadAuditor('tabdock-test-package-that-does-not-exist'), (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 501);
      assert.match(error.message, /not installed/);
      return true;
    });
    if (!installed) expectTextError(await post(server, '/performance', { url: site.url('/') }), 501, /not installed/);
  });

  test('audits a page at all four paths', async (t) => {
    if (!installed) return t.skip('the optional lighthouse package is not installed');
    for (const path of restPaths('performance')) {
      const reply = await post(server, path, {
        url: site.url('/'),
        config: { extends: 'lighthouse:default', settings: { onlyAudits: ['document-title', 'meta-description'] } },
      });
      expectStatus(reply, 200);
      const { data } = jsonOf<AuditReply>(reply);
      assert.match(data.lighthouseVersion, /^\d+\./);
      assert.equal(data.requestedUrl, site.url('/'));
      assert.deepEqual(Object.keys(data.audits).sort(), ['document-title', 'meta-description']);
      assert.equal(data.audits['document-title']?.score, 1);
    }
    await expectBrowsersGone(server);
  });

  test('runs a whole category', async (t) => {
    if (!installed) return t.skip('the optional lighthouse package is not installed');
    const reply = await post(server, '/performance', {
      url: site.url('/article'),
      config: { settings: { onlyCategories: ['seo'] } },
    });
    expectStatus(reply, 200);
    const { data } = jsonOf<AuditReply>(reply);
    assert.deepEqual(Object.keys(data.categories), ['seo']);
    assert.ok(Object.keys(data.audits).length > 3);
  });

  test('refuses configuration that would load code or files into the server', async (t) => {
    if (!installed) return t.skip('the optional lighthouse package is not installed');
    const pageUrl = site.url('/');
    expectTextError(await post(server, '/performance', {}), 400, /url/);
    expectTextError(await post(server, '/performance', { url: pageUrl, budgets: [{ path: '/*' }] }), 400, /budgets/);
    expectTextError(
      await post(server, '/performance', { url: pageUrl, config: { artifacts: [{ id: 'X', gatherer: './x.js' }] } }),
      400,
      /artifacts/,
    );
    expectTextError(
      await post(server, '/performance', { url: pageUrl, config: { plugins: ['lighthouse-plugin-x'] } }),
      400,
      /plugins/,
    );
    expectTextError(
      await post(server, '/performance', { url: pageUrl, config: { settings: { auditMode: 'C:/somewhere' } } }),
      400,
      /auditMode/,
    );
    expectTextError(
      await post(server, '/performance', { url: pageUrl, config: { settings: { onlyCategories: ['pwa'] } } }),
      400,
      /pwa/,
    );
  });
});
