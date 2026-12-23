import type { AppServices } from '../core/services.ts';
import { registerLiveCommands } from './commands.ts';
import { LiveManager } from './manager.ts';
import { registerRecording } from './recording.ts';
import { registerLiveRoutes } from './routes.ts';
import { registerTransfers } from './transfers.ts';

/**
 * Live viewing of pages, screen recording and file transfer. Session replay is not part of this
 * module, so the `replay` launch option stays unclaimed and is refused by the browser manager.
 */
export function register(services: AppServices): void {
  const live = new LiveManager(services);
  services.live = live;
  registerLiveRoutes(services, live);
  registerLiveCommands(services, live);
  const recording = registerRecording(services);
  const transfers = registerTransfers(services);

  services.onShutdown(async () => {
    await Promise.all([live.shutdown(), recording.shutdown(), transfers.shutdown()]);
  });
}
