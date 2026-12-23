import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type HTTPResponse, type Page } from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { centreOf, collectEvents, extension, pause, PATIENCE_MS, sizeOf, Viewer } from './helpers.ts';
import { OPENER, routePages, SIGN_IN, type Colour } from './pages.ts';

const TOKEN = 'viewer-page-token';
const TEST = { timeout: 180_000 };
const WAIT = { timeout: PATIENCE_MS };

interface Watcher {
  page: Page;
  response: HTTPResponse | null;
  /** Console errors and warnings, uncaught errors and failed requests of the viewer page. */
  problems: string[];
}

describe('live viewer page', () => {
  let server: TestServer;
  let site: FixtureSite;
  let driven: Browser;
  let watching: Browser;
  let page: Page;
  let session: CDPSession;

  before(async () => {
    site = await startFixtureSite();
    routePages(site);
    server = await startTestServer({ TOKEN, TIMEOUT: '600000' });
    const browserWSEndpoint = `${server.ws}/chromium?token=${TOKEN}`;
    driven = await puppeteer.connect({ browserWSEndpoint });
    watching = await puppeteer.connect({ browserWSEndpoint });
    page = await driven.newPage();
    session = await page.createCDPSession();
  });

  after(async () => {
    await watching?.close();
    await driven?.close();
    await server.close();
    await site.close();
  });

  /** Opens a live link the way a person would: in a browser, in a window that is not the page's size. */
  const watch = async (liveURL: unknown): Promise<Watcher> => {
    const viewer = await watching.newPage();
    await viewer.setViewport({ width: 1000, height: 560 });
    const problems: string[] = [];
    viewer.on('console', (message) => {
      if (message.type() !== 'log' && message.type() !== 'debug' && message.type() !== 'info') {
        problems.push(`console ${message.type()}: ${message.text()}`);
      }
    });
    viewer.on('pageerror', (error) => problems.push(`uncaught: ${String(error)}`));
    viewer.on('requestfailed', (request) => problems.push(`request failed: ${request.url()}`));
    const response = await viewer.goto(String(liveURL));
    return { page: viewer, response, problems };
  };

  const live = async (viewer: Page): Promise<void> => {
    await viewer.waitForSelector('#status[data-state="live"]', WAIT);
    await viewer.waitForSelector('#screen:not([hidden])', WAIT);
  };

  /** Where a point of the remote page, 800 by 600 unless said otherwise, is drawn in the viewer's window. */
  const onViewer = (
    viewer: Page,
    point: { x: number; y: number },
    [width, height]: number[] = [800, 600],
  ): Promise<{ x: number; y: number }> =>
    viewer.$eval(
      '#screen',
      (canvas, x, y, pageWidth, pageHeight) => {
        const box = canvas.getBoundingClientRect();
        return { x: box.left + (x / pageWidth) * box.width, y: box.top + (y / pageHeight) * box.height };
      },
      point.x,
      point.y,
      width ?? 800,
      height ?? 600,
    );

  /** Where the middle of an element of a remote page is drawn in the viewer's window. */
  const drawnAt = async (viewer: Page, remote: Page, selector: string): Promise<{ x: number; y: number }> =>
    onViewer(viewer, await centreOf(remote, selector), await sizeOf(remote));

  /** Waits until the picture in the viewer has this colour near its lower right corner. */
  const paints = (viewer: Page, [red, green, blue]: Colour): Promise<unknown> =>
    viewer.waitForFunction(
      (r, g, b) => {
        const canvas = document.getElementById('screen') as HTMLCanvasElement;
        if (canvas.hidden || canvas.width < 16 || canvas.height < 16) return false;
        // Read from a copy of the one pixel: reading the viewer's own canvas again and again makes
        // the browser warn about how that canvas was set up.
        const copy = document.createElement('canvas');
        copy.width = 1;
        copy.height = 1;
        const context = copy.getContext('2d', { willReadFrequently: true });
        context?.drawImage(canvas, canvas.width - 8, canvas.height - 8, 1, 1, 0, 0, 1, 1);
        const [pr = 255, pg = 255, pb = 255] = context?.getImageData(0, 0, 1, 1).data ?? [];
        return Math.abs(pr - r) < 40 && Math.abs(pg - g) < 40 && Math.abs(pb - b) < 40;
      },
      WAIT,
      red,
      green,
      blue,
    );

  /** The room the viewer page has for the picture, in its own pixels. */
  const room = (viewer: Page): Promise<number[]> =>
    viewer.$eval('#stage', (stage) => {
      const style = getComputedStyle(stage);
      return [
        Math.round(stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)),
        Math.round(stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)),
      ];
    });

  const text = (viewer: Page, selector: string): Promise<string> =>
    viewer.$eval(selector, (element) => (element.textContent ?? '').trim());

  const hidden = (viewer: Page, selector: string): Promise<boolean> =>
    viewer.$eval(selector, (element) => Boolean((element as HTMLElement).hidden));

  test('loads under a strict content security policy, without errors, and draws the page', TEST, async () => {
    await page.goto(site.url('/form'));
    await page.evaluate(() => {
      document.body.style.background = 'rgb(0, 90, 200)';
    });
    // The page keeps its own size here, so that the picture has to be scaled to fit the window.
    const { liveURL } = await extension(session, 'Tabdock.liveURL', { resizable: false, showTimer: true });
    const { page: viewer, response, problems } = await watch(liveURL);

    assert.equal(response?.status(), 200);
    const headers = response?.headers() ?? {};
    const policy = headers['content-security-policy'] ?? '';
    for (const directive of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "base-uri 'none'"]) {
      assert.ok(policy.split('; ').includes(directive), `${directive} missing from: ${policy}`);
    }
    assert.ok(!policy.includes('unsafe'), policy);
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['referrer-policy'], 'no-referrer');

    await live(viewer);
    // The picture really is the page: its lower right corner has the colour the page was given.
    await viewer.waitForFunction(() => {
      const canvas = document.getElementById('screen') as HTMLCanvasElement;
      if (canvas.width < 8 || canvas.height < 8) return false;
      const pixel = canvas.getContext('2d')?.getImageData(canvas.width - 8, canvas.height - 8, 1, 1).data;
      const [red = 255, green = 255, blue = 255] = pixel ?? [];
      return red < 40 && Math.abs(green - 90) < 40 && Math.abs(blue - 200) < 40;
    }, WAIT);

    // Scaled to fit the window, in the proportions of the page, and not cut off.
    const layout = await viewer.evaluate(() => {
      const canvas = document.getElementById('screen') as HTMLCanvasElement;
      const box = canvas.getBoundingClientRect();
      const stage = (document.getElementById('stage') as HTMLElement).getBoundingClientRect();
      return {
        frame: [canvas.width, canvas.height],
        ratio: box.width / box.height,
        scale: box.width / canvas.width,
        inside:
          box.left >= stage.left && box.top >= stage.top && box.right <= stage.right && box.bottom <= stage.bottom,
        scrolls: document.documentElement.scrollHeight > window.innerHeight,
      };
    });
    assert.deepEqual(layout.frame, [800, 600]);
    assert.ok(Math.abs(layout.ratio - 800 / 600) < 0.01, `ratio ${layout.ratio}`);
    assert.ok(layout.scale < 1, `scale ${layout.scale}`);
    assert.equal(layout.inside, true);
    assert.equal(layout.scrolls, false);

    assert.equal(await text(viewer, '#status-text'), 'Live');
    assert.equal(await text(viewer, '#mode'), 'Interactive');
    assert.match(await text(viewer, '#timer'), /^Expires in 00:(30|[0-2]\d)$/);

    // Nothing inline: no script or style in the document, and no event-handler attributes.
    const inline = await viewer.evaluate(() => ({
      blocks: document.querySelectorAll('script:not([src]), style').length,
      handlers: [...document.querySelectorAll('*')].flatMap((element) =>
        element.getAttributeNames().filter((name) => name.startsWith('on')),
      ),
      external: [...document.querySelectorAll('[src], link[href]')]
        .map((element) => element.getAttribute('src') ?? element.getAttribute('href') ?? '')
        .filter((address) => /^(https?:)?\/\//.test(address)),
    }));
    assert.deepEqual(inline, { blocks: 0, handlers: [], external: [] });
    assert.deepEqual(problems, []);
    await viewer.close();
  });

  test('mouse, keyboard, paste, touch and wheel on the viewer page act on the remote page', TEST, async () => {
    await page.goto(site.url('/form'));
    const { liveURL } = await extension(session, 'Tabdock.liveURL', { resizable: false });
    const { page: viewer, problems } = await watch(liveURL);
    await live(viewer);

    // A click lands on the small checkbox although the picture is scaled down.
    const agree = await onViewer(viewer, await centreOf(page, '#agree'));
    await viewer.mouse.click(agree.x, agree.y);
    await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);

    // Clicking the picture takes the keyboard; what is typed goes to the field that was clicked.
    const name = await onViewer(viewer, await centreOf(page, '#name'));
    await viewer.mouse.click(name.x, name.y);
    assert.equal(await viewer.evaluate(() => document.activeElement?.id), 'capture');
    await viewer.keyboard.type('Hello 42x');
    await viewer.keyboard.press('Backspace');
    const value = (): Promise<string> => page.$eval('#name', (element) => (element as HTMLInputElement).value);
    await waitFor(async () => (await value()) === 'Hello 42', PATIENCE_MS);

    // Pasted text is sent as text; the clipboard of the server is not involved.
    await viewer.$eval('#capture', (element) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', ' pasted');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await waitFor(async () => (await value()) === 'Hello 42 pasted', PATIENCE_MS);

    // Text from an input method or an on-screen keyboard arrives as an input event, not as keys.
    await viewer.$eval('#capture', (element) => {
      const field = element as HTMLTextAreaElement;
      field.value += '!';
      field.dispatchEvent(new InputEvent('input', { data: '!', inputType: 'insertText', bubbles: true }));
    });
    await waitFor(async () => (await value()) === 'Hello 42 pasted!', PATIENCE_MS);

    // A finger on the picture presses the button underneath it.
    const submit = await onViewer(viewer, await centreOf(page, '#submit'));
    await viewer.touchscreen.tap(submit.x, submit.y);
    await waitFor(
      async () =>
        (await page.$eval('#result', (element) => element.textContent)) === 'submitted:Hello 42 pasted!:true:red',
      PATIENCE_MS,
    );

    // Pressing Escape twice gives the keyboard back to the viewer page.
    await viewer.mouse.click(name.x, name.y);
    await viewer.keyboard.press('Escape');
    await viewer.keyboard.press('Escape');
    assert.equal(await viewer.evaluate(() => document.activeElement?.id), 'title');
    await viewer.keyboard.type('zzz');
    await pause(500);
    assert.equal(await value(), 'Hello 42 pasted!');

    await page.goto(site.url('/tall'));
    const middle = await onViewer(viewer, { x: 400, y: 300 });
    await viewer.mouse.move(middle.x, middle.y);
    await viewer.mouse.wheel({ deltaY: 400 });
    await waitFor(() => page.evaluate(() => window.scrollY > 0), PATIENCE_MS);

    assert.deepEqual(problems, []);
    await viewer.close();
  });

  test('the remote page takes the size of the window it is watched in and gets its own back', TEST, async () => {
    await page.goto(site.url('/form'));
    assert.deepEqual(await sizeOf(page), [800, 600, 1]);
    const { liveURL } = await extension(session, 'Tabdock.liveURL');
    const { page: viewer, problems } = await watch(liveURL);
    await live(viewer);

    /** Waits until the remote page is as large as the room for its picture, at this pixel ratio. */
    const fills = async (ratio: number): Promise<number[]> => {
      let last: number[] = [];
      try {
        await waitFor(async () => {
          last = [...(await room(viewer)), ratio];
          return (await sizeOf(page)).join() === last.join();
        }, PATIENCE_MS);
      } catch {
        assert.deepEqual(await sizeOf(page), last);
      }
      return last;
    };
    /**
     * Waits until the picture fills its room and was taken at the size the page has now. A frame
     * is one pixel for each pixel of the page's layout, whatever the pixel ratio.
     */
    const fresh = (width: number): Promise<unknown> =>
      viewer.waitForFunction(
        (expected) => {
          const canvas = document.getElementById('screen') as HTMLCanvasElement;
          const box = canvas.getBoundingClientRect();
          return Math.abs(box.width - expected) <= 1 && Math.abs(canvas.width - expected) <= 2;
        },
        WAIT,
        width,
      );

    const [wide = 0, , density = 0] = await fills(1);
    assert.equal(wide, 1000 - 2 * 16);
    assert.equal(density, 1);
    await fresh(wide);

    // What the person clicks is still what gets clicked.
    const agree = await drawnAt(viewer, page, '#agree');
    await viewer.mouse.click(agree.x, agree.y);
    await waitFor(() => page.$eval('#agree', (element) => (element as HTMLInputElement).checked), PATIENCE_MS);

    // The window becomes that of a phone held upright, with a dense screen.
    await viewer.setViewport({ width: 390, height: 640, deviceScaleFactor: 3 });
    const [narrow = 0] = await fills(3);
    assert.equal(narrow, 390 - 2 * 8);
    await fresh(narrow);
    const name = await drawnAt(viewer, page, '#name');
    await viewer.mouse.click(name.x, name.y);
    await viewer.keyboard.type('fits');
    await waitFor(
      async () => (await page.$eval('#name', (element) => (element as HTMLInputElement).value)) === 'fits',
      PATIENCE_MS,
    );

    // The person closes the window. The page is as its client left it.
    assert.deepEqual(problems, []);
    await viewer.close();
    await waitFor(async () => (await sizeOf(page)).join() === '800,600,1', PATIENCE_MS);
  });

  test('the page names what it shows and goes with the person into a sign-in window and back', TEST, async () => {
    await page.goto(site.url('/opener'));
    const { liveURL } = await extension(session, 'Tabdock.liveURL', { resizable: false });
    const { page: viewer, problems } = await watch(liveURL);
    await live(viewer);
    const titled = (title: string): Promise<unknown> =>
      viewer.waitForFunction(
        (expected) => document.getElementById('page-title')?.textContent === expected,
        WAIT,
        title,
      );

    await titled('Opener');
    assert.equal(await hidden(viewer, '#page'), false);
    assert.equal(await text(viewer, '#page-address'), `127.0.0.1:${site.port}/opener`);
    assert.equal(await hidden(viewer, '#page-moved'), true);
    await paints(viewer, OPENER);

    // The person presses the button and the page opens a window of its own.
    const open = await drawnAt(viewer, page, '#open');
    await viewer.mouse.click(open.x, open.y);
    const target = await driven.waitForTarget((candidate) => candidate.url().includes('/sign-in'), WAIT);
    const popup = await target.page();
    assert.ok(popup);
    await titled('Sign in');
    await paints(viewer, SIGN_IN);
    // The address is shown without what came after the question mark.
    assert.equal(await text(viewer, '#page-address'), `127.0.0.1:${site.port}/sign-in`);
    assert.equal(await text(viewer, '#page-moved'), 'Now showing');
    assert.equal(await hidden(viewer, '#page-moved'), false);
    assert.equal(await text(viewer, '#status-text'), 'Live');

    // What the person does next happens in that window.
    const approve = await drawnAt(viewer, popup, '#approve');
    await viewer.mouse.click(approve.x, approve.y);
    await waitFor(
      async () => (await popup.$eval('#out', (element) => element.textContent)) === 'approved',
      PATIENCE_MS,
    );
    assert.equal(await page.$eval('#pings', (element) => element.textContent), '0');

    // The window closes itself and the person is back where they started.
    const leave = await drawnAt(viewer, popup, '#leave');
    await viewer.mouse.click(leave.x, leave.y);
    await titled('Opener');
    await paints(viewer, OPENER);
    const ping = await drawnAt(viewer, page, '#ping');
    await viewer.mouse.click(ping.x, ping.y);
    await waitFor(async () => (await page.$eval('#pings', (element) => element.textContent)) === '1', PATIENCE_MS);

    assert.deepEqual(problems, []);
    await viewer.close();
  });

  test('a view-only link shows the page and passes nothing on', TEST, async () => {
    await page.goto(site.url('/form'));
    const { liveURL } = await extension(session, 'Tabdock.liveURL', { interactable: false, showTimer: false });
    const { page: viewer, problems } = await watch(liveURL);
    await live(viewer);
    assert.equal(await text(viewer, '#mode'), 'View only');
    assert.equal(await hidden(viewer, '#capture'), true);
    assert.equal(await hidden(viewer, '#hint'), true);
    assert.equal(await hidden(viewer, '#timer'), true);
    assert.equal(await hidden(viewer, '#done-button'), true);

    const agree = await onViewer(viewer, await centreOf(page, '#agree'));
    await viewer.mouse.click(agree.x, agree.y);
    await viewer.keyboard.type('nope');
    await viewer.touchscreen.tap(agree.x, agree.y);
    await pause(1500);
    assert.equal(await page.$eval('#agree', (element) => (element as HTMLInputElement).checked), false);
    assert.deepEqual(problems, []);
    await viewer.close();
  });

  test('instructions are shown as text, follow updates, and the viewer can report the outcome', TEST, async () => {
    await page.goto(site.url('/form'));
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const { liveURL, liveURLId, targetId } = await extension(session, 'Tabdock.liveURL', {
      instructions: {
        title: 'Sign in',
        summary: 'Use **your** account.\n\n- first\n- second <img src=x onerror=alert(1)>',
        format: 'markdown',
        steps: ['Open the menu', 'Enter the code'],
        currentStep: 1,
        layout: 'panel',
      },
      requesterName: 'Ada',
      doneLabel: 'All done',
    });
    const { page: viewer, problems } = await watch(liveURL);
    await live(viewer);
    await viewer.waitForSelector('#card:not([hidden])', WAIT);
    assert.equal(await text(viewer, '#card-title'), 'Sign in');
    assert.equal(await text(viewer, '#card-requester'), 'Requested by Ada');
    assert.equal(await text(viewer, '#card-summary strong'), 'your');
    assert.equal(await text(viewer, '#card-summary li:last-child'), 'second <img src=x onerror=alert(1)>');
    assert.equal(await viewer.$$eval('#card img, #card script', (elements) => elements.length), 0);
    assert.equal(await text(viewer, '#card-steps li[aria-current="step"]'), 'Enter the code');
    assert.equal(await text(viewer, '#done-button'), 'All done');
    assert.equal(await text(viewer, '#fail-button'), "I can't finish this");

    await extension(session, 'Tabdock.setLiveURLInstructions', { liveURLId, instructions: 'Now <b>wait</b>.' });
    await viewer.waitForFunction(() => document.getElementById('card-title')?.textContent === 'Instructions', WAIT);
    assert.equal(await text(viewer, '#card-summary'), 'Now <b>wait</b>.');
    assert.equal(await viewer.$$eval('#card b', (elements) => elements.length), 0);
    assert.equal(await hidden(viewer, '#card-steps'), true);
    assert.equal(await viewer.$eval('#card', (element) => element.getAttribute('data-layout')), 'modal');

    // The card can be put away and brought back with the keyboard.
    await viewer.focus('#card-close');
    await viewer.keyboard.press('Enter');
    assert.equal(await hidden(viewer, '#card'), true);
    assert.equal(await viewer.evaluate(() => document.activeElement?.id), 'card-button');
    await viewer.keyboard.press('Enter');
    assert.equal(await hidden(viewer, '#card'), false);
    await viewer.keyboard.press('Escape');
    assert.equal(await hidden(viewer, '#card'), true);

    // "I can't finish this" asks what went wrong and sends it along.
    await viewer.click('#fail-button');
    await viewer.waitForSelector('#fail-dialog[open]', WAIT);
    await viewer.select('#fail-category', 'pageBroken');
    await viewer.type('#fail-message', 'The button does nothing.');
    await viewer.click('#fail-send');
    await viewer.waitForSelector('#status[data-state="ended"]', WAIT);
    assert.match(await text(viewer, '#notice'), /feedback was sent/);
    assert.equal(await hidden(viewer, '#screen'), true);
    assert.equal(await hidden(viewer, '#fail-button'), true);
    // Earlier views of this page report their own endings on the same session.
    const outcome = await waitFor(() => completed.find((event) => event.liveURLId === liveURLId), PATIENCE_MS);
    assert.deepEqual(outcome, {
      liveURLId,
      reason: 'userFailed',
      targetId,
      feedback: { category: 'pageBroken', message: 'The button does nothing.' },
    });
    assert.deepEqual(problems, []);
    await viewer.close();
  });

  test('the page says why a view ended', TEST, async () => {
    await page.goto(site.url('/form'));
    const first = await extension(session, 'Tabdock.liveURL');
    const closed = await watch(first.liveURL);
    await live(closed.page);
    await extension(session, 'Tabdock.closeLiveURL', { liveURLId: first.liveURLId });
    await closed.page.waitForSelector('#status[data-state="ended"]', WAIT);
    assert.equal(await text(closed.page, '#status-text'), 'Ended');
    assert.match(await text(closed.page, '#notice'), /closed by the person who shared it/);
    assert.equal(await hidden(closed.page, '#mode'), true);
    assert.deepEqual(closed.problems, []);
    await closed.page.close();

    const second = await extension(session, 'Tabdock.liveURL', { timeout: 6000 });
    const expired = await watch(second.liveURL);
    await expired.page.waitForSelector('#status[data-state="ended"]', WAIT);
    assert.match(await text(expired.page, '#notice'), /has expired/);
    assert.deepEqual(expired.problems, []);

    // Opening the link again finds nothing: the answer is the server's plain 404, not the viewer.
    const again = await expired.page.goto(String(second.liveURL));
    assert.equal(again?.status(), 404);
    assert.equal(await expired.page.$('#screen'), null);
    await expired.page.close();
  });

  test('a stream that cannot be reached is retried, and the page shows it', TEST, async () => {
    await page.goto(site.url('/form'));
    const { liveURL, liveURLId } = await extension(session, 'Tabdock.liveURL', { interactable: false });
    // Five viewers fill the link, so the page's own connection is refused until one of them leaves.
    const others: Viewer[] = [];
    for (let count = 0; count < 5; count += 1) others.push(await Viewer.open(String(liveURL)));

    const { page: viewer } = await watch(liveURL);
    await viewer.waitForFunction(
      () => /^Reconnecting… \(attempt \d of 3\)$/.test(document.getElementById('status-text')?.textContent ?? ''),
      WAIT,
    );
    // After the automatic attempts the page stops and offers a button.
    await viewer.waitForSelector('#retry-button:not([hidden])', WAIT);
    assert.equal(await viewer.$eval('#status', (element) => element.getAttribute('data-state')), 'lost');
    assert.match(await text(viewer, '#notice'), /could not be reached/);

    await others.pop()?.close();
    await viewer.click('#retry-button');
    await live(viewer);
    assert.equal(await hidden(viewer, '#retry-button'), true);
    await viewer.close();

    // A view that ends while the page is trying to reach it is reported as ended, not retried for ever.
    // The place of the page that just closed is free once the server has seen its socket close.
    others.push((await waitFor(() => Viewer.open(String(liveURL)).catch(() => null), PATIENCE_MS)) as Viewer);
    const late = await watch(liveURL);
    await late.page.waitForFunction(
      () => (document.getElementById('status-text')?.textContent ?? '').startsWith('Reconnecting'),
      WAIT,
    );
    await extension(session, 'Tabdock.closeLiveURL', { liveURLId });
    await late.page.waitForSelector('#status[data-state="ended"]', WAIT);
    assert.match(await text(late.page, '#notice'), /has ended, or its link has expired/);
    await late.page.close();
    for (const other of others) await other.closed();
  });
});
