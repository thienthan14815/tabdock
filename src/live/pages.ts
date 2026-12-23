import type { BrowserManager, ManagedBrowser } from '../browsers/manager.ts';
import { CdpClient } from '../cdp/client.ts';
import { NotFound } from '../errors.ts';

export interface PageInfo {
  targetId: string;
  url: string;
  title: string;
  /** True for the page its window is showing; background tabs are not painted. */
  active: boolean;
  browserContextId: string;
}

interface TargetInfo {
  targetId?: unknown;
  type?: unknown;
  url?: unknown;
  title?: unknown;
  browserContextId?: unknown;
}

/** What a viewer is told about the page it is looking at. */
export interface PageLabel {
  title: string;
  /** Host and path. The query and fragment are left out: they can carry secrets the page does not show. */
  address: string;
}

const MAX_LABEL_LENGTH = 120;

function addressOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  }
  return parsed.protocol === 'about:' ? `about:${parsed.pathname}` : parsed.protocol;
}

export function describePage(title: string, url: string): PageLabel {
  const tidy = (text: string): string =>
    text
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .trim()
      .slice(0, MAX_LABEL_LENGTH);
  return { title: tidy(title), address: tidy(addressOf(url)) };
}

export const CONNECT_TIMEOUT_MS = 5000;
const COMMAND_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 3000;

/** Loopback DevTools endpoint of one page. For the server's own sessions only. */
export function pageEndpoint(browser: ManagedBrowser, targetId: string): string {
  return `ws://127.0.0.1:${browser.port}/devtools/page/${encodeURIComponent(targetId)}`;
}

export function assertDevToolsBrowser(browser: ManagedBrowser): void {
  if (browser.isClosed) throw new NotFound('That browser is no longer running.');
  if (browser.protocol !== 'cdp') throw new NotFound('That browser does not speak the DevTools protocol.');
}

/** Opens a session of the server's own on a page, or answers 404 when the page is gone. */
export async function connectToPage(browser: ManagedBrowser, targetId: string): Promise<CdpClient> {
  try {
    return await CdpClient.connect(pageEndpoint(browser, targetId), CONNECT_TIMEOUT_MS);
  } catch {
    throw new NotFound(`No open page of this browser has the id "${targetId}".`);
  }
}

async function isVisible(client: CdpClient, targetId: string): Promise<boolean> {
  try {
    const { sessionId } = await client.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
      null,
      PROBE_TIMEOUT_MS,
    );
    const reply = await client.send<{ result?: { value?: unknown } }>(
      'Runtime.evaluate',
      { expression: 'document.visibilityState', returnByValue: true },
      sessionId,
      PROBE_TIMEOUT_MS,
    );
    return reply.result?.value === 'visible';
  } catch {
    // A page that cannot answer (crashed, paused) is reported as not active rather than failing the listing.
    return false;
  }
}

/**
 * Lists the pages of a browser, the most recently shown first, with the details the DevTools HTTP
 * listing leaves out. A browser can show more than one page at a time, one per window.
 */
export async function listPages(browsers: BrowserManager, browser: ManagedBrowser): Promise<PageInfo[]> {
  assertDevToolsBrowser(browser);
  let client: CdpClient;
  try {
    client = await CdpClient.connect(browser.wsEndpoint, CONNECT_TIMEOUT_MS);
  } catch {
    throw new NotFound('That browser is no longer running.');
  }
  try {
    const [{ targetInfos }, recent] = await Promise.all([
      client.send<{ targetInfos?: TargetInfo[] }>('Target.getTargets', {}, null, COMMAND_TIMEOUT_MS),
      // The HTTP listing is the one place that knows which page was shown last.
      browsers.pages(browser).catch(() => []),
    ]);
    const rank = new Map(recent.map((page, index) => [page.id, index]));
    const rankOf = (page: PageInfo): number => rank.get(page.targetId) ?? recent.length;
    const targets = (targetInfos ?? []).filter((info) => info.type === 'page' && typeof info.targetId === 'string');
    const pages = await Promise.all(
      targets.map(async (info) => ({
        targetId: info.targetId as string,
        url: typeof info.url === 'string' ? info.url : '',
        title: typeof info.title === 'string' ? info.title : '',
        active: await isVisible(client, info.targetId as string),
        browserContextId: typeof info.browserContextId === 'string' ? info.browserContextId : '',
      })),
    );
    return pages.sort((a, b) => rankOf(a) - rankOf(b));
  } finally {
    client.close();
  }
}
