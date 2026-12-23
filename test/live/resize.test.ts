import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type Page, type Viewport } from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { centreOf, extension, pause, PATIENCE_MS, sizeOf, Viewer, type Result } from './helpers.ts';

const TOKEN = 'resize-token';
const TEST = { timeout: 180_000 };
/** The size Puppeteer gives every page it opens unless it is told otherwise. */
const CLIENT_SIZE = [800, 600, 1];

describe('live view that takes the size of its viewer', () => {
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

  const drive = async (
    defaultViewport?: Viewport | null,
  ): Promise<{ browser: Browser; page: Page; session: CDPSession; targetId: string }> => {
    const browser = await puppeteer.connect({
      browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}`,
      ...(defaultViewport === undefined ? {} : { defaultViewport }),
    });
    const page = await browser.newPage();
    await page.goto(site.url('/form'));
    const session = await page.createCDPSession();
    const { pageId } = await extension(session, 'Tabdock.pageId');
    return { browser, page, session, targetId: String(pageId) };
  };

  const finish = async (browser: Browser): Promise<void> => {
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0, PATIENCE_MS);
  };

  /** Waits until the page has this width, height and pixel ratio. */
  const becomes = async (page: Page, expected: number[]): Promise<void> => {
    let last: number[] = [];
    try {
      await waitFor(async () => {
        last = await sizeOf(page);
        return last.join() === expected.join();
      }, PATIENCE_MS);
    } catch {
      assert.deepEqual(last, expected);
    }
  };

  /** Waits until the stream has told a viewer that the page has this size. */
  const told = async (viewer: Viewer, width: number, height: number): Promise<void> => {
    try {
      await waitFor(() => viewer.geometry()?.width === width && viewer.geometry()?.height === height, PATIENCE_MS);
    } catch {
      assert.deepEqual(viewer.messages.filter((message) => message.type === 'geometry').slice(-4), [
        { type: 'geometry', width, height },
      ]);
    }
  };

  const size = (width: unknown, height: unknown, scale?: unknown): Result => ({
    type: 'size',
    width,
    height,
    ...(scale === undefined ? {} : { scale }),
  });

  test(
    'the page takes the size of the first viewer who can act, within bounds, and gets its own back',
    TEST,
    async () => {
      const { browser, page, session } = await drive();
      assert.deepEqual(await sizeOf(page), CLIENT_SIZE);
      const { liveURL } = await extension(session, 'Tabdock.liveURL');

      const first = await Viewer.open(String(liveURL));
      assert.equal((await first.message('hello')).resizable, true);
      await first.firstFrame();
      // Nothing changes until a viewer has said how large its window is.
      assert.deepEqual(await sizeOf(page), CLIENT_SIZE);

      // A phone held upright, with a dense screen.
      first.send(size(390, 700, 2));
      await becomes(page, [390, 700, 2]);
      await told(first, 390, 700);
      // Input still lands where the person points.
      first.click(await centreOf(page, '#agree'));
      await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);

      // A second viewer does not take the page away from the first one...
      const second = await Viewer.open(String(liveURL));
      await second.message('hello');
      second.send(size(900, 500, 1));
      await pause(1200);
      assert.deepEqual(await sizeOf(page), [390, 700, 2]);
      // ...but decides once the first one has left.
      await first.close();
      await becomes(page, [900, 500, 1]);

      // Sizes no window has are brought inside the bounds, and a dense screen cannot make a large page huge.
      second.send(size(99_999, 1, 50));
      await becomes(page, [2560, 240, 1.5]);
      second.send(size(100, 3000, 0.2));
      await becomes(page, [240, 2560, 1]);
      second.send(size(1280.4, 719.6, 2.9));
      await becomes(page, [1280, 720, 3]);

      // What is not a size is ignored.
      const junk = [
        size(undefined, 500),
        size('wide', 500),
        size(-5, 500),
        size(0, 500),
        size(500, 500, 0),
        size(500, 500, 'dense'),
        size(1e9, 500),
        size(Number.NaN, 500),
        { ...size(500, 500), extra: true },
      ];
      for (const message of junk) second.send(message);
      await pause(1000);
      assert.deepEqual(await sizeOf(page), [1280, 720, 3]);
      assert.equal(second.closeCode, null);

      // A window that is being dragged reports many sizes. The page takes the last one, in a few steps.
      await page.evaluate(() => {
        const counter = window as unknown as { resizes: number };
        counter.resizes = 0;
        window.addEventListener('resize', () => {
          counter.resizes += 1;
        });
      });
      for (let step = 0; step < 80; step += 1) second.send(size(600 + step, 400, 1));
      second.send(size(640, 480, 1));
      await becomes(page, [640, 480, 1]);
      await pause(800);
      const resizes = await page.evaluate(() => (window as unknown as { resizes: number }).resizes);
      assert.ok(resizes >= 1 && resizes < 10, `the page was resized ${resizes} times`);

      // The last viewer leaves and the page is as the client left it.
      await second.close();
      await becomes(page, CLIENT_SIZE);
      await finish(browser);
    },
  );

  test('a size is not taken from a view-only link, nor when resizing is turned off', TEST, async () => {
    const { browser, page, session } = await drive();
    const ignored = async (liveURL: unknown, interactable: boolean): Promise<void> => {
      const viewer = await Viewer.open(String(liveURL));
      const hello = await viewer.message('hello');
      assert.equal(hello.interactable, interactable);
      assert.equal(hello.resizable, false);
      await viewer.firstFrame();
      viewer.send(size(500, 700, 2));
      await pause(1200);
      assert.deepEqual(await sizeOf(page), CLIENT_SIZE);
      assert.deepEqual(viewer.geometry(), { type: 'geometry', width: 800, height: 600 });
      await viewer.close();
    };

    await ignored((await extension(session, 'Tabdock.liveURL', { resizable: false })).liveURL, true);
    // A spectator does not get to change the page, whatever the link was made with.
    await ignored((await extension(session, 'Tabdock.liveURL', { interactable: false })).liveURL, false);
    await ignored(
      (await extension(session, 'Tabdock.liveURL', { interactable: false, resizable: true })).liveURL,
      false,
    );

    // Over HTTP a link is view-only and does not resize unless both are asked for.
    const managed = server.services.browsers.list()[0];
    assert.ok(managed);
    const create = async (body: Result): Promise<Result> => {
      const response = await fetch(`${server.http}/browser/${managed.id}/live?token=${TOKEN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as Result;
    };
    await ignored((await create({})).liveURL, false);
    await ignored((await create({ interactable: true })).liveURL, true);
    await ignored((await create({ resizable: true })).liveURL, false);

    const asked = await Viewer.open(String((await create({ interactable: true, resizable: true })).liveURL));
    assert.equal((await asked.message('hello')).resizable, true);
    asked.send(size(500, 700, 2));
    await becomes(page, [500, 700, 2]);
    await asked.close();
    await becomes(page, CLIENT_SIZE);
    await finish(browser);
  });

  test('a page gets its size back when the view is closed, and when it moves on to another page', TEST, async () => {
    const { browser, page, session } = await drive();
    const first = await extension(session, 'Tabdock.liveURL');
    const viewer = await Viewer.open(String(first.liveURL));
    await viewer.firstFrame();
    viewer.send(size(500, 700, 2));
    await becomes(page, [500, 700, 2]);
    await extension(session, 'Tabdock.closeLiveURL', { liveURLId: first.liveURLId });
    await viewer.closed();
    await becomes(page, CLIENT_SIZE);

    // A view that follows the person gives each page it shows the viewer's size, one page at a time.
    const second = await extension(session, 'Tabdock.liveURL');
    const follower = await Viewer.open(String(second.liveURL));
    await follower.firstFrame();
    follower.send(size(520, 640, 1));
    await becomes(page, [520, 640, 1]);

    const made = await browser.newPage();
    await made.goto(site.url('/tall'));
    await becomes(made, [520, 640, 1]);
    await becomes(page, CLIENT_SIZE);
    await told(follower, 520, 640);

    await made.close();
    await becomes(page, [520, 640, 1]);
    await follower.close();
    await becomes(page, CLIENT_SIZE);
    await finish(browser);
  });

  test('a page the client gave no size returns to the size of its window', TEST, async () => {
    const { browser, page, session } = await drive(null);
    const natural = await sizeOf(page);
    assert.notDeepEqual(natural, [500, 700, 2]);
    const { liveURL } = await extension(session, 'Tabdock.liveURL');
    const viewer = await Viewer.open(String(liveURL));
    await viewer.firstFrame();
    viewer.send(size(500, 700, 2));
    await becomes(page, [500, 700, 2]);
    await viewer.close();
    await becomes(page, natural);

    // A browser that closes while one of its pages is resized takes the view with it and leaves nothing behind.
    const again = await Viewer.open(String(liveURL));
    await again.firstFrame();
    again.send(size(500, 700, 2));
    await becomes(page, [500, 700, 2]);
    await finish(browser);
  });
});
