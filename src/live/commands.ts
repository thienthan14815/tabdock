import type { ExtensionConnection } from '../cdp/extensions.ts';
import type { AppServices } from '../core/services.ts';
import { HttpError } from '../errors.ts';
import type { LiveManager } from './manager.ts';
import { LIVE_ID_PATTERN, parseCardUpdate, parseLiveOptions, type LiveOptions } from './options.ts';
import { asProtocolError, paramsValidator } from './protocol.ts';

const CONNECTION_VIEWS = Symbol('live.connection-views');
const NO_SUCH_VIEW = 'No open live view of this browser has that id.';

const validateClose = paramsValidator<{ liveURLId: string }>({
  type: 'object',
  additionalProperties: false,
  required: ['liveURLId'],
  properties: { liveURLId: { type: 'string', pattern: LIVE_ID_PATTERN } },
});

/** The views a client connection created, so their events stop when the connection does. */
function viewsOf(connection: ExtensionConnection, live: LiveManager): Set<string> {
  let ids = connection.state.get(CONNECTION_VIEWS) as Set<string> | undefined;
  if (!ids) {
    const created = new Set<string>();
    ids = created;
    connection.state.set(CONNECTION_VIEWS, created);
    // The view itself lives on: its lifetime follows the page and the browser, not this client.
    connection.onClose(() => {
      for (const id of created) live.find(id)?.dropNotify();
      created.clear();
    });
  }
  return ids;
}

export function registerLiveCommands(services: AppServices, live: LiveManager): void {
  services.extensions.register('liveURL', async (context) => {
    let options: LiveOptions;
    try {
      options = parseLiveOptions(context.params, 'command');
    } catch (error) {
      throw asProtocolError(error);
    }
    const targetId = options.targetId ?? (await context.targetId());
    const created = viewsOf(context.connection, live);
    try {
      const handle = await live.open(
        context.browser,
        { ...options, targetId },
        { http: context.connection.httpBase, ws: context.connection.wsBase },
        (event, params) => {
          if (event === 'liveComplete' && params.reason !== 'viewerDisconnected')
            created.delete(String(params.liveURLId));
          context.emit(event, params);
        },
      );
      created.add(handle.liveURLId);
      return {
        error: null,
        liveURLId: handle.liveURLId,
        liveURL: handle.liveURL,
        timeout: handle.timeout,
        targetId: handle.targetId,
      };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { error: error.message, liveURLId: null, liveURL: null, timeout: options.timeoutMs, targetId };
    }
  });

  services.extensions.register('closeLiveURL', async (context) => {
    const { liveURLId } = validateClose(context.params);
    const view = live.viewOf(context.browser, liveURLId);
    if (!view) return { error: NO_SUCH_VIEW, liveURLId };
    view.end('closed');
    return { error: null, liveURLId };
  });

  services.extensions.register('setLiveURLInstructions', async (context) => {
    let update: ReturnType<typeof parseCardUpdate>;
    try {
      update = parseCardUpdate(context.params);
    } catch (error) {
      throw asProtocolError(error);
    }
    const view = live.viewOf(context.browser, update.liveURLId);
    if (!view) return { error: NO_SUCH_VIEW, liveURLId: update.liveURLId };
    view.setCard(update.card);
    return { error: null, liveURLId: update.liveURLId };
  });
}
