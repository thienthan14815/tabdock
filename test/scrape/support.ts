import assert from 'node:assert/strict';
import type { ExtractRequest, LanguageModel, SummaryRequest } from '../../src/llm/index.ts';
import type { FixtureSite } from '../helpers/fixture-site.ts';
import { waitFor, type TestServer } from '../helpers/server.ts';

export interface Answer<T> {
  status: number;
  contentType: string;
  body: T;
}

export interface ErrorBody {
  success: false;
  error: string;
  message: string;
  id?: string;
  status?: string;
}

export interface JobStarted {
  success: boolean;
  id: string;
  url: string;
  invalidURLs?: string[];
}

export interface JobPage {
  status: string;
  contentUrl: string | null;
  metadata: {
    title: string | null;
    description: string | null;
    language: string | null;
    scrapedAt: string | null;
    sourceURL: string;
    statusCode: number | null;
    error: string | null;
  };
}

export interface JobState {
  status: string;
  total: number;
  completed: number;
  failed: number;
  expiresAt: string | null;
  next: string | null;
  data: JobPage[];
  error?: string;
}

/**
 * Stops the test server and then the fixture sites. The sites are closed even when the server's
 * leak check fails: an open one would keep the test process alive and bury the failure.
 */
export async function closeAll(
  server: TestServer | undefined,
  ...sites: Array<FixtureSite | undefined>
): Promise<void> {
  try {
    await server?.close();
  } finally {
    await Promise.allSettled(sites.map((site) => site?.close()));
  }
}

/** Calls the server and decodes the answer; JSON bodies are parsed, anything else stays text. */
export async function call<T>(
  server: TestServer,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<Answer<T>> {
  const response = await fetch(`${server.http}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  return {
    status: response.status,
    contentType,
    body: (contentType.includes('application/json') ? JSON.parse(text) : text) as T,
  };
}

/** Asserts that an answer is an error in the JSON shape of the web-collection routes. */
export function assertJsonError(answer: Answer<unknown>, status: number, message?: RegExp): ErrorBody {
  assert.equal(answer.status, status, JSON.stringify(answer.body));
  assert.match(answer.contentType, /^application\/json/);
  const body = answer.body as ErrorBody;
  assert.equal(body.success, false);
  assert.equal(typeof body.error, 'string');
  assert.equal(body.message, body.error);
  if (message) assert.match(body.error, message);
  return body;
}

/** Polls a job until it is no longer running and returns its final state. */
export async function waitForJob(server: TestServer, path: string, timeoutMs = 90_000): Promise<JobState> {
  const state = await waitFor(
    async () => {
      const answer = await call<JobState>(server, 'GET', path);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.status === 'in-progress' ? null : answer.body;
    },
    timeoutMs,
    100,
  );
  assert.ok(state);
  return state;
}

/** The path part of a URL the server returned, so it can be called through `call`. */
export function pathOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

export function pathsOf(state: JobState): string[] {
  return state.data.map((page) => new URL(page.metadata.sourceURL).pathname);
}

/** Requests the fixture site received for a path. */
export function hits(site: FixtureSite, path: string): number {
  return site.requests.filter((request) => request.path === path).length;
}

/**
 * Adds a page that answers far too late. It forgets about a request as soon as the client hangs
 * up, so no timer outlives the test that asked.
 */
export function addStallingPage(site: FixtureSite, path: string, ms = 120_000): void {
  site.route(path, (_req, res) => {
    const timer = setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Late</title></head><body><p>Finally.</p></body></html>');
    }, ms);
    res.on('close', () => clearTimeout(timer));
  });
}

/** A page whose content only exists after its script has run. */
export function scriptRenderedPage(title: string, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><div id="root"></div><script>
    const root = document.getElementById('root');
    root.innerHTML = '<h1>${title}</h1><p id="rendered">${text}</p><a href="/page/1">A rendered link</a>';
  </script></body></html>`;
}

/** One request a test's language model received. */
export interface ModelCall {
  kind: 'extract' | 'summarize';
  content: string;
  sourceUrl: string | undefined;
  /** Always null for `summarize`. */
  schema: Record<string, unknown> | null;
  prompt: string | null;
  signal: AbortSignal | undefined;
}

type ModelScript<T> = (call: ModelCall) => T | Promise<T>;

const DEFAULT_EXTRACTION = { title: 'A fake title' };
const DEFAULT_SUMMARY = 'A fake summary.';

/**
 * Stands in for the language-model provider. It answers from the test's own script, never touches
 * the network, and remembers every request it received.
 */
export class FakeLanguageModel implements LanguageModel {
  readonly provider = 'fake';
  readonly model = 'fake-model';
  readonly calls: ModelCall[] = [];
  /** Requests being answered right now, and the most there have been at once. */
  open = 0;
  mostOpen = 0;
  extraction: ModelScript<unknown> = () => DEFAULT_EXTRACTION;
  summary: ModelScript<string> = () => DEFAULT_SUMMARY;

  reset(): void {
    this.calls.length = 0;
    this.open = 0;
    this.mostOpen = 0;
    this.extraction = () => DEFAULT_EXTRACTION;
    this.summary = () => DEFAULT_SUMMARY;
  }

  extract(request: ExtractRequest): Promise<unknown> {
    return this.#answer(
      { kind: 'extract', ...this.#page(request), schema: request.schema, prompt: request.prompt },
      () => this.extraction,
    );
  }

  summarize(request: SummaryRequest): Promise<string> {
    return this.#answer(
      { kind: 'summarize', ...this.#page(request), schema: null, prompt: request.prompt },
      () => this.summary,
    );
  }

  #page(request: ExtractRequest | SummaryRequest): Pick<ModelCall, 'content' | 'sourceUrl' | 'signal'> {
    return { content: request.content, sourceUrl: request.sourceUrl, signal: request.signal };
  }

  async #answer<T>(call: ModelCall, script: () => ModelScript<T>): Promise<T> {
    this.calls.push(call);
    this.open += 1;
    this.mostOpen = Math.max(this.mostOpen, this.open);
    try {
      return await script()(call);
    } finally {
      this.open -= 1;
    }
  }
}

/** A script for a model that never answers: the request ends only when it is cancelled. */
export function untilCancelled(call: ModelCall): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const { signal } = call;
    if (!signal) return;
    if (signal.aborted) reject(signal.reason as Error);
    else signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
  });
}
