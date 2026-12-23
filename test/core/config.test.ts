import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ConfigError, loadConfig } from '../../src/config.ts';

describe('configuration', () => {
  test('uses documented defaults', () => {
    const config = loadConfig({});
    assert.equal(config.port, 3000);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.concurrent, 10);
    assert.equal(config.queued, 10);
    assert.equal(config.timeoutMs, 30_000);
    assert.equal(config.token, null);
    assert.equal(config.cors.enabled, false);
    assert.equal(config.allowGet, false);
    assert.equal(config.blocklistDisabled, false);
    assert.equal(config.maxPayloadBytes, 33_554_432);
  });

  test('reads values and aliases', () => {
    const config = loadConfig({
      TOKEN: 'secret',
      MAX_CONCURRENT_SESSIONS: '3',
      QUEUE_LENGTH: '0',
      TIMEOUT: '-1',
      ENABLE_CORS: 'true',
      PROXY_URL: 'https://browsers.example.com/base/',
      DEFAULT_LAUNCH_ARGS: '["--no-sandbox"]',
      LOG_LEVEL: 'DEBUG',
    });
    assert.equal(config.token, 'secret');
    assert.equal(config.concurrent, 3);
    assert.equal(config.queued, 0);
    assert.equal(config.timeoutMs, -1);
    assert.equal(config.cors.enabled, true);
    assert.equal(config.external?.href, 'https://browsers.example.com/base/');
    assert.deepEqual(config.defaultLaunchArgs, ['--no-sandbox']);
    assert.equal(config.logLevel, 'debug');
  });

  test('reports every problem at once', () => {
    assert.throws(
      () =>
        loadConfig({
          PORT: 'abc',
          CONCURRENT: '0',
          TIMEOUT: '0',
          HEALTH: 'maybe',
          QUEUE_ALERT_URL: 'ftp://x',
          LOG_FORMAT: 'xml',
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.problems.length, 6);
        return true;
      },
    );
  });

  test('reads the token from a file and refuses two token sources', () => {
    const directory = mkdtempSync(join(tmpdir(), 'tabdock-config-'));
    try {
      const file = join(directory, 'token');
      writeFileSync(file, 'from-file\n');
      assert.equal(loadConfig({ TOKEN_FILE: file }).token, 'from-file');
      assert.throws(() => loadConfig({ TOKEN_FILE: file, TOKEN: 'x' }), ConfigError);
      assert.throws(() => loadConfig({ TOKEN_FILE: join(directory, 'missing') }), ConfigError);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
