import { PuppeteerError, TimeoutError } from 'puppeteer-core';
import { BadRequest, HttpError, RequestTimeout, ServerError } from '../errors.ts';

const MAX_DETAIL_LENGTH = 300;

/** The URL did not produce a page: the browser saved it as a file, or the site sent no content. */
export class NotAPage extends BadRequest {
  constructor() {
    super(
      'The URL did not open as a page: the browser treated it as a file download or got an empty response. ' +
        'Use /export or /download to fetch files.',
    );
  }
}

/**
 * True for failures reported by the browser or its driver. The driver raises plain `Error`s for
 * many page-level problems, while a mistake in this server shows up as a `TypeError` or similar,
 * which must keep travelling up so it is logged and answered with a generic 500.
 */
export function isBrowserError(error: unknown): error is Error {
  return error instanceof PuppeteerError || (error instanceof Error && error.constructor === Error);
}

/** First line of a browser error, short enough to put in a response. */
export function errorDetail(error: Error): string {
  const line = error.message.split('\n').find((part) => part.trim() !== '') ?? 'unknown error';
  return line.trim().slice(0, MAX_DETAIL_LENGTH);
}

/**
 * Runs one browser step and turns its failure into an HTTP error that names the step. `blame`
 * says whose input the step depends on: a failing step fed only by the request is a 400.
 */
export async function attempt<T>(
  signal: AbortSignal,
  activity: string,
  action: () => Promise<T>,
  blame: 'browser' | 'request' = 'browser',
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    // The server has already answered (time limit) or the client is gone; the detail is moot.
    if (signal.aborted) throw signal.reason;
    if (error instanceof HttpError || !isBrowserError(error)) throw error;
    if (error instanceof TimeoutError) throw new RequestTimeout(`${activity} timed out.`);
    const message = `${activity} failed: ${errorDetail(error)}`;
    throw blame === 'request' ? new BadRequest(message) : new ServerError(message);
  }
}

/** Waits `ms`, or rejects with the signal's reason as soon as it is aborted. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settles with `work`, or rejects as soon as the signal is aborted, for work that cannot be
 * cancelled itself. The abandoned promise is given a handler so a late failure is not unhandled.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      work.catch(() => undefined);
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Settles with `work`, or resolves with `undefined` once `ms` milliseconds have passed. */
export function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Like `Promise.all`, for work that keeps running after the first failure: the failures that come
 * later are given a handler, so they do not surface as unhandled rejections.
 */
export function allHandled<T>(work: Array<Promise<T>>): Promise<T[]> {
  for (const item of work) item.catch(() => undefined);
  return Promise.all(work);
}
