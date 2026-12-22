/**
 * getHealth and getStatus must fan out through allBounded(FANOUT_MAX, …).
 *
 * Their result tests (tests/integration/observability.test.ts) stay green if
 * either reverts to an unbounded Promise.all; the failure would only show in
 * production, as pool-queue timeouts (POOL_CONNECTION_TIMEOUT_MS) on a busy day. So pin the call itself:
 * the spy records (limit, number of thunks) and stops the function there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FANOUT_MAX, POOL_MAX, fanoutMax } from '../src/pool-options.js';

const calls: { limit: number; count: number }[] = [];
const STOP = new Error('stop after allBounded');

vi.mock('../src/db.js', () => ({ db: {} }));
vi.mock('../src/bounded.js', () => ({
  allBounded: (limit: number, thunks: readonly unknown[]) => {
    calls.push({ limit, count: thunks.length });
    return Promise.reject(STOP);
  },
}));

describe('observability fan-outs are bounded', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('getStatus runs its 6 reads through allBounded(FANOUT_MAX)', async () => {
    const { getStatus } = await import('../src/observability.js');
    await expect(getStatus()).rejects.toBe(STOP);
    expect(calls).toEqual([{ limit: FANOUT_MAX, count: 6 }]);
  });

  it('getHealth runs its 10 reads through allBounded(FANOUT_MAX)', async () => {
    const { getHealth } = await import('../src/observability.js');
    await expect(getHealth()).rejects.toBe(STOP);
    expect(calls).toEqual([{ limit: FANOUT_MAX, count: 10 }]);
  });

  it('a fan-out leaves at least one pool connection free, and still runs', () => {
    expect(FANOUT_MAX).toBe(fanoutMax(POOL_MAX));
    // One below the pool, floored at 1: a pool of one still fans out
    // (allBounded rejects a limit below 1).
    expect([fanoutMax(1), fanoutMax(2), fanoutMax(3), fanoutMax(35)]).toEqual([1, 1, 2, 34]);
  });
});
