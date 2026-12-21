/**
 * allBounded: Promise.all over thunks, at most `limit` running at once.
 *
 * Why: the pg Pool holds at most POOL_MAX (3) connections, and pg-pool times a
 * queued caller out after 5 s. getHealth fans out 10 reads; unbounded, the
 * last ones would wait on the first ones under that clock.
 */
import { describe, it, expect } from 'vitest';
import { allBounded } from '../src/bounded.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('allBounded', () => {
  it('never runs more than limit thunks at once', async () => {
    let inFlight = 0;
    let maxSeen = 0;
    const gates = Array.from({ length: 10 }, () => deferred());
    const thunks = gates.map((g, i) => async () => {
      inFlight++;
      maxSeen = Math.max(maxSeen, inFlight);
      await g.promise;
      inFlight--;
      return i;
    });
    const done = allBounded(3, thunks);
    for (const g of gates) {
      await tick();
      g.resolve();
    }
    expect(await done).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(maxSeen).toBe(3);
  });

  it('keeps input order when later thunks finish first', async () => {
    const thunks = [30, 20, 10, 0].map((ms, i) => () => new Promise<number>((r) => setTimeout(() => r(i), ms)));
    expect(await allBounded(2, thunks)).toEqual([0, 1, 2, 3]);
  });

  it('preserves heterogeneous tuple types', async () => {
    const [a, b] = await allBounded(2, [async () => 'x', async () => 7] as const);
    expect(a.toUpperCase()).toBe('X');
    expect(b + 1).toBe(8);
  });

  it('rejects with the first error and starts nothing after it', async () => {
    const started: number[] = [];
    const boom = new Error('boom');
    const thunks = [0, 1, 2, 3, 4].map((i) => async () => {
      started.push(i);
      if (i === 0) throw boom;
      await tick();
      return i;
    });
    await expect(allBounded(1, thunks)).rejects.toBe(boom);
    await tick();
    expect(started).toEqual([0]);
  });

  it('other workers start nothing after a rejection (limit 2)', async () => {
    // With limit 1 the throw alone ends the only worker, so this is the case
    // that exercises the shared `failed` flag: worker B is mid-thunk when
    // worker A's thunk rejects, and must not pull thunks 2..4 afterwards.
    const started: number[] = [];
    const gate = deferred();
    const boom = new Error('boom');
    const thunks = [0, 1, 2, 3, 4].map((i) => async () => {
      started.push(i);
      if (i === 0) {
        await tick();
        throw boom;
      }
      if (i === 1) await gate.promise;
      return i;
    });
    const run = allBounded(2, thunks);
    const outcome = run.then(
      () => 'resolved',
      (e: unknown) => e,
    );
    await tick();
    await tick();
    gate.resolve();
    expect(await outcome).toBe(boom);
    await tick();
    expect(started).toEqual([0, 1]);
  });

  it.each([0, -1, 1.5, Number.NaN])('throws RangeError for limit %s', async (limit) => {
    await expect(allBounded(limit, [async () => 1])).rejects.toBeInstanceOf(RangeError);
  });

  it('resolves an empty list to []', async () => {
    expect(await allBounded(3, [])).toEqual([]);
  });
});
