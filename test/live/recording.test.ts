import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { extension, pause, PATIENCE_MS } from './helpers.ts';

const TEST = { timeout: 240_000 };
const WEBM_MAGIC = '1a45dfa3';

interface Recorded {
  browser: Browser;
  page: Page;
  session: CDPSession;
}

/** Decodes a video from start to end with ffmpeg and returns what ffmpeg says about it. */
async function inspect(executable: string, video: Buffer): Promise<{ exitCode: number | null; report: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'tabdock-recording-check-'));
  try {
    const file = join(directory, 'video.webm');
    await writeFile(file, video);
    return await new Promise((resolve, reject) => {
      const child = spawn(executable, ['-hide_banner', '-nostdin', '-i', file, '-f', 'null', '-'], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let report = '';
      child.stderr.on('data', (chunk: Buffer) => {
        report += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('close', (exitCode) => resolve({ exitCode, report }));
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  }
}

describe('recording', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ TIMEOUT: '600000' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const connect = async (target: TestServer, query: string): Promise<Recorded> => {
    const browser = await puppeteer.connect({ browserWSEndpoint: `${target.ws}/chromium${query}` });
    const page = await browser.newPage();
    await page.goto(site.url('/tall'));
    return { browser, page, session: await page.createCDPSession() };
  };

  const finish = async (target: TestServer, browser: Browser): Promise<void> => {
    await browser.close();
    await waitFor(() => target.services.browsers.list().length === 0, PATIENCE_MS);
  };

  /** Folders of recordings in progress. A finished or discarded recording leaves none. */
  const workFolders = async (target: TestServer): Promise<string[]> => {
    const entries = await readdir(join(target.dataDir, 'tmp')).catch(() => [] as string[]);
    return entries.filter((name) => name.startsWith('recording-'));
  };

  const animate = async (page: Page, steps: number): Promise<void> => {
    for (let step = 1; step <= steps; step += 1) {
      await page.evaluate((top) => window.scrollTo(0, top), step * 150);
      await pause(120);
    }
  };

  const ffmpeg = (): string => server.services.config.executables.ffmpeg ?? 'ffmpeg';

  test('a browser started with record=true records its page as WebM', TEST, async () => {
    const { browser, page, session } = await connect(server, '?record=true');
    assert.deepEqual(await extension(session, 'Tabdock.startRecording'), { recording: true });
    assert.equal((await workFolders(server)).length, 1);

    const again = await extension(session, 'Tabdock.startRecording');
    assert.equal(again.recording, true);
    assert.match(String(again.error), /already running/);

    await animate(page, 14);
    const stopped = await extension(session, 'Tabdock.stopRecording');
    assert.deepEqual(Object.keys(stopped), ['value']);
    // The default encoding is one character per byte.
    const video = Buffer.from(String(stopped.value), 'latin1');
    assert.equal(video.subarray(0, 4).toString('hex'), WEBM_MAGIC);
    assert.ok(video.subarray(0, 64).includes('webm'));
    assert.ok(video.length > 4096, `only ${video.length} bytes`);
    const { exitCode, report } = await inspect(ffmpeg(), video);
    assert.equal(exitCode, 0, report);
    assert.match(report, /Video: vp8.*\b800x600\b/);
    const duration = /Duration: 00:00:(\d\d\.\d\d)/.exec(report);
    assert.ok(duration && Number(duration[1]) >= 1 && Number(duration[1]) < 60, report);

    assert.deepEqual(await workFolders(server), []);
    const nothing = await extension(session, 'Tabdock.stopRecording');
    assert.match(String(nothing.error), /No recording/);
    assert.equal(nothing.value, undefined);
    await finish(server, browser);
  });

  test('the size of the video and base64 output can be asked for; the older prefix works', TEST, async () => {
    const { browser, page, session } = await connect(server, '?record=true');
    assert.deepEqual(await extension(session, 'Browserless.startRecording', { width: 640, height: 360 }), {
      recording: true,
    });
    await animate(page, 8);
    const stopped = await extension(session, 'Browserless.stopRecording', { encoding: 'base64' });
    assert.match(String(stopped.value), /^[A-Za-z0-9+/]+={0,2}$/);
    const video = Buffer.from(String(stopped.value), 'base64');
    assert.equal(video.subarray(0, 4).toString('hex'), WEBM_MAGIC);
    const { exitCode, report } = await inspect(ffmpeg(), video);
    assert.equal(exitCode, 0, report);
    assert.match(report, /Video: vp8.*\b640x360\b/);

    await assert.rejects(extension(session, 'Tabdock.startRecording', { width: 4 }), /width/);
    await assert.rejects(extension(session, 'Tabdock.startRecording', { height: 5000 }), /height/);
    await assert.rejects(extension(session, 'Tabdock.startRecording', { fps: 60 }), /unknown property "fps"/);
    await assert.rejects(extension(session, 'Tabdock.stopRecording', { encoding: 'hex' }), /encoding/);
    assert.deepEqual(await workFolders(server), []);
    await finish(server, browser);
  });

  test('without record=true the recording commands answer with an error', TEST, async () => {
    const { browser, session } = await connect(server, '');
    const started = await extension(session, 'Tabdock.startRecording');
    assert.equal(started.recording, false);
    assert.match(String(started.error), /record=true/);
    assert.match(String((await extension(session, 'Tabdock.stopRecording')).error), /No recording/);
    assert.deepEqual(await workFolders(server), []);
    await finish(server, browser);
  });

  test('a recording nobody collects is discarded with its page, its client and its browser', TEST, async () => {
    const { browser, page, session } = await connect(server, '?record=true');
    assert.deepEqual(await extension(session, 'Tabdock.startRecording'), { recording: true });
    await animate(page, 3);
    await page.close();
    await waitFor(async () => (await workFolders(server)).length === 0, PATIENCE_MS);

    // A new recording, left running when the client goes away.
    const other = await browser.newPage();
    await other.goto(site.url('/tall'));
    assert.deepEqual(await extension(await other.createCDPSession(), 'Tabdock.startRecording'), { recording: true });
    assert.equal((await workFolders(server)).length, 1);
    await browser.disconnect();
    await waitFor(async () => (await workFolders(server)).length === 0, PATIENCE_MS);
    await waitFor(() => server.services.browsers.list().length === 0, PATIENCE_MS);
  });

  test('stopSessionRecording says that session replay is not available', TEST, async () => {
    const { browser, session } = await connect(server, '');
    const answer = await extension(session, 'Tabdock.stopSessionRecording');
    assert.deepEqual(Object.keys(answer), ['error']);
    assert.match(String(answer.error), /not available/);
    assert.deepEqual(await extension(session, 'Browserless.stopSessionRecording'), answer);
    await assert.rejects(extension(session, 'Tabdock.stopSessionRecording', { id: 1 }), /unknown property "id"/);
    await finish(server, browser);

    // Asking for replay at launch is refused: nothing on this server provides it.
    await assert.rejects(puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium?replay=true` }));
    assert.equal(server.services.browsers.list().length, 0);
  });

  test('a server without ffmpeg answers startRecording with an error and leaves nothing behind', TEST, async () => {
    const bare = await startTestServer({
      TIMEOUT: '600000',
      FFMPEG_PATH: join(tmpdir(), 'tabdock-test-no-such-ffmpeg'),
    });
    try {
      const { browser, session } = await connect(bare, '?record=true');
      const started = await extension(session, 'Tabdock.startRecording');
      assert.equal(started.recording, false);
      assert.match(String(started.error), /ffmpeg/);
      assert.deepEqual(await workFolders(bare), []);
      assert.match(String((await extension(session, 'Tabdock.stopRecording')).error), /No recording/);
      await finish(bare, browser);
    } finally {
      await bare.close();
    }
  });
});
