import type { CdpClient } from './client.ts';

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };

/**
 * Keeps a time zone override on every page and frame target of a browser. Chrome has no launch
 * flag for this, and the override lasts only while the session that set it stays attached, so the
 * given client must stay open for the life of the browser.
 */
export async function keepTimezone(client: CdpClient, timezoneId: string): Promise<void> {
  const apply = async (sessionId: string): Promise<void> => {
    await client.send('Emulation.setTimezoneOverride', { timezoneId }, sessionId).catch(() => undefined);
    await client.send('Target.setAutoAttach', AUTO_ATTACH, sessionId).catch(() => undefined);
  };

  client.on('Target.attachedToTarget', (params) => {
    const sessionId = params.sessionId;
    const type = (params.targetInfo as { type?: unknown } | undefined)?.type;
    if (typeof sessionId === 'string' && (type === 'page' || type === 'iframe')) void apply(sessionId);
  });
  await client.send('Target.setAutoAttach', AUTO_ATTACH);
}
