import type { ManagedBrowser } from '../browsers/manager.ts';
import type { CdpClient } from '../cdp/client.ts';
import type { Logger } from '../logger.ts';
import { connectToPage } from './pages.ts';
import type { ViewportSize } from './viewer-input.ts';

const COMMAND_TIMEOUT_MS = 3000;
/**
 * A client gives a page it has just opened a size of its own, at about the moment a view arrives
 * there. The size is looked at again after this long, in case the client was the later of the two.
 */
const RECHECK_MS = 400;
const SETTLE_CHECKS = 5;
const SETTLE_CHECK_MS = 100;

interface SizedPage {
  targetId: string;
  /** Who wants the page at which size. Whoever asked first decides. */
  requests: Map<object, ViewportSize>;
  /** Our session on the page for its size, once one was needed. */
  client: CdpClient | null;
  /** Size the page had before the override now in force. */
  original: ViewportSize | null;
  /** Size in force on behalf of a request. */
  applied: ViewportSize | null;
  /** The numbers our session gave the browser last, whoever they were for. */
  sent: ViewportSize | null;
  recheck: NodeJS.Timeout | null;
  work: Promise<void>;
}

function sameSize(a: ViewportSize | null, b: ViewportSize | null): boolean {
  if (!a || !b) return a === b;
  return a.width === b.width && a.height === b.height && Math.abs(a.scale - b.scale) < 0.01;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

async function measure(client: CdpClient): Promise<ViewportSize> {
  const reply = await client.send<{ result?: { value?: unknown } }>(
    'Runtime.evaluate',
    { expression: '[innerWidth, innerHeight, devicePixelRatio]', returnByValue: true },
    null,
    COMMAND_TIMEOUT_MS,
  );
  const values = Array.isArray(reply.result?.value) ? (reply.result.value as unknown[]) : [];
  const [width, height, scale] = values.map((value) => (typeof value === 'number' && value > 0 ? value : null));
  if (!width || !height || !scale) throw new Error('The page did not report its size.');
  return { width: Math.round(width), height: Math.round(height), scale };
}

/**
 * Gives pages of one browser the size their viewers ask for, and their own size back afterwards.
 *
 * A browser keeps a size override per protocol session and applies whichever was set last. It
 * also drops the override of a session that closes, even when another session has set a newer
 * one. So every override of a page goes through a single session here, and that session is only
 * closed when nothing of it is in force. Where a page had been given a size by the controlling
 * client, that size is put back through our session, which then stays for as long as the page does.
 *
 * An override has two halves, the size of the surface the page is painted on and the size the
 * page is told it has, and a session that repeats its own numbers only sets the first. Two
 * sessions can so leave a page with halves that disagree, which shows in its picture and not in
 * what the page reports; `reassert` is for whoever sees that.
 */
export class PageSizes {
  readonly #browser: ManagedBrowser;
  readonly #logger: Logger;
  readonly #pages = new Map<string, SizedPage>();
  #closed = false;

  constructor(browser: ManagedBrowser, logger: Logger) {
    this.#browser = browser;
    this.#logger = logger;
  }

  /** Asks for a page to have `size`. Resolves once the page has it, or once it is known that it cannot. */
  request(targetId: string, owner: object, size: ViewportSize): Promise<void> {
    if (this.#closed) return Promise.resolve();
    let page = this.#pages.get(targetId);
    if (!page) {
      page = {
        targetId,
        requests: new Map(),
        client: null,
        original: null,
        applied: null,
        sent: null,
        recheck: null,
        work: Promise.resolve(),
      };
      this.#pages.set(targetId, page);
    }
    page.requests.set(owner, size);
    return this.#run(page, () => this.#settle(page));
  }

  /** Withdraws a request. With none left, the page gets back the size it had. */
  release(targetId: string, owner: object): Promise<void> {
    const page = this.#pages.get(targetId);
    if (!page?.requests.delete(owner)) return Promise.resolve();
    return this.#run(page, () => this.#settle(page));
  }

  /** Applies the size in force once more, both halves of it. Does nothing unless `owner` is who decides. */
  reassert(targetId: string, owner: object): Promise<void> {
    const page = this.#pages.get(targetId);
    const [decider] = page?.requests.keys() ?? [];
    if (!page || decider !== owner) return Promise.resolve();
    return this.#run(page, async () => {
      const { applied, client } = page;
      if (this.#closed || !applied || !client || client.closed) return;
      await this.#send(page, client, applied);
    });
  }

  /** Lets go of every page. For a browser that has closed or is about to be. */
  close(): void {
    this.#closed = true;
    for (const page of [...this.#pages.values()]) this.#forget(page)?.close();
  }

  #run(page: SizedPage, step: () => Promise<void>): Promise<void> {
    page.work = page.work.then(step).catch((error: unknown) => {
      if (!this.#closed)
        this.#logger.debug('The size of a page could not be changed', { targetId: page.targetId, error });
    });
    return page.work;
  }

  #forget(page: SizedPage): CdpClient | null {
    const client = page.client;
    if (page.recheck) clearTimeout(page.recheck);
    page.recheck = null;
    page.client = null;
    page.applied = null;
    page.original = null;
    page.sent = null;
    if (this.#pages.get(page.targetId) === page) this.#pages.delete(page.targetId);
    return client;
  }

  async #session(page: SizedPage): Promise<CdpClient> {
    if (page.client && !page.client.closed) return page.client;
    const client = await connectToPage(this.#browser, page.targetId);
    // Only a page this object still knows about may have a session, or nobody would close it.
    if (this.#closed || this.#pages.get(page.targetId) !== page) {
      client.close();
      throw new Error('The page or its browser has closed.');
    }
    page.client = client;
    page.applied = null;
    page.original = null;
    page.sent = null;
    client.onClose(() => {
      if (page.client === client) this.#forget(page);
    });
    return client;
  }

  async #settle(page: SizedPage): Promise<void> {
    if (this.#closed) return;
    const [wanted] = page.requests.values();
    if (wanted) await this.#apply(page, wanted);
    else await this.#giveBack(page);
  }

  async #apply(page: SizedPage, wanted: ViewportSize): Promise<void> {
    if (sameSize(page.applied, wanted)) return;
    const client = await this.#session(page);
    if (!page.applied) page.original = await measure(client);
    await this.#send(page, client, wanted);
    page.applied = wanted;

    if (page.recheck) clearTimeout(page.recheck);
    page.recheck = setTimeout(() => {
      page.recheck = null;
      void this.#run(page, () => this.#confirm(page));
    }, RECHECK_MS);
    page.recheck.unref();
  }

  /**
   * Applies the size once more if the page lost it to the controlling client. What the client
   * asked for is then the size to give back. Done once per change, so a client that keeps
   * insisting is not fought over the page.
   */
  async #confirm(page: SizedPage): Promise<void> {
    const { applied, client } = page;
    if (this.#closed || !applied || !client || client.closed) return;
    const actual = await measure(client);
    if (sameSize(actual, applied)) return;
    page.original = actual;
    await this.#send(page, client, applied);
  }

  async #giveBack(page: SizedPage): Promise<void> {
    const { applied, original, client } = page;
    if (page.recheck) clearTimeout(page.recheck);
    page.recheck = null;
    if (!applied || !client || client.closed) {
      // Nothing was changed on behalf of a request. A session that holds a size for the client stays.
      if (!page.sent) this.#forget(page)?.close();
      return;
    }
    page.applied = null;
    page.original = null;
    await client.send('Emulation.clearDeviceMetricsOverride', {}, null, COMMAND_TIMEOUT_MS);
    page.sent = null;

    // Without an override a page has the size of its window, a moment after the command returns.
    let current = await measure(client);
    for (
      let check = 0;
      check < SETTLE_CHECKS && sameSize(current, applied) && !sameSize(current, original);
      check += 1
    ) {
      await sleep(SETTLE_CHECK_MS);
      current = await measure(client);
    }
    if (!original || sameSize(current, original)) {
      // Nothing of ours is in force any more, so closing the session changes nothing.
      this.#forget(page)?.close();
      return;
    }
    // The page had a size from the controlling client, which our override displaced.
    await this.#send(page, client, original);
  }

  async #send(page: SizedPage, client: CdpClient, size: ViewportSize): Promise<void> {
    // The browser takes the numbers a session sent last for a repetition and applies half of them,
    // even when another session has changed the page since. Dropping the override first makes them count.
    if (sameSize(page.sent, size)) {
      await client.send('Emulation.clearDeviceMetricsOverride', {}, null, COMMAND_TIMEOUT_MS);
    }
    page.sent = null;
    await client.send(
      'Emulation.setDeviceMetricsOverride',
      { width: size.width, height: size.height, deviceScaleFactor: size.scale, mobile: false },
      null,
      COMMAND_TIMEOUT_MS,
    );
    page.sent = size;
  }
}
