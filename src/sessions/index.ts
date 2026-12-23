import { join } from 'node:path';
import type { AppServices } from '../core/services.ts';
import { registerProfiles } from './profile-routes.ts';
import { ProfileStore } from './profile-store.ts';
import { SessionManager } from './session-manager.ts';
import { registerSessionRoutes } from './session-routes.ts';

/** Long-lived sessions and saved login profiles. */
export function register(services: AppServices): void {
  const profiles = new ProfileStore(join(services.config.dataDir, 'profiles'), services.logger.child('profiles'));
  const sessions = new SessionManager(services);
  sessions.start();

  registerSessionRoutes(services, sessions, profiles);
  registerProfiles(services, profiles, sessions);

  services.onShutdown(async () => {
    await sessions.shutdown();
    await profiles.close();
  });
}
