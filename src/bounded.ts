/**
 * `Promise.all` over thunks, with at most `limit` running at once.
 *
 * The pg Pool holds at most POOL_MAX connections and times a queued caller
 * out after POOL_CONNECTION_TIMEOUT_MS (src/pool-options.ts). A fan-out wider
 * than the pool would make its last queries wait on the first ones under that
 * clock, so wide fan-outs (getHealth, getStatus) go through here instead, at
 * FANOUT_MAX (one below POOL_MAX) so a connection stays free for other calls.
 *
 * Same contract as Promise.all: results in input order, and the first
 * rejection rejects the whole call. Unlike Promise.all, no thunk that has not
 * started yet is started after that rejection.
 */
export async function allBounded<T extends readonly unknown[]>(
  limit: number,
  thunks: { readonly [K in keyof T]: () => Promise<T[K]> },
): Promise<T> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`allBounded: limit must be a positive integer, got ${limit}`);
  }
  const list = thunks as unknown as readonly (() => Promise<unknown>)[];
  const results: unknown[] = new Array(list.length);
  let next = 0;
  let failed = false;

  async function worker(): Promise<void> {
    while (!failed && next < list.length) {
      const i = next++;
      try {
        results[i] = await list[i]();
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return results as unknown as T;
}
