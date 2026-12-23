import { readFileSync } from 'node:fs';
import type { Logger } from '../logger.ts';

/**
 * A small starter list of advertising and tracking domains, compiled for this project. Each entry
 * also covers its subdomains. Operators can extend it with AD_HOSTS_FILE.
 */
const STARTER_DOMAINS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'google-analytics.com',
  'googletagmanager.com',
  'googletagservices.com',
  'adservice.google.com',
  'pagead2.googlesyndication.com',
  'amazon-adsystem.com',
  'adnxs.com',
  'adsrvr.org',
  'adform.net',
  'adroll.com',
  'advertising.com',
  'criteo.com',
  'criteo.net',
  'rubiconproject.com',
  'pubmatic.com',
  'openx.net',
  'casalemedia.com',
  'taboola.com',
  'outbrain.com',
  'scorecardresearch.com',
  'quantserve.com',
  'moatads.com',
  'serving-sys.com',
  'smartadserver.com',
  'bidswitch.net',
  'media.net',
  'teads.tv',
  'zedo.com',
  'yieldmo.com',
  'sharethrough.com',
  'triplelift.com',
  '3lift.com',
  'lijit.com',
  'contextweb.com',
  'mathtag.com',
  'rlcdn.com',
  'bluekai.com',
  'krxd.net',
  'exelator.com',
  'demdex.net',
  'everesttech.net',
  'hotjar.com',
  'mouseflow.com',
  'fullstory.com',
  'segment.io',
  'mixpanel.com',
  'amplitude.com',
  'chartbeat.com',
  'chartbeat.net',
  'newrelic.com',
  'nr-data.net',
  'optimizely.com',
  'crazyegg.com',
  'facebook.net',
  'ads-twitter.com',
  'analytics.tiktok.com',
  'ads.linkedin.com',
  'bat.bing.com',
  'ads.yahoo.com',
  'analytics.yahoo.com',
  'popads.net',
  'propellerads.com',
  'revcontent.com',
  'mgid.com',
  'adcolony.com',
  'applovin.com',
  'unityads.unity3d.com',
];

const HOSTNAME = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/;

/** Stays well under the Windows command-line limit once the other flags are added. */
const MAX_RULES_LENGTH = 20_000;

function parseHostsFile(text: string): string[] {
  const hosts: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim().toLowerCase();
    if (line === '') continue;
    const fields = line.split(/\s+/);
    const host = fields.length > 1 ? fields[1] : fields[0];
    if (host && HOSTNAME.test(host) && host !== 'localhost.localdomain') hosts.push(host);
  }
  return hosts;
}

/** Builds the resolver rules that make blocked domains unresolvable inside the browser. */
export function buildAdBlockRules(hostsFile: string | null, logger: Logger): string {
  const domains = new Set(STARTER_DOMAINS);
  if (hostsFile) {
    try {
      for (const host of parseHostsFile(readFileSync(hostsFile, 'utf8'))) domains.add(host);
    } catch (error) {
      logger.warn('AD_HOSTS_FILE could not be read; using the built-in list only', { error });
    }
  }

  const rules: string[] = [];
  let length = 0;
  let skipped = 0;
  for (const domain of domains) {
    const pair = `MAP ${domain} ~NOTFOUND, MAP *.${domain} ~NOTFOUND`;
    if (length + pair.length + 2 > MAX_RULES_LENGTH) {
      skipped += 1;
      continue;
    }
    rules.push(pair);
    length += pair.length + 2;
  }
  if (skipped > 0) {
    logger.warn('The ad-block list is too long for a command line; some domains were left out', { skipped });
  }
  return rules.join(', ');
}
