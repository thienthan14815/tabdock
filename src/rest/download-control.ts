import type { ManagedBrowser } from '../browsers/manager.ts';
import { CdpClient } from '../cdp/client.ts';
import { ServerError } from '../errors.ts';

export type DownloadState = 'inProgress' | 'completed' | 'canceled';

export interface DownloadListener {
  began(id: string, fileName: string): void;
  progressed(id: string, state: DownloadState): void;
}

const STATES: readonly string[] = ['inProgress', 'completed', 'canceled'];
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Decides what the browser of one REST call does with downloads.
 *
 * Left alone, a browser saves whatever it cannot display into the downloads folder of the account
 * the server runs as. So every REST browser starts out refusing downloads, and only the operation
 * that returns them names a folder.
 *
 * The browser forgets the setting as soon as the connection that made it goes away, and goes back
 * to saving. The driver connection is dropped before the browser is stopped, which leaves a moment
 * in which a download that is just starting would still be saved. That is why this uses a
 * connection of its own and never closes it: it ends with the browser process.
 */
export class DownloadControl {
  readonly #client: CdpClient;

  private constructor(client: CdpClient) {
    this.#client = client;
  }

  /** Connects to the browser and makes it refuse downloads. */
  static async refusing(browser: ManagedBrowser): Promise<DownloadControl> {
    try {
      const client = await CdpClient.connect(browser.wsEndpoint, CONNECT_TIMEOUT_MS);
      await client.send('Browser.setDownloadBehavior', { behavior: 'deny' });
      return new DownloadControl(client);
    } catch {
      throw new ServerError('The browser could not be prepared: its download setting was not accepted.');
    }
  }

  /**
   * Saves downloads into `folder` and reports them to `listener`. Each file is stored under the id
   * the browser gives the download, so a site cannot choose a name on the server's disk.
   */
  async saveInto(folder: string, listener: DownloadListener): Promise<void> {
    this.#client.on('Browser.downloadWillBegin', ({ guid, suggestedFilename }) => {
      if (typeof guid === 'string')
        listener.began(guid, typeof suggestedFilename === 'string' ? suggestedFilename : '');
    });
    this.#client.on('Browser.downloadProgress', ({ guid, state }) => {
      if (typeof guid === 'string' && typeof state === 'string' && STATES.includes(state)) {
        listener.progressed(guid, state as DownloadState);
      }
    });
    try {
      await this.#client.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: folder,
        eventsEnabled: true,
      });
    } catch {
      throw new ServerError('The browser did not accept the download folder.');
    }
  }
}
