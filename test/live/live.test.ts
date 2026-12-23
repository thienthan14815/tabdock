import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import {
  centreOf,
  collectEvents,
  extension,
  handshakeStatus,
  pause,
  PATIENCE_MS,
  streamUrl,
  Viewer,
  type Result,
} from './helpers.ts';

const TOKEN = 'live-token';
const TEST = { timeout: 180_000 };
const JPEG_MAGIC = 'ffd8';
const PNG_MAGIC = '89504e47';

interface Driven {
  browser: Browser;
  page: Page;
  session: CDPSession;
  targetId: string;
}

describe('live view', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    server = await startTestServer({ TOKEN, TIMEOUT: '600000' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const drive = async (path = '/form'): Promise<Driven> => {
    const browser = await puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}` });
    const page = await browser.newPage();
    await page.goto(site.url(path));
    const session = await page.createCDPSession();
    const { pageId } = await extension(session, 'Tabdock.pageId');
    return { browser, page, session, targetId: String(pageId) };
  };

  const finish = async (browser: Browser): Promise<void> => {
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0, PATIENCE_MS);
  };

  const api = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${server.http}${path}${path.includes('?') ? '&' : '?'}token=${TOKEN}`, init);

  const valueOf = (page: Page, selector: string): Promise<string> =>
    page.$eval(selector, (element) => (element as HTMLInputElement).value);

  test('liveURL answers with a link of the documented shape that carries no token', TEST, async () => {
    const { browser, session, targetId } = await drive();
    const result = await extension(session, 'Tabdock.liveURL');
    const liveURL = String(result.liveURL);
    assert.equal(result.error, null);
    assert.match(
      liveURL,
      new RegExp(`^${server.http}/live/index\\.html\\?i=[A-Za-z0-9_-]{32}&t=30000&showBrowserInterface=false$`),
    );
    assert.ok(!liveURL.includes(TOKEN));
    assert.equal(result.liveURLId, new URL(liveURL).searchParams.get('i'));
    assert.equal(result.timeout, 30_000);
    assert.equal(result.targetId, targetId);

    const page = await fetch(liveURL);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
    const html = await page.text();
    assert.ok(!html.includes(String(result.liveURLId)), 'the page must not echo request data');

    // The older command prefix, explicit options, and a timeout above the limit.
    const older = await extension(session, 'Browserless.liveURL', { timeout: 1e12, quality: 40, type: 'png' });
    assert.equal(older.error, null);
    assert.equal(older.timeout, 24 * 60 * 60 * 1000);
    assert.notEqual(older.liveURLId, result.liveURLId);

    await assert.rejects(extension(session, 'Tabdock.liveURL', { bogus: true }), /unknown property "bogus"/);
    await assert.rejects(extension(session, 'Tabdock.liveURL', { quality: 0 }), /quality/);
    await assert.rejects(extension(session, 'Tabdock.liveURL', { mode: 'window' }), /mode/);
    const missing = await extension(session, 'Tabdock.liveURL', { targetId: 'NOSUCHPAGE' });
    assert.equal(missing.liveURL, null);
    assert.equal(missing.liveURLId, null);
    assert.match(String(missing.error), /No open page/);
    await finish(browser);
  });

  test('the viewer page and the stream answer 404 for unknown ids and 400 for unknown parameters', TEST, async () => {
    const { browser, session } = await drive();
    const { liveURL } = await extension(session, 'Tabdock.liveURL');
    const unknown = 'x'.repeat(32);

    assert.equal((await fetch(`${server.http}/live/index.html?i=${unknown}`)).status, 404);
    assert.equal((await fetch(`${server.http}/live/index.html?i=short`)).status, 404);
    assert.equal(await handshakeStatus(`${server.ws}/live/${unknown}`), 404);
    assert.equal(await handshakeStatus(`${server.ws}/live/short`), 404);

    assert.equal((await fetch(`${server.http}/live/index.html`)).status, 400);
    const extra = await fetch(`${String(liveURL)}&token=${TOKEN}`);
    assert.equal(extra.status, 400);
    assert.match(await extra.text(), /token/);
    assert.equal(await handshakeStatus(`${streamUrl(String(liveURL))}?debug=1`), 400);

    // Only the three viewer files exist under /live.
    for (const name of ['viewer.css', 'viewer.js']) {
      const asset = await fetch(`${server.http}/live/${name}`);
      assert.equal(asset.status, 200, name);
      assert.match(asset.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      await asset.arrayBuffer();
    }
    assert.equal((await fetch(`${server.http}/live/viewer.js?v=1`)).status, 400);
    for (const name of ['index.htm', 'package.json', '..%2F..%2Fpackage.json', '%2e%2e%2fviewer.css']) {
      assert.equal((await fetch(`${server.http}/live/${name}`)).status, 404, name);
    }
    await finish(browser);
  });

  test('a viewer is announced to the client and receives frames', TEST, async () => {
    const { browser, page, session } = await drive();
    const connected = collectEvents(session, 'Tabdock.liveViewerConnected');
    const { liveURL, liveURLId } = await extension(session, 'Tabdock.liveURL', { showTimer: false });

    const viewer = await Viewer.open(String(liveURL));
    const hello = await viewer.message('hello');
    assert.equal(hello.interactable, true);
    assert.equal(hello.imageType, 'image/jpeg');
    assert.equal(hello.showTimer, false);
    assert.equal(hello.card, null);
    assert.ok(Number(hello.remainingMs) > 0 && Number(hello.remainingMs) <= 30_000);
    assert.equal((await viewer.firstFrame()).subarray(0, 2).toString('hex'), JPEG_MAGIC);
    assert.deepEqual(await viewer.message('geometry'), { type: 'geometry', width: 800, height: 600 });
    await waitFor(() => connected.length === 1, PATIENCE_MS);
    assert.deepEqual(connected[0], { liveURLId });

    // A change on the page produces a new frame, also after a navigation.
    const changed = viewer.nextFrame();
    await page.evaluate(() => {
      document.body.style.background = 'rgb(200, 30, 30)';
    });
    await changed;
    const navigated = viewer.nextFrame();
    await page.goto(site.url('/tall'));
    await navigated;

    // A second viewer joins a page that is not changing and still gets the current picture.
    const second = await Viewer.open(String(liveURL));
    await second.firstFrame();
    await waitFor(() => connected.length === 2, PATIENCE_MS);
    await second.close();
    await viewer.close();

    // A viewer that comes back after everyone left gets a fresh frame, as PNG when asked for.
    const png = await extension(session, 'Tabdock.liveURL', { type: 'png' });
    const again = await Viewer.open(String(png.liveURL));
    assert.equal((await again.firstFrame()).subarray(0, 4).toString('hex'), PNG_MAGIC);
    await again.close();
    const returning = await Viewer.open(String(png.liveURL));
    await returning.firstFrame();
    await returning.close();
    await finish(browser);
  });

  test('clicks, typing, text, wheel and touch from an interactable viewer reach the page', TEST, async () => {
    const { browser, page, session } = await drive();
    const { liveURL } = await extension(session, 'Tabdock.liveURL');
    const viewer = await Viewer.open(String(liveURL));
    await viewer.firstFrame();

    viewer.click(await centreOf(page, '#name'));
    viewer.type('hi7');
    await waitFor(async () => (await valueOf(page, '#name')) === 'hi7', PATIENCE_MS);
    viewer.send({ type: 'text', text: ' there' });
    await waitFor(async () => (await valueOf(page, '#name')) === 'hi7 there', PATIENCE_MS);
    viewer.send({ type: 'key', action: 'down', key: 'Backspace', code: 'Backspace' });
    viewer.send({ type: 'key', action: 'up', key: 'Backspace', code: 'Backspace' });
    await waitFor(async () => (await valueOf(page, '#name')) === 'hi7 ther', PATIENCE_MS);

    viewer.click(await centreOf(page, '#agree'));
    await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);

    // A tap with a finger presses the submit button.
    const submit = await centreOf(page, '#submit');
    viewer.send({ type: 'touch', action: 'start', points: [{ id: 0, ...submit }] });
    viewer.send({ type: 'touch', action: 'end', points: [] });
    await waitFor(
      async () => (await page.$eval('#result', (element) => element.textContent)) === 'submitted:hi7 ther:true:red',
      PATIENCE_MS,
    );

    // Copy, cut and paste shortcuts would use the clipboard of the server machine; they are not passed on.
    viewer.click(await centreOf(page, '#name'));
    viewer.send({ type: 'key', action: 'down', key: 'a', code: 'KeyA', modifiers: 2 });
    viewer.send({ type: 'key', action: 'up', key: 'a', code: 'KeyA', modifiers: 2 });
    viewer.send({ type: 'key', action: 'down', key: 'x', code: 'KeyX', modifiers: 2 });
    viewer.send({ type: 'key', action: 'up', key: 'x', code: 'KeyX', modifiers: 2 });
    viewer.type('z');
    await waitFor(async () => (await valueOf(page, '#name')) === 'z', PATIENCE_MS);

    await page.goto(site.url('/tall'));
    await viewer.nextFrame();
    viewer.send({ type: 'wheel', x: 200, y: 200, deltaX: 0, deltaY: 400 });
    await waitFor(() => page.evaluate(() => window.scrollY > 0), PATIENCE_MS);
    await viewer.close();
    await finish(browser);
  });

  test('a read-only viewer sees the page but cannot act on it', TEST, async () => {
    const { browser, page, session } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const { liveURL, liveURLId } = await extension(session, 'Tabdock.liveURL', { interactable: false });
    const viewer = await Viewer.open(String(liveURL));
    assert.equal((await viewer.message('hello')).interactable, false);
    await viewer.firstFrame();

    viewer.click(await centreOf(page, '#name'));
    viewer.type('nope');
    viewer.click(await centreOf(page, '#agree'));
    viewer.send({ type: 'text', text: 'nope' });
    viewer.send({ type: 'verdict', result: 'done' });
    await pause(1500);
    assert.equal(await valueOf(page, '#name'), '');
    assert.equal(await page.$eval('#agree', (element) => (element as HTMLInputElement).checked), false);
    assert.equal(completed.length, 0);

    const status = await api(`/browser/${server.services.browsers.list()[0]?.id}/live/${String(liveURLId)}`);
    assert.deepEqual(
      { ...((await status.json()) as Result), expiresAt: 0 },
      { status: 'open', reason: null, feedback: null, interactable: false, viewerCount: 1, expiresAt: 0 },
    );
    await viewer.close();
    await finish(browser);
  });

  test('malformed viewer messages are ignored and the stream keeps working', TEST, async () => {
    const { browser, page, session } = await drive();
    const { liveURL } = await extension(session, 'Tabdock.liveURL');
    const viewer = await Viewer.open(String(liveURL));
    await viewer.firstFrame();

    const name = await centreOf(page, '#name');
    const garbage: unknown[] = [
      'not json',
      '{"type":',
      '[]',
      'null',
      '42',
      Buffer.from([0, 1, 2, 3]),
      {},
      { type: 'nonsense' },
      { type: 'mouse' },
      { type: 'mouse', action: 'down', x: 'left', y: 10, button: 'left' },
      { type: 'mouse', action: 'down', x: Number.MAX_VALUE, y: 10, button: 'left' },
      { type: 'mouse', action: 'down', ...name, button: 'fourth' },
      { type: 'mouse', action: 'down', ...name, button: 'left', clickCount: 99 },
      { type: 'mouse', action: 'down', ...name, button: 'left', extra: true },
      { type: 'mouse', action: 'down', ...name },
      { type: 'wheel', x: 1, y: 1, deltaY: '9' },
      { type: 'key', action: 'down', key: 'a', code: 'NotAKey' },
      { type: 'key', action: 'down', key: 'LaunchApplication1', code: 'KeyA' },
      { type: 'key', action: 'down', key: '\u0007', code: 'KeyA' },
      { type: 'key', action: 'press', key: 'a', code: 'KeyA' },
      { type: 'key', action: 'down', key: 'a', code: 'KeyA', modifiers: 64 },
      { type: 'text', text: '' },
      { type: 'text', text: 'x'.repeat(2001) },
      { type: 'text', text: 'bad\u0000text' },
      { type: 'text', text: ['a'] },
      { type: 'touch', action: 'start', points: [] },
      { type: 'touch', action: 'start', points: [{ id: 99, x: 1, y: 1 }] },
      { type: 'touch', action: 'start', points: 'all' },
      { type: 'touch', action: 'start', points: Array.from({ length: 11 }, (_, id) => ({ id, x: 1, y: 1 })) },
      { type: 'verdict', result: 'maybe' },
      { type: 'verdict', result: 'failed', category: 'made-up' },
      { type: 'size', width: 'wide', height: 600 },
      // As long as a message may be, and still not text the page will take.
      { type: 'text', text: 'x'.repeat(16_000) },
    ];
    for (const message of garbage) viewer.send(message);
    await pause(1000);
    assert.equal(await valueOf(page, '#name'), '');
    assert.equal(viewer.closeCode, null);

    // Points outside the page are pulled back inside rather than refused.
    viewer.click({ x: -50, y: 99_999 });
    viewer.click(name);
    viewer.type('ok');
    await waitFor(async () => (await valueOf(page, '#name')) === 'ok', PATIENCE_MS);
    const frame = viewer.nextFrame();
    await page.evaluate(() => {
      document.body.style.background = 'rgb(20, 120, 220)';
    });
    await frame;
    await viewer.close();
    await finish(browser);
  });

  test('a viewer that floods the stream is cut off; the view and its other viewers carry on', TEST, async () => {
    const { browser, page, session } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const { liveURL } = await extension(session, 'Tabdock.liveURL');
    const steady = await Viewer.open(String(liveURL));
    await steady.firstFrame();

    // Far more messages than a person can produce.
    const chatty = await Viewer.open(String(liveURL));
    await chatty.message('hello');
    const move = JSON.stringify({ type: 'mouse', action: 'move', x: 10, y: 10 });
    for (let count = 0; count < 6000; count += 1) chatty.socket.send(move);
    assert.equal(await chatty.closed(), 1008);

    // Far more data than input ever needs, in messages that are each small enough to be read.
    const heavy = await Viewer.open(String(liveURL));
    await heavy.message('hello');
    const block = Buffer.alloc(15 * 1024);
    for (let count = 0; count < 200; count += 1) heavy.socket.send(block);
    assert.equal(await heavy.closed(), 1008);

    steady.click(await centreOf(page, '#agree'));
    await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);
    assert.equal(steady.closeCode, null);
    assert.equal(completed.length, 0);
    await steady.close();
    await finish(browser);
  });

  test('a viewer message above the size limit closes that viewer only', TEST, async () => {
    const { browser, page, session } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const { liveURL, liveURLId } = await extension(session, 'Tabdock.liveURL');
    const steady = await Viewer.open(String(liveURL));
    await steady.firstFrame();

    // The longest text a viewer may send, written the way that takes the most room, still fits.
    const fits = await Viewer.open(String(liveURL));
    await fits.message('hello');
    fits.click(await centreOf(page, '#name'));
    const longest = `{"type":"text","text":"${'\\u20ac'.repeat(2000)}"}`;
    assert.ok(longest.length > 12_000 && longest.length <= 16 * 1024);
    fits.send(longest);
    await waitFor(async () => (await valueOf(page, '#name')) === '\u20ac'.repeat(2000), PATIENCE_MS);
    assert.equal(fits.closeCode, null);

    // One byte more than a message may have. The socket is closed before the message is read.
    for (const oversized of ['x'.repeat(16 * 1024 + 1), Buffer.alloc(16 * 1024 + 1), 'y'.repeat(3 * 1024 * 1024)]) {
      const greedy = await Viewer.open(String(liveURL));
      await greedy.message('hello');
      greedy.send(oversized);
      assert.equal(await greedy.closed(), 1009);
    }

    // The view is still open and its other viewers still see and act.
    assert.equal(steady.closeCode, null);
    assert.equal(fits.closeCode, null);
    const frame = steady.nextFrame();
    steady.click(await centreOf(page, '#agree'));
    await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);
    await frame;
    assert.equal(completed.length, 0);
    const root = `/browser/${server.services.browsers.list()[0]?.id}/live/${String(liveURLId)}`;
    const status = async (): Promise<Result> => (await (await api(root)).json()) as Result;
    await waitFor(async () => (await status()).viewerCount === 2, PATIENCE_MS);
    assert.equal((await status()).status, 'open');
    await fits.close();
    await steady.close();
    await finish(browser);
  });

  test('options that repeat a default are accepted; what the viewer cannot do is refused', TEST, async () => {
    const { browser, session, targetId } = await drive();
    const managed = server.services.browsers.list()[0];
    assert.ok(managed);
    const post = (body: Result): Promise<Response> =>
      api(`/browser/${managed.id}/live`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Every option of the command at the value a client gets without asking.
    const defaults: Result = {
      mode: 'follow',
      interactable: true,
      resizable: true,
      timeout: 30_000,
      quality: 70,
      type: 'jpeg',
      showTimer: false,
      showBrowserInterface: false,
      allowCloseBrowser: false,
      allowUserNavigation: false,
      fileUpload: true,
      detached: false,
      compressed: true,
      captureScale: 1,
      emulateComponents: true,
      downloadToViewer: true,
      instructionsLayout: 'modal',
      instructionsFormat: 'text',
    };
    const spelled = await extension(session, 'Tabdock.liveURL', defaults);
    assert.equal(spelled.error, null);
    assert.equal(spelled.timeout, 30_000);
    assert.equal(spelled.targetId, targetId);
    const plain = await Viewer.open(String(spelled.liveURL));
    const hello = await plain.message('hello');
    assert.deepEqual(
      { interactable: hello.interactable, resizable: hello.resizable, showTimer: hello.showTimer, card: hello.card },
      { interactable: true, resizable: true, showTimer: false, card: null },
    );
    await plain.close();

    // One at a time, so that no value hides behind another; then the other value of the options
    // that change nothing here, which is what this viewer does anyway.
    const harmless: Result[] = [
      ...Object.entries(defaults).map(([name, value]) => ({ [name]: value })),
      { fileUpload: false },
      { compressed: false },
      { emulateComponents: false },
      { downloadToViewer: false },
      { detached: true },
    ];
    for (const option of harmless) {
      const made = await extension(session, 'Browserless.liveURL', option);
      assert.equal(made.error, null, JSON.stringify(option));
      assert.match(String(made.liveURL), /\/live\/index\.html\?i=/, JSON.stringify(option));
    }

    // What asks for more than the default, and is not there, is refused with the reason.
    const refused: Result = {
      showBrowserInterface: true,
      allowCloseBrowser: true,
      allowUserNavigation: true,
      captureScale: 2,
    };
    for (const [name, value] of Object.entries(refused)) {
      await assert.rejects(
        extension(session, 'Tabdock.liveURL', { [name]: value }),
        new RegExp(`${name}=${String(value)} is not supported\\. \\w`),
        name,
      );
    }

    // Over HTTP the defaults differ: view-only, not resized, and with the browser interface unless a page is named.
    const overHttp: Result = {
      mode: 'follow',
      interactable: false,
      resizable: false,
      timeout: 900_000,
      quality: 70,
      type: 'jpeg',
      showTimer: false,
      showBrowserInterface: true,
      allowCloseBrowser: false,
      allowUserNavigation: false,
      fileUpload: true,
      detached: false,
      instructionsFormat: 'text',
    };
    const created = await post(overHttp);
    assert.equal(created.status, 200, await created.clone().text());
    assert.equal(((await created.json()) as Result).timeout, 900_000);
    const named = await post({ targetId, mode: 'tab', showBrowserInterface: false });
    assert.equal(named.status, 200);
    await named.arrayBuffer();

    for (const body of [
      { targetId, showBrowserInterface: true },
      { allowCloseBrowser: true },
      { allowUserNavigation: true },
      { captureScale: 2 },
    ]) {
      const response = await post(body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.match(await response.text(), /=(true|2) is not supported\. \w/, JSON.stringify(body));
    }
    await finish(browser);
  });

  test('a link takes five viewers and refuses the sixth with 429', TEST, async () => {
    const { browser, session } = await drive();
    const { liveURL } = await extension(session, 'Tabdock.liveURL', { interactable: false });
    const viewers: Viewer[] = [];
    for (let count = 0; count < 5; count += 1) viewers.push(await Viewer.open(String(liveURL)));
    assert.equal(await handshakeStatus(streamUrl(String(liveURL))), 429);

    await viewers[0]?.close();
    const replacement = await Viewer.open(String(liveURL));
    await replacement.message('hello');
    for (const viewer of [...viewers, replacement]) await viewer.close();
    await finish(browser);
  });

  test('liveComplete reports close, timeout and a closed page; ended links answer 404', TEST, async () => {
    const { browser, session, targetId } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const expectGone = async (liveURL: string): Promise<void> => {
      assert.equal((await fetch(liveURL)).status, 404);
      assert.equal(await handshakeStatus(streamUrl(liveURL)), 404);
    };

    // Closed by the client.
    const first = await extension(session, 'Tabdock.liveURL');
    const viewer = await Viewer.open(String(first.liveURL));
    await viewer.message('hello');
    assert.deepEqual(await extension(session, 'Tabdock.closeLiveURL', { liveURLId: first.liveURLId }), {
      error: null,
      liveURLId: first.liveURLId,
    });
    assert.deepEqual(await viewer.message('end'), { type: 'end', reason: 'closed' });
    assert.equal(await viewer.closed(), 1000);
    await waitFor(() => completed.length === 1, PATIENCE_MS);
    assert.deepEqual(completed[0], { liveURLId: first.liveURLId, reason: 'closed', targetId });
    await expectGone(String(first.liveURL));
    const twice = await extension(session, 'Tabdock.closeLiveURL', { liveURLId: first.liveURLId });
    assert.match(String(twice.error), /No open live view/);
    await assert.rejects(extension(session, 'Tabdock.closeLiveURL', {}), /liveURLId/);
    await assert.rejects(
      extension(session, 'Tabdock.closeLiveURL', { liveURLId: first.liveURLId, force: true }),
      /unknown property "force"/,
    );

    // Expired.
    const second = await extension(session, 'Tabdock.liveURL', { timeout: 3000 });
    assert.equal(second.timeout, 3000);
    const waiting = await Viewer.open(String(second.liveURL));
    assert.deepEqual(await waiting.message('end'), { type: 'end', reason: 'timeout' });
    await waitFor(() => completed.length === 2, PATIENCE_MS);
    assert.deepEqual(completed[1], { liveURLId: second.liveURLId, reason: 'timeout', targetId });
    await expectGone(String(second.liveURL));

    // A new link for the same page takes the place of the previous one.
    const third = await extension(session, 'Tabdock.liveURL');
    const fourth = await extension(session, 'Tabdock.liveURL');
    await waitFor(() => completed.length === 3, PATIENCE_MS);
    assert.deepEqual(completed[2], { liveURLId: third.liveURLId, reason: 'closed', targetId });
    await expectGone(String(third.liveURL));
    assert.equal((await fetch(String(fourth.liveURL))).status, 200);

    // The page of a link is closed. The link was made from another page, whose session lives on.
    const other = await browser.newPage();
    await other.goto(site.url('/tall'));
    const otherId = String((await extension(await other.createCDPSession(), 'Tabdock.pageId')).pageId);
    const fifth = await extension(session, 'Tabdock.liveURL', { targetId: otherId });
    assert.equal(fifth.targetId, otherId);
    const watcher = await Viewer.open(String(fifth.liveURL));
    await watcher.firstFrame();
    await other.close();
    assert.deepEqual(await watcher.message('end'), { type: 'end', reason: 'target_destroyed' });
    await waitFor(() => completed.length === 4, PATIENCE_MS);
    // The event reports it as closed; the status endpoint says what happened to the page.
    assert.deepEqual(completed[3], { liveURLId: fifth.liveURLId, reason: 'closed', targetId: otherId });
    await expectGone(String(fifth.liveURL));
    const managed = server.services.browsers.list()[0];
    const status = (await (await api(`/browser/${managed?.id}/live/${String(fifth.liveURLId)}`)).json()) as Result;
    assert.equal(status.status, 'closed');
    assert.equal(status.reason, 'target_destroyed');

    // Closing the browser ends what is left and disconnects its viewers.
    const last = await Viewer.open(String(fourth.liveURL));
    await last.message('hello');
    await finish(browser);
    assert.deepEqual(await last.message('end'), { type: 'end', reason: 'target_destroyed' });
    await expectGone(String(fourth.liveURL));
  });

  test('instructions are shown to viewers, can be replaced, and a viewer can report the outcome', TEST, async () => {
    const { browser, session, targetId } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const { liveURL, liveURLId } = await extension(session, 'Tabdock.liveURL', {
      instructions: 'Sign in for me.',
      requesterName: 'Ada',
    });
    const viewer = await Viewer.open(String(liveURL));
    assert.deepEqual((await viewer.message('hello')).card, {
      layout: 'modal',
      format: 'text',
      title: null,
      summary: 'Sign in for me.',
      steps: [],
      currentStep: null,
      doneLabel: "I'm finished",
      failLabel: "I can't finish this",
      requesterName: 'Ada',
    });

    assert.deepEqual(
      await extension(session, 'Tabdock.setLiveURLInstructions', {
        liveURLId,
        instructions: {
          title: 'Two steps',
          steps: ['Open the menu', 'Enter the code'],
          currentStep: 1,
          layout: 'panel',
        },
        doneLabel: 'All done',
      }),
      { error: null, liveURLId },
    );
    const update = await viewer.message('card');
    assert.deepEqual(update.card, {
      layout: 'panel',
      format: 'text',
      title: 'Two steps',
      summary: null,
      steps: ['Open the menu', 'Enter the code'],
      currentStep: 1,
      doneLabel: 'All done',
      failLabel: "I can't finish this",
      requesterName: null,
    });

    await assert.rejects(
      extension(session, 'Tabdock.setLiveURLInstructions', { liveURLId, steps: ['one'], currentStep: 3 }),
      /currentStep/,
    );
    await assert.rejects(
      extension(session, 'Tabdock.setLiveURLInstructions', { liveURLId, colour: 'red' }),
      /unknown property "colour"/,
    );
    await assert.rejects(extension(session, 'Tabdock.setLiveURLInstructions', { instructions: 'x' }), /liveURLId/);
    const unknown = await extension(session, 'Tabdock.setLiveURLInstructions', {
      liveURLId: 'y'.repeat(32),
      instructions: 'x',
    });
    assert.match(String(unknown.error), /No open live view/);

    // The viewer says it could not finish; the client gets the reason and the feedback.
    viewer.send({ type: 'verdict', result: 'failed', category: 'verification', message: '  It asks for a code. ' });
    assert.deepEqual(await viewer.message('end'), { type: 'end', reason: 'userFailed' });
    await waitFor(() => completed.length === 1, PATIENCE_MS);
    const feedback = { category: 'verification', message: 'It asks for a code.' };
    assert.deepEqual(completed[0], { liveURLId, reason: 'userFailed', targetId, feedback });
    const managed = server.services.browsers.list()[0];
    const status = (await (await api(`/browser/${managed?.id}/live/${String(liveURLId)}`)).json()) as Result;
    assert.equal(status.status, 'closed');
    assert.equal(status.reason, 'userFailed');
    assert.deepEqual(status.feedback, feedback);

    const next = await extension(session, 'Tabdock.liveURL', { instructions: 'Try again.' });
    const helper = await Viewer.open(String(next.liveURL));
    await helper.message('hello');
    helper.send({ type: 'verdict', result: 'done' });
    await waitFor(() => completed.length === 2, PATIENCE_MS);
    assert.deepEqual(completed[1], { liveURLId: next.liveURLId, reason: 'userDone', targetId });
    await finish(browser);
  });

  test('the client hears when the last viewer has left, and the link stays open', TEST, async () => {
    const { browser, session, targetId } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const { liveURL, liveURLId } = await extension(session, 'Tabdock.liveURL');
    const viewer = await Viewer.open(String(liveURL));
    await viewer.message('hello');
    await viewer.close();
    await waitFor(() => completed.length === 1, PATIENCE_MS);
    assert.deepEqual(completed[0], { liveURLId, reason: 'viewerDisconnected', targetId });
    const back = await Viewer.open(String(liveURL));
    await back.firstFrame();
    await back.close();
    await finish(browser);
  });

  test('REST: pages, creating, inspecting and closing live links', TEST, async () => {
    const { browser, page, targetId } = await drive();
    const managed = server.services.browsers.list()[0];
    assert.ok(managed);
    const root = `/browser/${managed.id}`;
    const json = async (response: Response): Promise<Result> => {
      assert.equal(response.status, 200);
      return (await response.json()) as Result;
    };
    const post = (body?: unknown): Promise<Response> =>
      api(`${root}/live`, {
        method: 'POST',
        ...(body === undefined
          ? {}
          : {
              headers: { 'Content-Type': 'application/json' },
              body: typeof body === 'string' ? body : JSON.stringify(body),
            }),
      });

    // Pages. A browser shows one page per window, so `active` is checked against what each page says itself.
    const listing = (await json(await api(`${root}/pages`))).pages as Result[];
    assert.equal(listing.length, 2);
    const form = listing.find((entry) => entry.targetId === targetId);
    assert.ok(form);
    assert.deepEqual(Object.keys(form).sort(), ['active', 'browserContextId', 'targetId', 'title', 'url']);
    assert.equal(form.url, site.url('/form'));
    assert.equal(form.title, 'Form');
    assert.equal(form.active, true);
    assert.equal(typeof form.browserContextId, 'string');
    for (const open of await browser.pages()) {
      const { pageId } = await extension(await open.createCDPSession(), 'Tabdock.pageId');
      const visible = (await open.evaluate(() => document.visibilityState)) === 'visible';
      assert.equal(listing.find((entry) => entry.targetId === pageId)?.active, visible, open.url());
    }

    const minted = (await json(await api(`${root}/pages?mint=true`))).pages as Result[];
    for (const entry of minted) {
      assert.match(String(entry.liveURL), /\/live\/index\.html\?i=/);
      assert.ok(!String(entry.liveURL).includes(TOKEN));
      assert.equal(entry.interactable, false);
    }
    const mintedForm = minted.find((entry) => entry.targetId === targetId);
    const again = (await json(await api(`${root}/pages?mint=true`))).pages as Result[];
    assert.equal(again.find((entry) => entry.targetId === targetId)?.liveURLId, mintedForm?.liveURLId);

    // Create with the defaults: read-only, fifteen minutes, on the page the window shows.
    const created = await json(await post());
    assert.deepEqual(Object.keys(created).sort(), ['browserExpiresAt', 'liveURL', 'liveURLId', 'targetId', 'timeout']);
    assert.equal(created.targetId, targetId);
    assert.equal(created.timeout, 900_000);
    assert.equal(created.browserExpiresAt, null);
    assert.ok(!String(created.liveURL).includes(TOKEN));
    assert.equal((await fetch(String(created.liveURL))).status, 200);
    // The listing link was not displaced by the new one.
    assert.equal((await fetch(String(mintedForm?.liveURL))).status, 200);

    const viewer = await Viewer.open(String(created.liveURL));
    assert.equal((await viewer.message('hello')).interactable, false);
    await viewer.firstFrame();
    const open = await json(await api(`${root}/live/${String(created.liveURLId)}`));
    assert.deepEqual(Object.keys(open).sort(), [
      'expiresAt',
      'feedback',
      'interactable',
      'reason',
      'status',
      'viewerCount',
    ]);
    assert.equal(open.status, 'open');
    assert.equal(open.reason, null);
    assert.equal(open.interactable, false);
    assert.equal(open.viewerCount, 1);
    assert.ok(Number(open.expiresAt) > Date.now());

    // Create with options: interactable, on a named page, with a timeout that is capped.
    const custom = await json(
      await post({ targetId, interactable: true, timeout: 3_600_000, quality: 55, instructions: 'Hello' }),
    );
    assert.equal(custom.timeout, 900_000);
    assert.deepEqual(await viewer.message('end'), { type: 'end', reason: 'closed' });
    const replaced = await json(await api(`${root}/live/${String(created.liveURLId)}`));
    assert.equal(replaced.status, 'closed');
    assert.equal(replaced.reason, 'closed');
    assert.equal(replaced.viewerCount, 0);

    const interactive = await Viewer.open(String(custom.liveURL));
    await interactive.firstFrame();
    interactive.click(await centreOf(page, '#agree'));
    await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);

    // Close.
    assert.equal((await api(`${root}/live/${String(custom.liveURLId)}`, { method: 'DELETE' })).status, 204);
    assert.deepEqual(await interactive.message('end'), { type: 'end', reason: 'closed' });
    assert.equal((await api(`${root}/live/${String(custom.liveURLId)}`, { method: 'DELETE' })).status, 404);
    assert.equal((await json(await api(`${root}/live/${String(custom.liveURLId)}`))).status, 'closed');
    assert.equal((await fetch(String(custom.liveURL))).status, 404);

    // A short-lived link is reported as expired.
    const brief = await json(await post({ timeout: 1000 }));
    await waitFor(
      async () => (await json(await api(`${root}/live/${String(brief.liveURLId)}`))).status === 'expired',
      PATIENCE_MS,
    );
    assert.equal((await json(await api(`${root}/live/${String(brief.liveURLId)}`))).reason, 'timeout');

    // Errors.
    assert.equal((await fetch(`${server.http}${root}/pages`)).status, 401);
    assert.equal((await fetch(`${server.http}${root}/live`, { method: 'POST' })).status, 401);
    assert.equal((await api('/browser/no-such-browser/pages')).status, 404);
    assert.equal((await api('/browser/no-such-browser/live', { method: 'POST' })).status, 404);
    assert.equal((await api(`${root}/live/${'z'.repeat(32)}`)).status, 404);
    assert.equal((await api(`${root}/pages?mint=maybe`)).status, 400);
    assert.equal((await api(`${root}/pages?proxy=residential`)).status, 400);
    assert.equal((await api(`${root}/live?mode=tab`, { method: 'POST' })).status, 400);
    const unknownField = await post({ colour: 'red' });
    assert.equal(unknownField.status, 400);
    assert.match(await unknownField.text(), /unknown property "colour"/);
    const unsupported = await post({ targetId, showBrowserInterface: true });
    assert.equal(unsupported.status, 400);
    assert.match(await unsupported.text(), /showBrowserInterface=true is not supported/);
    assert.equal((await post('{not json')).status, 400);
    assert.equal((await post({ timeout: 5 })).status, 400);
    assert.equal((await post({ targetId: 'NOSUCHPAGE' })).status, 404);
    await finish(browser);
  });

  test('services.live creates and closes a view for other modules', TEST, async () => {
    const { browser, targetId } = await drive();
    const managed = server.services.browsers.list()[0];
    const live = server.services.live;
    assert.ok(managed && live);
    const base = { http: 'https://dock.example', ws: 'wss://dock.example' };

    const handle = await live.create(managed, targetId, { interactable: false, timeout: 20_000 }, base);
    assert.match(handle.liveURL, /^https:\/\/dock\.example\/live\/index\.html\?i=[A-Za-z0-9_-]{32}&t=20000&/);
    const viewer = await Viewer.open(`${server.http}/live/index.html?i=${handle.liveURLId}`);
    assert.equal((await viewer.message('hello')).interactable, false);
    await viewer.firstFrame();

    await assert.rejects(live.create(managed, targetId, { bogus: 1 }, base), /unknown property "bogus"/);
    await assert.rejects(live.create(managed, 'NOSUCHPAGE', {}, base), /No open page/);
    await assert.rejects(live.create(managed, '../etc', {}, base), /targetId/);

    assert.equal(await live.close(handle.liveURLId), true);
    assert.deepEqual(await viewer.message('end'), { type: 'end', reason: 'closed' });
    assert.equal(await live.close(handle.liveURLId), false);
    await finish(browser);
  });
});
