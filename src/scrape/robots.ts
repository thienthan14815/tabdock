import { isAbortError } from '../errors.ts';
import { guardedFetch, type GuardedFetchOptions } from '../net/guarded-fetch.ts';
import type { UrlGuard } from '../net/url-guard.ts';
import { LIMITS } from './limits.ts';

/** The name this crawler answers to in robots.txt. */
export const ROBOTS_AGENT = 'tabdock';

const MAX_RULES = 5000;

interface Rule {
  allow: boolean;
  pattern: string;
}

export interface RobotsRules {
  /** Sitemap URLs the file advertises, whatever group they appear in. */
  readonly sitemaps: readonly string[];
  /** `target` is the path with its query string. */
  isAllowed(target: string): boolean;
}

export const ALLOW_ALL: RobotsRules = { sitemaps: [], isAllowed: () => true };

/**
 * Matches a robots.txt path pattern: a prefix match where `*` stands for any run of characters
 * and a final `$` pins the end. Done by scanning, not with a regular expression, because the
 * pattern comes from the site being crawled.
 */
function matches(pattern: string, target: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts[0] ?? '';
  if (!target.startsWith(first)) return false;
  let position = first.length;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index] ?? '';
    const isLast = index === parts.length - 1;
    if (isLast && anchored) {
      return target.length - part.length >= position && target.endsWith(part);
    }
    const found = target.indexOf(part, position);
    if (found === -1) return false;
    position = found + part.length;
  }
  return !anchored || position === target.length;
}

/** Reads the rules that apply to `agent`, falling back to the `*` group. */
export function parseRobots(text: string, agent: string = ROBOTS_AGENT): RobotsRules {
  const sitemaps: string[] = [];
  const groups = new Map<string, Rule[]>();
  let currentAgents: string[] = [];
  let lastWasAgent = false;
  let ruleCount = 0;

  for (const rawLine of text.split(/\r?\n|\r/)) {
    const hash = rawLine.indexOf('#');
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'sitemap') {
      if (value !== '' && sitemaps.length < LIMITS.sitemapMaxFiles) sitemaps.push(value);
      continue;
    }
    if (field === 'user-agent') {
      if (!lastWasAgent) currentAgents = [];
      currentAgents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    if (field !== 'allow' && field !== 'disallow') continue;
    lastWasAgent = false;
    // An empty Disallow means "nothing is disallowed" and adds no rule.
    if (value === '' || ruleCount >= MAX_RULES) continue;
    ruleCount += 1;
    for (const name of currentAgents) {
      const rules = groups.get(name) ?? [];
      rules.push({ allow: field === 'allow', pattern: value });
      groups.set(name, rules);
    }
  }

  const own = [...groups.entries()].filter(
    ([name]) => name !== '*' && name !== '' && agent.toLowerCase().includes(name),
  );
  const rules = own.length > 0 ? own.flatMap(([, list]) => list) : (groups.get('*') ?? []);

  return {
    sitemaps,
    isAllowed: (target) => {
      // The longest matching pattern decides; on a tie, permission wins.
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!matches(rule.pattern, target)) continue;
        if (!best || rule.pattern.length > best.pattern.length) best = rule;
        else if (rule.pattern.length === best.pattern.length && rule.allow) best = rule;
      }
      return best === null || best.allow;
    },
  };
}

/**
 * Downloads and parses a site's robots.txt. Only a successful answer restricts anything: a missing
 * or unreadable file leaves the site open, and a blocked or failed request is not an error here.
 */
export async function fetchRobots(
  guard: UrlGuard,
  origin: string,
  options: Pick<GuardedFetchOptions, 'signal' | 'headers'>,
): Promise<RobotsRules> {
  try {
    const response = await guardedFetch(guard, `${origin}/robots.txt`, {
      ...options,
      timeoutMs: LIMITS.robotsTimeoutMs,
      maxBytes: LIMITS.robotsMaxBytes,
    });
    if (response.status < 200 || response.status > 299) return ALLOW_ALL;
    return parseRobots(response.body.toString('utf8'));
  } catch (error) {
    if (options.signal?.aborted || isAbortError(error)) throw error;
    return ALLOW_ALL;
  }
}
