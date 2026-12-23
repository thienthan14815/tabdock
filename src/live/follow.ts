import type { ManagedBrowser } from '../browsers/manager.ts';
import { CdpClient } from '../cdp/client.ts';
import { NotFound } from '../errors.ts';
import { CONNECT_TIMEOUT_MS } from './pages.ts';

const COMMAND_TIMEOUT_MS = 5000;

interface TargetInfo {
  targetId?: unknown;
  type?: unknown;
  browserContextId?: unknown;
}

/**
 * Knows which pages of one browser context are open and says when another one opens. A view in
 * follow mode uses it to move to pop-ups and new tabs, and to find its way back when they close.
 *
 * Only the context of the page the view started on is watched: contexts keep sessions apart, and a
 * link shared for one of them must not start showing the pages of another.
 */
export class PageWatch {
  readonly #client: CdpClient;
  /** Open pages of the watched context, in the order they were reported. */
  readonly #pages = new Set<string>();
  #contextId: string | null = null;
  #listener: ((targetId: string) => void) | null = null;

  private constructor(client: CdpClient) {
    this.#client = client;
  }

  /** Starts watching the browser context that the page `homeTargetId` belongs to. */
  static async open(browser: ManagedBrowser, homeTargetId: string): Promise<PageWatch> {
    let client: CdpClient;
    try {
      client = await CdpClient.connect(browser.wsEndpoint, CONNECT_TIMEOUT_MS);
    } catch {
      throw new NotFound('That browser is no longer running.');
    }
    const watch = new PageWatch(client);
    try {
      await watch.#start(homeTargetId);
    } catch (error) {
      client.close();
      throw error;
    }
    return watch;
  }

  get closed(): boolean {
    return this.#client.closed;
  }

  /** Calls `listener` for every page that opens in the watched context from now on. */
  onOpened(listener: (targetId: string) => void): void {
    this.#listener = listener;
  }

  isOpen(targetId: string): boolean {
    return this.#pages.has(targetId);
  }

  /** The open pages, the one that opened last first. */
  newestFirst(): string[] {
    return [...this.#pages].reverse();
  }

  close(): void {
    this.#listener = null;
    this.#client.close();
  }

  async #start(homeTargetId: string): Promise<void> {
    // The browser reports every page that is already open before it answers the command below, so
    // what arrives until then is the starting state and what arrives afterwards is new.
    const existing = new Map<string, string>();
    this.#client.on('Target.targetCreated', (params) => {
      const info = (params.targetInfo ?? {}) as TargetInfo;
      if (info.type !== 'page' || typeof info.targetId !== 'string') return;
      const contextId = typeof info.browserContextId === 'string' ? info.browserContextId : '';
      if (this.#contextId === null) {
        existing.set(info.targetId, contextId);
        return;
      }
      if (contextId !== this.#contextId || this.#pages.has(info.targetId)) return;
      this.#pages.add(info.targetId);
      this.#listener?.(info.targetId);
    });
    this.#client.on('Target.targetDestroyed', (params) => {
      if (typeof params.targetId !== 'string') return;
      existing.delete(params.targetId);
      this.#pages.delete(params.targetId);
    });
    await this.#client.send('Target.setDiscoverTargets', { discover: true }, null, COMMAND_TIMEOUT_MS);

    const contextId = existing.get(homeTargetId);
    if (contextId === undefined) throw new NotFound(`No open page of this browser has the id "${homeTargetId}".`);
    for (const [targetId, context] of existing) {
      if (context === contextId) this.#pages.add(targetId);
    }
    this.#contextId = contextId;
  }
}
