import type { ErrorCode, HTTPRequest, Page, ResponseForRequest } from 'puppeteer-core';
import type { UrlGuard } from './url-guard.ts';

export type RuleDecision =
  | { action: 'abort'; reason?: ErrorCode }
  | { action: 'respond'; response: Partial<ResponseForRequest> }
  | { action: 'continue' };

/** Returns a decision to settle the request, or `null` to let later rules look at it. */
export type RequestRule = (request: HTTPRequest) => RuleDecision | null | Promise<RuleDecision | null>;

const NETWORK_SCHEME = /^(?:https?|wss?|file):/i;

/**
 * The single owner of request interception on a page the server drives. The URL guard runs first,
 * then rules in the order they were added. Nothing else may call `setRequestInterception` on the page.
 */
export class RequestPolicy {
  readonly #guard: UrlGuard;
  readonly #rules: RequestRule[] = [];
  readonly #blocked: string[] = [];
  readonly #pages = new WeakSet<Page>();

  constructor(guard: UrlGuard) {
    this.#guard = guard;
  }

  /** URLs refused by the guard, for diagnostics. */
  get blockedUrls(): readonly string[] {
    return this.#blocked;
  }

  /** Adds a rule and returns a function that removes it. */
  add(rule: RequestRule): () => void {
    this.#rules.push(rule);
    return () => {
      const index = this.#rules.indexOf(rule);
      if (index !== -1) this.#rules.splice(index, 1);
    };
  }

  /** Starts intercepting on the page. Interception is skipped until it is needed. */
  async attach(page: Page): Promise<void> {
    if (this.#pages.has(page)) return;
    if (!this.#guard.inspectsRequests && this.#rules.length === 0) return;
    this.#pages.add(page);
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      void this.#handle(request);
    });
  }

  async #handle(request: HTTPRequest): Promise<void> {
    if (request.isInterceptResolutionHandled()) return;
    try {
      const url = request.url();
      if (this.#guard.inspectsRequests && NETWORK_SCHEME.test(url)) {
        const verdict = await this.#guard.check(url);
        if (!verdict.allowed) {
          if (this.#blocked.length < 100) this.#blocked.push(url);
          await request.abort('blockedbyclient');
          return;
        }
      }
      for (const rule of [...this.#rules]) {
        const decision = await rule(request);
        if (!decision) continue;
        if (decision.action === 'abort') await request.abort(decision.reason ?? 'blockedbyclient');
        else if (decision.action === 'respond') await request.respond(decision.response);
        else await request.continue();
        return;
      }
      await request.continue();
    } catch {
      // The request or its page is gone, or a rule threw. Never leave a live request paused.
      if (!request.isInterceptResolutionHandled()) await request.continue().catch(() => undefined);
    }
  }
}
