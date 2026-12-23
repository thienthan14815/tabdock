import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import puppeteer, { type Browser, type CDPSession, type Page } from 'puppeteer-core';
import { startFixtureSite, type FixtureSite } from '../helpers/fixture-site.ts';
import { startTestServer, waitFor, type TestServer } from '../helpers/server.ts';
import { OPENER, routePages, SECOND, SIGN_IN, type Colour } from './pages.ts';
import {
  centreOf,
  collectEvents,
  cornerColour,
  extension,
  pause,
  PATIENCE_MS,
  Viewer,
  type Result,
} from './helpers.ts';

const TOKEN = 'follow-token';
const TEST = { timeout: 180_000 };

describe('live view across pages', () => {
  let server: TestServer;
  let site: FixtureSite;

  before(async () => {
    site = await startFixtureSite();
    routePages(site);
    server = await startTestServer({ TOKEN, TIMEOUT: '600000' });
  });

  after(async () => {
    await server.close();
    await site.close();
  });

  const connect = (): Promise<Browser> =>
    puppeteer.connect({ browserWSEndpoint: `${server.ws}/chromium?token=${TOKEN}` });

  const idOf = async (page: Page): Promise<string> =>
    String((await extension(await page.createCDPSession(), 'Tabdock.pageId')).pageId);

  const drive = async (): Promise<{ browser: Browser; page: Page; session: CDPSession; targetId: string }> => {
    const browser = await connect();
    const page = await browser.newPage();
    await page.goto(site.url('/opener'));
    const session = await page.createCDPSession();
    return { browser, page, session, targetId: await idOf(page) };
  };

  const finish = async (browser: Browser): Promise<void> => {
    await browser.close();
    await waitFor(() => server.services.browsers.list().length === 0, PATIENCE_MS);
  };

  const api = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${server.http}${path}${path.includes('?') ? '&' : '?'}token=${TOKEN}`, init);

  /** The page that a script or a link opened at `path`, once the client knows about it. */
  const opened = async (browser: Browser, path: string): Promise<Page> => {
    const target = await browser.waitForTarget((candidate) => candidate.url().includes(path), { timeout: PATIENCE_MS });
    const page = await target.page();
    assert.ok(page);
    return page;
  };

  const textOf = (page: Page, selector: string): Promise<string | null> =>
    page.$eval(selector, (element) => element.textContent);

  const near = (actual: Colour, expected: Colour): boolean =>
    actual.every((channel, index) => Math.abs(channel - (expected[index] ?? 0)) <= 12);

  /** Waits until the stream both names the page with this title and sends its picture. */
  const shows = (viewer: Viewer, title: string, colour: Colour): Promise<unknown> =>
    waitFor(() => {
      const frame = viewer.frames[viewer.frames.length - 1];
      return viewer.shownPage()?.title === title && frame !== undefined && near(cornerColour(frame), colour);
    }, PATIENCE_MS);

  test('a view made without naming a page goes to a pop-up and returns when it closes', TEST, async () => {
    const { browser, page, session, targetId } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const link = await extension(session, 'Tabdock.liveURL', { type: 'png' });
    assert.equal(link.error, null);
    assert.equal(link.targetId, targetId);

    const viewer = await Viewer.open(String(link.liveURL));
    await shows(viewer, 'Opener', OPENER);
    assert.equal(viewer.shownPage()?.address, `127.0.0.1:${site.port}/opener`);
    assert.equal(viewer.moves(), 0);

    // The person presses a button and the page opens a window of its own, as sign-in pages do.
    viewer.click(await centreOf(page, '#open'));
    const popup = await opened(browser, '/sign-in');
    await shows(viewer, 'Sign in', SIGN_IN);
    assert.equal(viewer.moves(), 1);
    // The address is shown without its query and fragment.
    assert.equal(viewer.shownPage()?.address, `127.0.0.1:${site.port}/sign-in`);
    assert.ok(!JSON.stringify(viewer.messages).includes('secret-in-'));

    // What the person does next happens in that window. The button of the page behind it, which
    // is in the same place, is not pressed.
    viewer.click(await centreOf(popup, '#approve'));
    await waitFor(async () => (await textOf(popup, '#out')) === 'approved', PATIENCE_MS);
    assert.equal(await textOf(page, '#pings'), '0');

    // The window closes itself and the view is back on the page it came from.
    viewer.click(await centreOf(popup, '#leave'));
    await shows(viewer, 'Opener', OPENER);
    assert.equal(viewer.moves(), 2);
    viewer.click(await centreOf(page, '#ping'));
    await waitFor(async () => (await textOf(page, '#pings')) === '1', PATIENCE_MS);

    // A link that opens a new tab, and a tab made by the controlling client, are followed the same way.
    viewer.click(await centreOf(page, '#tab'));
    const linked = await opened(browser, '/sign-in?via=link');
    await shows(viewer, 'Sign in', SIGN_IN);
    await linked.close();
    await shows(viewer, 'Opener', OPENER);

    const made = await browser.newPage();
    await made.goto(site.url('/second'));
    await shows(viewer, 'Second', SECOND);
    assert.equal(viewer.moves(), 5);
    await made.close();
    await shows(viewer, 'Opener', OPENER);

    // None of this ended the view or disturbed its viewer, and the client was not told that it did.
    assert.equal(viewer.closeCode, null);
    assert.equal(completed.length, 0);
    await extension(session, 'Tabdock.closeLiveURL', { liveURLId: link.liveURLId });
    await waitFor(() => completed.length === 1, PATIENCE_MS);
    assert.deepEqual(completed[0], { liveURLId: link.liveURLId, reason: 'closed', targetId });
    await finish(browser);
  });

  test(
    'a viewer who arrives later sees the page that opened last; the view ends with the last page',
    TEST,
    async () => {
      const browser = await connect();
      // A session that belongs to no page, so it still hears events after every page has closed.
      const control = await browser.target().createCDPSession();
      const completed = collectEvents(control, 'Tabdock.liveComplete');
      const page = await browser.newPage();
      await page.goto(site.url('/opener'));
      const targetId = await idOf(page);

      // Naming a page makes a view stay on it, unless following is asked for.
      const link = await extension(control, 'Tabdock.liveURL', { targetId, mode: 'follow', type: 'png' });
      assert.equal(link.targetId, targetId);

      // Nobody is watching while a second page opens.
      const second = await browser.newPage();
      await second.goto(site.url('/second'));
      const secondId = await idOf(second);
      await pause(1000);
      const viewer = await Viewer.open(String(link.liveURL));
      await shows(viewer, 'Second', SECOND);

      await second.close();
      await shows(viewer, 'Opener', OPENER);
      assert.equal(completed.filter((event) => event.reason !== 'viewerDisconnected').length, 0);

      // The page the view was made for closes. Another page is still open, so the view goes there.
      const rest = (await browser.pages()).filter((open) => open !== page);
      assert.equal(rest.length, 1, 'the browser started with one empty tab');
      const lastId = await idOf(rest[0] as Page);
      assert.notEqual(lastId, secondId);
      await page.close();
      await waitFor(() => viewer.shownPage()?.address === 'about:blank', PATIENCE_MS);
      assert.equal(viewer.closeCode, null);
      assert.equal(completed.length, 0);

      // With no page left there is nothing to show.
      await rest[0]?.close();
      assert.deepEqual(await viewer.message('end'), { type: 'end', reason: 'target_destroyed' });
      await waitFor(() => completed.length === 1, PATIENCE_MS);
      // The event names the page that was on show when the view ended.
      assert.deepEqual(completed[0], { liveURLId: link.liveURLId, reason: 'closed', targetId: lastId });
      const managed = server.services.browsers.list()[0];
      if (managed) {
        const status = (await (await api(`/browser/${managed.id}/live/${String(link.liveURLId)}`)).json()) as Result;
        assert.equal(status.status, 'closed');
        assert.equal(status.reason, 'target_destroyed');
      }
      await finish(browser);
    },
  );

  test('a view of a named page stays on that page', TEST, async () => {
    const { browser, page, session, targetId } = await drive();
    const completed = collectEvents(session, 'Tabdock.liveComplete');
    const link = await extension(session, 'Tabdock.liveURL', { targetId, type: 'png' });
    const viewer = await Viewer.open(String(link.liveURL));
    await shows(viewer, 'Opener', OPENER);

    viewer.click(await centreOf(page, '#open'));
    const popup = await opened(browser, '/sign-in');
    await waitFor(async () => (await textOf(popup, '#out')) === 'pending', PATIENCE_MS);
    await pause(1500);
    assert.equal(viewer.moves(), 0);
    assert.equal(viewer.shownPage()?.title, 'Opener');

    // The picture and the input stay with the page the link was made for.
    viewer.click(await centreOf(popup, '#approve'));
    await waitFor(async () => (await textOf(page, '#pings')) === '1', PATIENCE_MS);
    assert.equal(await textOf(popup, '#out'), 'pending');
    const frame = viewer.frames[viewer.frames.length - 1];
    assert.ok(frame && near(cornerColour(frame), OPENER));

    await popup.close();
    await pause(500);
    assert.equal(viewer.closeCode, null);
    assert.equal(completed.length, 0);

    // The same without naming the page, by asking for it.
    const asked = await extension(session, 'Tabdock.liveURL', { mode: 'tab', type: 'png' });
    const other = await Viewer.open(String(asked.liveURL));
    await shows(other, 'Opener', OPENER);
    const made = await browser.newPage();
    await made.goto(site.url('/second'));
    await pause(1500);
    assert.equal(other.moves(), 0);
    assert.equal(other.shownPage()?.title, 'Opener');
    await other.close();
    await finish(browser);
  });

  test('over HTTP a link follows unless it names a page, and never into another browser context', TEST, async () => {
    const { browser, targetId } = await drive();
    const managed = server.services.browsers.list()[0];
    assert.ok(managed);
    const create = async (body: Result): Promise<Result> => {
      const response = await api(`/browser/${managed.id}/live`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as Result;
    };

    const named = await create({ targetId, type: 'png' });
    const staying = await Viewer.open(String(named.liveURL));
    await shows(staying, 'Opener', OPENER);

    // The visible page is the one a link without a page starts on.
    const made = await browser.newPage();
    await made.goto(site.url('/second'));
    const madeId = await idOf(made);
    const followed = await create({ type: 'png' });
    assert.equal(followed.targetId, madeId);
    const following = await Viewer.open(String(followed.liveURL));
    assert.equal((await following.message('hello')).interactable, false);
    await shows(following, 'Second', SECOND);

    const next = await browser.newPage();
    await next.goto(site.url('/sign-in'));
    await shows(following, 'Sign in', SIGN_IN);
    assert.equal(following.moves(), 1);
    assert.equal(staying.moves(), 0);
    assert.equal(staying.shownPage()?.title, 'Opener');

    // A page of a separate context is somebody else's session.
    const apart = await browser.createBrowserContext();
    const hidden = await apart.newPage();
    await hidden.goto(site.url('/opener'));
    await pause(1500);
    assert.equal(following.moves(), 1);
    assert.equal(following.shownPage()?.title, 'Sign in');
    await apart.close();

    // The response and the status keep naming the page the link was made for.
    await next.close();
    await shows(following, 'Second', SECOND);
    const status = (await (await api(`/browser/${managed.id}/live/${String(followed.liveURLId)}`)).json()) as Result;
    assert.equal(status.status, 'open');
    assert.equal(status.viewerCount, 1);
    await following.close();
    await staying.close();
    await finish(browser);
  });
});
