import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { collectEvents, extension, pause, PATIENCE_MS } from './helpers.ts';

const TEST = { timeout: 240_000 };
const MAX_BYTES = 50 * 1024 * 1024;
const CSV = 'id,name\n1,alpha\n2,beta\n';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg6Pj/HwAEmgKHIN7SxQAAAABJRU5ErkJggg==',
  'base64',
);

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

interface Driven {
  browser: Browser;
  page: Page;
  session: CDPSession;
}

describe('file transfer', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ TIMEOUT: '600000' });
    site.route('/picture', (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="picture"',
      });
      res.end(PNG);
    });
    site.route('/huge', (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(MAX_BYTES + 1),
        'Content-Disposition': 'attachment; filename="huge.bin"',
      });
      res.write(Buffer.alloc(64 * 1024));
      // The rest never comes: the transfer is expected to be stopped as soon as its size is known.
      setTimeout(() => res.destroy(), 20_000).unref();
    });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const drive = async (path: string): Promise<Driven> => {
    const browser = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium` });
    const page = await browser.newPage();
    await page.goto(site.url(path));
    return { browser, page, session: await page.createCDPSession() };
  };

  const finish = async (browser: Browser): Promise<void> => {
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0, PATIENCE_MS);
  };

  const collected = (): Promise<string[]> => readdir(server.services.config.downloadDir).catch(() => [] as string[]);

  /** What the page sees in its file input: name, type, size and a digest of the content of each file. */
  const chosen = (page: Page, selector = '#file'): Promise<Array<Record<string, unknown>>> =>
    page.$eval(selector, async (element) => {
      const files = [...((element as HTMLInputElement).files ?? [])];
      return Promise.all(
        files.map(async (file) => {
          const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
          const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
          return { name: file.name, type: file.type, size: file.size, sha256 };
        }),
      );
    });

  const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

  test('pageId names the page the command was sent from', TEST, async () => {
    const { browser, session } = await drive('/form');
    const { targetInfo } = await session.send('Target.getTargetInfo');
    assert.deepEqual(await extension(session, 'Tabdock.pageId'), { pageId: targetInfo.targetId });
    assert.deepEqual(await extension(session, 'Browserless.pageId'), { pageId: targetInfo.targetId });
    await assert.rejects(extension(session, 'Tabdock.pageId', { verbose: true }), /unknown property "verbose"/);

    const other = await browser.newPage();
    const second = await extension(await other.createCDPSession(), 'Tabdock.pageId');
    assert.match(String(second.pageId), /^[A-F0-9]{32}$/);
    assert.notEqual(second.pageId, targetInfo.targetId);
    await finish(browser);
  });

  test('uploadFile puts files into a file input as if the user had chosen them', TEST, async () => {
    const { browser, page, session } = await drive('/form');
    await page.evaluate(() => {
      const counts = { input: 0, change: 0 };
      Object.assign(window, { counts });
      const field = document.getElementById('file') as HTMLInputElement;
      field.addEventListener('input', () => (counts.input += 1));
      field.addEventListener('change', () => (counts.change += 1));
      // A page that has replaced built-ins must not be able to get in the way.
      Object.assign(window, { File: null, DataTransfer: null, atob: null });
    });

    assert.deepEqual(
      await extension(session, 'Tabdock.uploadFile', {
        selector: '#file',
        files: [{ name: 'note.txt', content: base64('hello upload'), mimeType: 'text/plain' }],
      }),
      { ok: true },
    );
    assert.deepEqual(await chosen(page), [
      { name: 'note.txt', type: 'text/plain', size: 12, sha256: sha256('hello upload') },
    ]);
    assert.deepEqual(await page.evaluate('window.counts'), { input: 1, change: 1 });

    // No name and no type: the documented default name, and a type taken from nothing.
    assert.deepEqual(
      await extension(session, 'Browserless.uploadFile', { selector: 'input[type=file]', files: [{ content: '' }] }),
      { ok: true },
    );
    assert.deepEqual(await chosen(page), [
      { name: 'file', type: 'application/octet-stream', size: 0, sha256: sha256('') },
    ]);

    // The type follows the name when it is not given. Content larger than one transport chunk arrives whole.
    const large = Buffer.alloc(5 * 1024 * 1024 + 123);
    for (let index = 0; index < large.length; index += 1) large[index] = (index * 31 + 7) % 256;
    assert.deepEqual(
      await extension(session, 'Tabdock.uploadFile', {
        selector: '#file',
        files: [{ name: 'photo.JPG', content: large.toString('base64') }],
      }),
      { ok: true },
    );
    assert.deepEqual(await chosen(page), [
      { name: 'photo.JPG', type: 'image/jpeg', size: large.length, sha256: sha256(large) },
    ]);

    // Several files need an input that takes several.
    const pair = [
      { name: 'a.csv', content: base64('a,b\n') },
      { name: 'b.json', content: base64('{}') },
    ];
    assert.deepEqual(await extension(session, 'Tabdock.uploadFile', { selector: '#file', files: pair }), {
      ok: false,
      error: 'InvalidTarget',
    });
    assert.equal((await chosen(page)).length, 1, 'a refused upload leaves the input as it was');
    await page.$eval('#file', (element) => element.setAttribute('multiple', ''));
    assert.deepEqual(await extension(session, 'Tabdock.uploadFile', { selector: '#file', files: pair }), { ok: true });
    assert.deepEqual(
      (await chosen(page)).map((file) => [file.name, file.type, file.size]),
      [
        ['a.csv', 'text/csv', 4],
        ['b.json', 'application/json', 2],
      ],
    );
    await finish(browser);
  });

  test('uploadFile reports a missing element, a wrong element and too much data', TEST, async () => {
    const { browser, page, session } = await drive('/form');
    const file = { name: 'note.txt', content: base64('x') };
    const upload = (params: object): Promise<Record<string, unknown>> =>
      extension(session, 'Tabdock.uploadFile', params);

    assert.deepEqual(await upload({ selector: '#missing', files: [file] }), { ok: false, error: 'SelectorNotFound' });
    assert.deepEqual(await upload({ selector: '))) not a selector', files: [file] }), {
      ok: false,
      error: 'SelectorNotFound',
    });
    assert.deepEqual(await upload({ selector: '#name', files: [file] }), { ok: false, error: 'InvalidTarget' });
    assert.deepEqual(await upload({ selector: '#submit', files: [file] }), { ok: false, error: 'InvalidTarget' });

    // One byte over the limit, counted over all files together, before anything reaches the page.
    const half = Buffer.alloc(MAX_BYTES / 2).toString('base64');
    assert.deepEqual(
      await upload({
        selector: '#file',
        files: [
          { name: 'one.bin', content: half },
          { name: 'two.bin', content: half },
          { name: 'three.bin', content: base64('!') },
        ],
      }),
      { ok: false, error: 'FileTooLarge' },
    );
    assert.deepEqual(await chosen(page), []);

    await assert.rejects(upload({ files: [file] }), /selector/);
    await assert.rejects(upload({ selector: '#file' }), /files/);
    await assert.rejects(upload({ selector: '#file', files: [] }), /files/);
    await assert.rejects(upload({ selector: '#file', files: [{ name: 'x' }] }), /content/);
    await assert.rejects(upload({ selector: '#file', files: [{ content: 'not base64!' }] }), /base64/);
    await assert.rejects(upload({ selector: '#file', files: [{ content: 'QQ=' }] }), /base64/);
    await assert.rejects(upload({ selector: '#file', files: [{ content: 'QUJDR' }] }), /base64/);
    assert.deepEqual(await upload({ selector: '#file', files: [{ content: 'QUI' }] }), { ok: true });
    assert.equal((await chosen(page))[0]?.sha256, sha256('AB'));
    await page.$eval('#file', (element) => {
      (element as HTMLInputElement).value = '';
    });
    await assert.rejects(upload({ selector: '#file', files: [{ name: '../../x', content: '' }] }), /name/);
    await assert.rejects(upload({ selector: '#file', files: [{ name: 'C:\\x', content: '' }] }), /name/);
    await assert.rejects(upload({ selector: '#file', files: [{ content: '', mimeType: 'nonsense' }] }), /mimeType/);
    await assert.rejects(upload({ selector: '#file', files: [file], path: '/etc/passwd' }), /unknown property "path"/);
    await assert.rejects(upload({ selector: '#file', files: [{ ...file, path: 'C:\\x' }] }), /unknown property "path"/);
    assert.deepEqual(await chosen(page), []);
    await finish(browser);
  });

  test('downloads are reported through fileDownloaded once setDownloadEnabled turned them on', TEST, async () => {
    const { browser, page, session } = await drive('/download-page');
    const downloads = collectEvents(session, 'Tabdock.fileDownloaded');
    // Left to itself, a browser saves into a folder of its own data directory, never into the
    // Downloads folder of whoever runs the server.
    const profile = server.services.browsers.list()[0]?.userDataDir ?? '';
    assert.ok(profile.startsWith(`${server.dataDir}${sep}`), profile);
    const ownDownloads = join(profile, 'Downloads');
    const kept = (): Promise<string[]> => readdir(ownDownloads).catch(() => [] as string[]);
    // A real click each time: a browser lets a page start only one download on its own.
    const start = async (path: string): Promise<void> => {
      await page.evaluate((address) => {
        document.getElementById('extra')?.remove();
        const link = document.createElement('a');
        link.id = 'extra';
        link.href = address;
        link.textContent = address;
        document.body.append(link);
      }, path);
      await page.click('#extra');
    };

    // Off: the browser keeps the file to itself and the client hears nothing.
    await page.click('#dl');
    await waitFor(async () => (await kept()).includes('report.csv'), PATIENCE_MS);
    await pause(500);
    assert.equal(downloads.length, 0);
    assert.deepEqual(await collected(), []);

    // On: the file is handed to the client, and does not stay on the server.
    assert.deepEqual(await extension(session, 'Tabdock.setDownloadEnabled', { enabled: true }), {
      ok: true,
      enabled: true,
    });
    const folders = await collected();
    assert.equal(folders.length, 1);
    const folder = join(server.services.config.downloadDir, String(folders[0]));
    await page.click('#dl');
    await waitFor(() => downloads.length === 1, PATIENCE_MS);
    assert.deepEqual(downloads[0], {
      filename: 'report.csv',
      mimeType: 'text/csv',
      size: CSV.length,
      data: base64(CSV),
    });
    await waitFor(async () => (await readdir(folder)).length === 0, PATIENCE_MS);
    assert.deepEqual(await kept(), ['report.csv']);

    // Turning it on twice changes nothing: still one folder, and one event per download. A client
    // that uses the older command prefix gets its events under that prefix.
    const older = collectEvents(session, 'Browserless.fileDownloaded');
    assert.deepEqual(await extension(session, 'Browserless.setDownloadEnabled', { enabled: true }), {
      ok: true,
      enabled: true,
    });
    assert.deepEqual(await collected(), folders);

    // A name without an extension: the type is read from the content.
    await start('/picture');
    await waitFor(() => older.length === 1, PATIENCE_MS);
    assert.deepEqual(older[0], {
      filename: 'picture',
      mimeType: 'image/png',
      size: PNG.length,
      data: PNG.toString('base64'),
    });
    assert.equal(downloads.length, 1);
    await extension(session, 'Tabdock.pageId');

    // Too large: stopped, and reported without content.
    await start('/huge');
    await waitFor(() => downloads.length === 2, PATIENCE_MS);
    assert.deepEqual(downloads[1], {
      filename: 'huge.bin',
      mimeType: 'application/octet-stream',
      size: MAX_BYTES + 1,
      error: 'FileTooLarge',
      maxBytes: MAX_BYTES,
    });
    await waitFor(async () => (await readdir(folder)).length === 0, PATIENCE_MS);

    // Off again: the folder goes, and the browser saves where it did before.
    assert.deepEqual(await extension(session, 'Tabdock.setDownloadEnabled', { enabled: false }), {
      ok: true,
      enabled: false,
    });
    assert.deepEqual(await collected(), []);
    await page.click('#dl');
    await waitFor(async () => (await kept()).length === 2, PATIENCE_MS);
    await pause(500);
    assert.equal(downloads.length + older.length, 3);

    assert.deepEqual(await extension(session, 'Tabdock.setDownloadEnabled'), { ok: true, enabled: false });
    await assert.rejects(extension(session, 'Tabdock.setDownloadEnabled', { enabled: 'yes' }), /enabled/);
    await assert.rejects(
      extension(session, 'Tabdock.setDownloadEnabled', { enabled: true, path: 'C:\\' }),
      /unknown property "path"/,
    );
    assert.deepEqual(await collected(), []);
    await finish(browser);
  });

  test('the download folder is removed when the client or the browser goes away', TEST, async () => {
    const first = await drive('/download-page');
    assert.equal((await extension(first.session, 'Tabdock.setDownloadEnabled', { enabled: true })).ok, true);
    assert.equal((await collected()).length, 1);
    // The client leaves without turning downloads off.
    await first.browser.disconnect();
    await waitFor(async () => (await collected()).length === 0, PATIENCE_MS);
    await waitFor(() => server.services.browsers.list().length === 0, PATIENCE_MS);

    // Two pages of one browser share a folder; it stays until the last of them is done with it.
    const second = await drive('/download-page');
    const other = await second.browser.newPage();
    await other.goto(site.url('/download-page'));
    const otherSession = await other.createCDPSession();
    const mine = collectEvents(second.session, 'Tabdock.fileDownloaded');
    const theirs = collectEvents(otherSession, 'Tabdock.fileDownloaded');
    await extension(second.session, 'Tabdock.setDownloadEnabled', { enabled: true });
    await extension(otherSession, 'Tabdock.setDownloadEnabled', { enabled: true });
    assert.equal((await collected()).length, 1);

    // Each page hears about its own download only.
    await other.click('#dl');
    await waitFor(() => theirs.length === 1, PATIENCE_MS);
    await pause(300);
    assert.equal(mine.length, 0);

    await extension(otherSession, 'Tabdock.setDownloadEnabled', { enabled: false });
    assert.equal((await collected()).length, 1);
    await second.page.bringToFront();
    await second.page.click('#dl');
    await waitFor(() => mine.length === 1, PATIENCE_MS);
    assert.equal(theirs.length, 1);

    // A page of a separate browser context, as isolated sessions use, is collected as well.
    const context = await second.browser.createBrowserContext();
    const isolated = await context.newPage();
    await isolated.goto(site.url('/download-page'));
    const isolatedSession = await isolated.createCDPSession();
    const isolatedDownloads = collectEvents(isolatedSession, 'Tabdock.fileDownloaded');
    assert.equal((await extension(isolatedSession, 'Tabdock.setDownloadEnabled', { enabled: true })).ok, true);
    assert.equal((await collected()).length, 1);
    await isolated.click('#dl');
    await waitFor(() => isolatedDownloads.length === 1, PATIENCE_MS);
    assert.equal(isolatedDownloads[0]?.filename, 'report.csv');
    assert.equal(mine.length, 1);

    // The browser closes with downloads still on.
    await finish(second.browser);
    await waitFor(async () => (await collected()).length === 0, PATIENCE_MS);
  });
});
