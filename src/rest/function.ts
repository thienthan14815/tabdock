import type { ServerResponse } from 'node:http';
import { fileTypeFromBuffer } from 'file-type';
import { runCdpSession } from '../cdp/proxy.ts';
import { assertAllowedQuery, sendBytes, sendText } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { NotFound } from '../errors.ts';
import { registerRestEndpoint } from './endpoint.ts';
import {
  readUserCode,
  USER_CODE_SCHEMA,
  withUserCode,
  type CodeOutcome,
  type ConnectTickets,
  type UserCode,
} from './user-code.ts';

export const USER_CODE_NOTE =
  'The code runs inside a page of the launched browser, never in the server process, so Node.js globals such as ' +
  'Buffer, process and require do not exist; binary results are Uint8Array. The code has full protocol access ' +
  'to its browser: the destination check covers the pages the server opens for it and is best effort beyond ' +
  'that, so isolate the server at the network level when the code is not trusted.';

/** Picks the content type from what the function returned: bytes are sniffed, text may be HTML. */
async function sendOutcome(res: ServerResponse, outcome: CodeOutcome): Promise<void> {
  switch (outcome.kind) {
    case 'empty':
      sendText(res, 200, '');
      return;
    case 'json':
      sendBytes(res, 200, Buffer.from(outcome.json, 'utf8'), 'application/json; charset=utf-8');
      return;
    case 'text': {
      const type = outcome.text.trimStart().startsWith('<') ? 'text/html' : 'text/plain';
      sendBytes(res, 200, Buffer.from(outcome.text, 'utf8'), `${type}; charset=utf-8`);
      return;
    }
    case 'bytes': {
      const sniffed = await fileTypeFromBuffer(outcome.bytes);
      sendBytes(res, 200, outcome.bytes, sniffed?.mime ?? 'application/octet-stream');
    }
  }
}

export function registerFunction(services: AppServices, tickets: ConnectTickets): void {
  registerRestEndpoint<UserCode>(services, {
    name: 'function',
    summary:
      'Run an ES module in the browser with a driver-controlled page and return what its default export returns.',
    status: 'stable',
    notes:
      `${USER_CODE_NOTE} Returned bytes that match no known file format are sent as application/octet-stream; ` +
      'a function that returns nothing gets an empty 200.',
    bodySchema: USER_CODE_SCHEMA,
    readBody: readUserCode,
    handle: (request) =>
      withUserCode(request, tickets, async ({ run }) => {
        await sendOutcome(request.ctx.res, await run());
      }),
  });

  services.routes.addWs({
    id: 'rest.function.connect',
    summary: 'Callback used by the in-browser code runner of a running function or download request.',
    tag: 'REST',
    status: 'stable',
    notes:
      'Not an entry point for clients. It accepts only the single-use id issued to a running request, which ' +
      'expires when that request ends.',
    paths: ['/function/connect/:id'],
    // The id in the path is the credential: the runner page has no API token to present.
    auth: false,
    handler: async (ctx) => {
      assertAllowedQuery(ctx.query, []);
      const browser = tickets.redeem(ctx.params.id ?? '');
      if (!browser) throw new NotFound('No running request is waiting for this connection.');
      await runCdpSession({ ctx, browser });
    },
  });
}
