import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { BadRequest, Forbidden } from '../errors.ts';

export interface UrlVerdict {
  allowed: boolean;
  reason?: string;
}

export interface UrlGuardOptions {
  blocklistDisabled: boolean;
  allowFileProtocol: boolean;
  /** Resolves a host name to its addresses. Replaceable in tests. */
  resolve?: (hostname: string) => Promise<string[]>;
}

const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_MAX = 2000;
const DNS_TIMEOUT_MS = 5000;

const BLOCKED_HOSTNAMES = new Set(['localhost', 'ip6-localhost', 'ip6-loopback']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal'];

function buildBlockList(): BlockList {
  const list = new BlockList();
  const v4: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  for (const [network, prefix] of v4) list.addSubnet(network, prefix, 'ipv4');
  const v6: Array<[string, number]> = [
    ['::', 128],
    ['::1', 128],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
  ];
  for (const [network, prefix] of v6) list.addSubnet(network, prefix, 'ipv6');
  return list;
}

const PRIVATE_RANGES = buildBlockList();

/** IPv4 addresses embedded in IPv6 (mapped, compatible and NAT64 forms) are checked as IPv4. */
function embeddedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted?.[1]) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex?.[1] && hex[2]) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return null;
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE_RANGES.check(address, 'ipv4');
  if (family === 6) {
    const embedded = embeddedIpv4(address);
    if (embedded) return PRIVATE_RANGES.check(embedded, 'ipv4');
    return PRIVATE_RANGES.check(address, 'ipv6');
  }
  return false;
}

async function systemResolve(hostname: string): Promise<string[]> {
  const pending = lookup(hostname, { all: true, verbatim: true });
  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('DNS lookup timed out')), DNS_TIMEOUT_MS).unref();
  });
  return (await Promise.race([pending, timeout])).map((entry) => entry.address);
}

/**
 * Decides whether the server may send a browser to a URL. It covers navigation and sub-requests the
 * server itself drives. DNS answers can change between this check and the browser's own lookup, so
 * deployments that need a hard boundary must also isolate the container's network.
 */
export class UrlGuard {
  readonly #options: UrlGuardOptions;
  readonly #resolve: (hostname: string) => Promise<string[]>;
  readonly #dnsCache = new Map<string, { expires: number; addresses: string[] }>();

  constructor(options: UrlGuardOptions) {
    this.#options = options;
    this.#resolve = options.resolve ?? systemResolve;
  }

  /** True when sub-requests must be inspected because private destinations are off limits. */
  get inspectsRequests(): boolean {
    return !this.#options.blocklistDisabled;
  }

  async check(rawUrl: string): Promise<UrlVerdict> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'The URL is not valid.' };
    }

    switch (url.protocol) {
      case 'http:':
      case 'https:':
      case 'ws:':
      case 'wss:':
        break;
      case 'file:':
        return this.#options.allowFileProtocol
          ? { allowed: true }
          : { allowed: false, reason: 'file: URLs are disabled on this server.' };
      case 'about:':
      case 'data:':
      case 'blob:':
        return { allowed: true };
      default:
        return { allowed: false, reason: `The ${url.protocol} scheme is not allowed.` };
    }

    if (this.#options.blocklistDisabled) return { allowed: true };

    const hostname = url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    if (hostname === '') return { allowed: false, reason: 'The URL has no host.' };

    if (isIP(hostname)) {
      return isBlockedAddress(hostname)
        ? { allowed: false, reason: 'Private, loopback and link-local addresses are blocked.' }
        : { allowed: true };
    }

    if (BLOCKED_HOSTNAMES.has(hostname) || BLOCKED_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
      return { allowed: false, reason: 'Local host names are blocked.' };
    }

    const addresses = await this.#addressesOf(hostname);
    if (addresses.some(isBlockedAddress)) {
      return { allowed: false, reason: 'The host resolves to a private, loopback or link-local address.' };
    }
    return { allowed: true };
  }

  /** Validates a URL the caller asked the server to open. */
  async assertNavigable(rawUrl: unknown): Promise<URL> {
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') throw new BadRequest('"url" must be a non-empty string.');
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new BadRequest('"url" is not a valid absolute URL.');
    }
    // The empty page touches neither the network nor the disk, and scripts commonly start from it.
    if (url.href === 'about:blank') return url;
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) {
      throw new BadRequest(`"url" must use http, https or file (got ${url.protocol.replace(':', '')}).`);
    }
    const verdict = await this.check(url.toString());
    if (!verdict.allowed) throw new Forbidden(verdict.reason);
    return url;
  }

  async #addressesOf(hostname: string): Promise<string[]> {
    const now = Date.now();
    const cached = this.#dnsCache.get(hostname);
    if (cached && cached.expires > now) return cached.addresses;

    let addresses: string[];
    try {
      addresses = await this.#resolve(hostname);
    } catch {
      // An unresolvable name cannot reach anything; let the browser report the failure.
      addresses = [];
    }
    if (this.#dnsCache.size >= DNS_CACHE_MAX) this.#dnsCache.clear();
    this.#dnsCache.set(hostname, { expires: now + DNS_CACHE_TTL_MS, addresses });
    return addresses;
  }
}
