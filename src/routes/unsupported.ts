import type { Method } from '../core/router.ts';
import type { AppServices } from '../core/services.ts';
import { NotImplemented } from '../errors.ts';

interface UnsupportedGroup {
  id: string;
  paths: string[];
  methods: Method[];
  websocket: boolean;
  summary: string;
  reason: string;
}

const GROUPS: UnsupportedGroup[] = [
  {
    id: 'agent',
    paths: ['/agent/run', '/agent/run/*', '/chromium/agent', '/chromium/agent/*'],
    methods: ['GET', 'POST', 'DELETE'],
    websocket: true,
    summary: 'Hosted natural-language browser agent.',
    reason: 'The hosted AI agent is a proprietary cloud service and is not part of this server.',
  },
  {
    id: 'cli',
    paths: ['/chromium/cli'],
    methods: ['GET', 'POST'],
    websocket: true,
    summary: 'Remote command-line bridge.',
    reason: 'The remote CLI bridge is a proprietary cloud service and is not part of this server.',
  },
  {
    id: 'scrapers',
    paths: ['/scrapers', '/scrapers/*'],
    methods: ['GET', 'POST'],
    websocket: false,
    summary: 'Hosted site-specific scrapers.',
    reason: 'Site-specific hosted scrapers are a proprietary cloud catalogue. Use /scrape, /smart-scrape or /function.',
  },
  {
    id: 'skills',
    paths: ['/skills'],
    methods: ['GET'],
    websocket: false,
    summary: 'Hosted agent skill catalogue.',
    reason: 'The agent skill catalogue belongs to the hosted AI agent and is not part of this server.',
  },
  {
    id: 'integrations',
    paths: ['/integrations/*'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    websocket: false,
    summary: 'Third-party secret-store integrations.',
    reason: 'Third-party secret-store integrations are not part of this server.',
  },
  {
    id: 'certificates',
    paths: ['/certificates', '/certificates/*'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    websocket: false,
    summary: 'Managed client-certificate store.',
    reason: 'The managed certificate store is not part of this server. Use --ignore-certificate-errors or a proxy.',
  },
  {
    id: 'proxy-cities',
    paths: ['/proxy/cities'],
    methods: ['GET'],
    websocket: false,
    summary: 'City list of the built-in proxy network.',
    reason: 'There is no built-in proxy network. Use externalProxyServer with your own proxy.',
  },
];

/** Paths that belong to services this project does not provide answer 501 with the reason. */
export function registerUnsupportedRoutes(services: AppServices): void {
  for (const group of GROUPS) {
    for (const method of group.methods) {
      services.routes.addHttp({
        id: `unsupported.${group.id}.${method.toLowerCase()}`,
        method,
        paths: group.paths,
        summary: group.summary,
        tag: 'Not provided',
        status: 'unsupported',
        notes: group.reason,
        handler: async () => {
          throw new NotImplemented(group.reason);
        },
      });
    }
    if (group.websocket) {
      services.routes.addWs({
        id: `unsupported.${group.id}.ws`,
        paths: group.paths,
        summary: group.summary,
        tag: 'Not provided',
        status: 'unsupported',
        notes: group.reason,
        handler: async () => {
          throw new NotImplemented(group.reason);
        },
      });
    }
  }
}
