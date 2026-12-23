import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Limiter, type JobOutcome } from '../../src/core/limiter.ts';
import { RequestTimeout, TooManyRequests } from '../../src/errors.ts';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('limiter', () => {
  test('runs up to the limit, queues the next and rejects beyond the queue', async () => {
    const events: string[] = [];
    const limiter = new Limiter(
      { concurrent: 2, queued: 1 },
      { onQueued: () => events.push('queued'), onRejected: () => events.push('rejected') },
    );
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const runs = gates.map((gate, index) =>
      limiter.run(
        async () => {
          started.push(index);
          await gate.promise;
          return index;
        },
        { timeoutMs: -1 },
      ),
    );
    await tick();
    assert.deepEqual(started, [0, 1]);
    assert.equal(limiter.running, 2);
    assert.equal(limiter.waiting, 1);
    assert.equal(limiter.hasCapacity, false);
    await assert.rejects(
      limiter.run(async () => 99, { timeoutMs: -1 }),
      TooManyRequests,
    );
    assert.deepEqual(events, ['queued', 'rejected']);

    gates[0]?.resolve();
    await tick();
    assert.deepEqual(started, [0, 1, 2]);
    assert.equal(limiter.running, 2);
    gates[1]?.resolve();
    gates[2]?.resolve();
    assert.deepEqual(await Promise.all(runs), [0, 1, 2]);
    assert.equal(limiter.running, 0);
    assert.equal(limiter.waiting, 0);
  });

  test('times out a job, aborts its signal and frees the slot when the job settles', async () => {
    const outcomes: JobOutcome[] = [];
    const limiter = new Limiter({ concurrent: 1, queued: 1 }, { onSettled: ({ outcome }) => outcomes.push(outcome) });
    let aborted = false;
    const run = limiter.run(
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            setTimeout(resolve, 20);
          });
        }),
      { timeoutMs: 30 },
    );
    await assert.rejects(run, RequestTimeout);
    assert.equal(aborted, true);
    assert.deepEqual(outcomes, ['timeout']);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(limiter.running, 0);
  });

  test('a caller that goes away while queued leaves the queue', async () => {
    const limiter = new Limiter({ concurrent: 1, queued: 2 });
    const gate = deferred();
    const first = limiter.run(() => gate.promise, { timeoutMs: -1 });
    const controller = new AbortController();
    let ran = false;
    const waiting = limiter.run(
      async () => {
        ran = true;
      },
      { timeoutMs: -1, signal: controller.signal },
    );
    await tick();
    assert.equal(limiter.waiting, 1);
    controller.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
    assert.equal(limiter.waiting, 0);
    gate.resolve();
    await first;
    assert.equal(ran, false);
    assert.equal(limiter.running, 0);
  });

  test('a failing job reports an error and releases its slot', async () => {
    const outcomes: JobOutcome[] = [];
    const limiter = new Limiter({ concurrent: 1, queued: 0 }, { onSettled: ({ outcome }) => outcomes.push(outcome) });
    await assert.rejects(
      limiter.run(
        async () => {
          throw new Error('boom');
        },
        { timeoutMs: -1 },
      ),
      /boom/,
    );
    assert.deepEqual(outcomes, ['error']);
    assert.equal(await limiter.run(async () => 'ok', { timeoutMs: -1 }), 'ok');
  });

  test('a client abort during a running job is reported as aborted', async () => {
    const outcomes: JobOutcome[] = [];
    const limiter = new Limiter({ concurrent: 1, queued: 0 }, { onSettled: ({ outcome }) => outcomes.push(outcome) });
    const controller = new AbortController();
    const run = limiter.run(
      (signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
      { timeoutMs: -1, signal: controller.signal },
    );
    await tick();
    controller.abort();
    await assert.rejects(run, { name: 'AbortError' });
    assert.deepEqual(outcomes, ['aborted']);
    await tick();
    assert.equal(limiter.running, 0);
  });

  test('a session that ends with its client is judged by how the job finishes', async () => {
    const outcomes: JobOutcome[] = [];
    const limiter = new Limiter({ concurrent: 1, queued: 0 }, { onSettled: ({ outcome }) => outcomes.push(outcome) });

    // The client leaves, the job notices through its signal, tidies up and returns: a normal end.
    const leaving = new AbortController();
    const tidy = deferred();
    let sawAbort = false;
    const session = limiter.run(
      async (signal) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        sawAbort = true;
        await tidy.promise;
        return 'closed cleanly';
      },
      { timeoutMs: -1, signal: leaving.signal, endsWithClient: true },
    );
    await tick();
    leaving.abort();
    await tick();
    assert.equal(sawAbort, true);
    assert.equal(limiter.running, 1, 'the slot is held while the job tidies up');
    assert.deepEqual(outcomes, []);
    tidy.resolve();
    assert.equal(await session, 'closed cleanly');
    assert.deepEqual(outcomes, ['success']);
    assert.equal(limiter.running, 0);

    // The client leaves before the job got anywhere and the job gives up with the abort reason.
    const early = new AbortController();
    const interrupted = limiter.run(
      (signal) =>
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error))),
      { timeoutMs: -1, signal: early.signal, endsWithClient: true },
    );
    await tick();
    early.abort();
    await assert.rejects(interrupted, { name: 'AbortError' });
    assert.deepEqual(outcomes, ['success', 'aborted']);

    // A real failure after the client left is still an error.
    const gone = new AbortController();
    const failing = limiter.run(
      async (signal) => {
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        throw new RangeError('cleanup failed');
      },
      { timeoutMs: -1, signal: gone.signal, endsWithClient: true },
    );
    await tick();
    gone.abort();
    await assert.rejects(failing, RangeError);
    assert.deepEqual(outcomes, ['success', 'aborted', 'error']);

    // The time limit still ends such a session at once.
    const timed = limiter.run(
      (signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
      {
        timeoutMs: 30,
        endsWithClient: true,
      },
    );
    await assert.rejects(timed, RequestTimeout);
    assert.deepEqual(outcomes, ['success', 'aborted', 'error', 'timeout']);
  });
});
