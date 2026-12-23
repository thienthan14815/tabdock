import { readFileSync } from 'node:fs';

/**
 * Where the examples find the server and its token. Set TABDOCK_WS and TABDOCK_TOKEN to point them
 * at another server; without them they use the local server and the token file of the user guide.
 */
export const endpoint = process.env.TABDOCK_WS ?? 'ws://127.0.0.1:3000';
export const token =
  process.env.TABDOCK_TOKEN ?? readFileSync(new URL('../.tabdock-data/token', import.meta.url), 'utf8').trim();
