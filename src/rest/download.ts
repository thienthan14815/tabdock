import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileTypeFromBuffer } from 'file-type';
import { sendBytes } from '../core/http.ts';
import type { AppServices } from '../core/services.ts';
import { BadGateway, NotFound, ServerError } from '../errors.ts';
import { attachment } from './attachment.ts';
import { sleep, untilAborted } from './browser-errors.ts';
import type { DownloadListener, DownloadState } from './download-control.ts';
import { registerRestEndpoint } from './endpoint.ts';
import { USER_CODE_NOTE } from './function.ts';
import { readUserCode, USER_CODE_SCHEMA, withUserCode, type ConnectTickets, type UserCode } from './user-code.ts';

interface Download {
  guid: string;
  fileName: string;
  state: DownloadState;
}

/** How long after the code returns a download may still begin. */
const START_GRACE_MS = 30_000;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** The browser names each saved file after the download's id; anything else is not a name it made. */
const GUID = /^[A-Za-z0-9-]{1,64}$/;

/** Types for text formats, which have no signature to sniff. */
const TEXT_TYPES: Record<string, string> = {
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown',
  '.css': 'text/css',
  '.js': 'text/javascript',
};

/** Follows the first download the browser starts. */
class DownloadWatch implements DownloadListener {
  #first: Download | null = null;
  #waiting: Array<() => void> = [];

  began(guid: string, fileName: string): void {
    this.#first ??= { guid, fileName, state: 'inProgress' };
    this.#wake();
  }

  progressed(guid: string, state: DownloadState): void {
    if (this.#first?.guid !== guid) return;
    this.#first.state = state;
    this.#wake();
  }

  /** Resolves with the finished download; 404 when none starts in time, 502 when it is cut short. */
  async finished(signal: AbortSignal): Promise<Download> {
    const deadline = Date.now() + START_GRACE_MS;
    while (this.#first === null) {
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new NotFound(`The code finished, but no download started within ${START_GRACE_MS / 1000} seconds.`);
      }
      const timer = new AbortController();
      try {
        await Promise.race([this.#change(), sleep(left, AbortSignal.any([signal, timer.signal]))]);
      } finally {
        timer.abort();
      }
      if (signal.aborted) throw signal.reason;
    }
    const download = this.#first;
    while (download.state === 'inProgress') await untilAborted(this.#change(), signal);
    if (download.state === 'canceled') {
      throw new BadGateway('The download was cancelled or interrupted before it finished.');
    }
    return download;
  }

  #change(): Promise<void> {
    return new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  #wake(): void {
    for (const resolve of this.#waiting.splice(0)) resolve();
  }
}

async function readDownloaded(folder: string, download: Download): Promise<Buffer> {
  if (!GUID.test(download.guid)) throw new ServerError('The browser reported a download that cannot be located.');
  const path = join(folder, download.guid);
  try {
    const { size } = await stat(path);
    if (size > MAX_FILE_BYTES) {
      throw new ServerError(`The downloaded file is larger than the ${MAX_FILE_BYTES / 1024 ** 3} GiB limit.`);
    }
    return await readFile(path);
  } catch (error) {
    if (error instanceof ServerError) throw error;
    throw new ServerError('The downloaded file could not be read.');
  }
}

export function registerDownload(services: AppServices, tickets: ConnectTickets): void {
  const { config, logger } = services;

  registerRestEndpoint<UserCode>(services, {
    name: 'download',
    summary: 'Run an ES module in the browser and return the file that the browser downloads while it runs.',
    status: 'stable',
    notes:
      `${USER_CODE_NOTE} The first download wins. The value the code returns is not used. ` +
      'Answers 404 when no download starts within 30 seconds of the code returning, and 502 when it is cut short.',
    bodySchema: USER_CODE_SCHEMA,
    readBody: readUserCode,
    handle: async (request) => {
      const { ctx } = request;
      await mkdir(config.downloadDir, { recursive: true });
      const folder = await mkdtemp(join(config.downloadDir, 'rest-'));
      let file: { bytes: Buffer; type: string; name: string };
      try {
        file = await withUserCode(request, tickets, async ({ downloads, run }) => {
          const watch = new DownloadWatch();
          await downloads.saveInto(folder, watch);
          await run();
          const download = await watch.finished(ctx.signal);
          const bytes = await readDownloaded(folder, download);
          const type =
            (await fileTypeFromBuffer(bytes))?.mime ??
            TEXT_TYPES[extname(download.fileName).toLowerCase()] ??
            'application/octet-stream';
          return { bytes, type, name: download.fileName };
        });
      } finally {
        // After the browser is gone, so nothing still holds the files open.
        await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }).catch((error: unknown) => {
          logger.warn('A download folder could not be removed', { folder, error });
        });
      }
      // Answered last, so a caller that has its file can rely on the server having kept nothing.
      sendBytes(ctx.res, 200, file.bytes, file.type, { 'Content-Disposition': attachment(file.name) });
    },
  });
}
