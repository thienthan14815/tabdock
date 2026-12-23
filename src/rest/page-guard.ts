import type { Browser } from 'puppeteer-core';
import { RequestPolicy } from '../net/request-policy.ts';
import type { UrlGuard } from '../net/url-guard.ts';

/**
 * A request policy for a browser in which something other than this server opens pages: the
 * caller's code, or an auditing tool. Pages the server opens itself are attached by the caller of
 * this function; pages that appear later are attached as soon as the browser announces them.
 *
 * That second part is best effort. A new page can start loading before the policy reaches it, and
 * code with protocol access can open pages the policy never sees. Deployments that must keep such
 * code away from private networks have to isolate the server at the network level.
 */
export function guardBrowser(browser: Browser, guard: UrlGuard): RequestPolicy {
  const policy = new RequestPolicy(guard);
  // With nothing to enforce, attaching is a no-op and tracking every new target would be wasted work.
  if (!guard.inspectsRequests) return policy;

  browser.on('targetcreated', (target) => {
    if (target.type() !== 'page') return;
    target
      .page()
      .then((page) => (page ? policy.attach(page) : undefined))
      .catch(() => undefined);
  });
  return policy;
}
