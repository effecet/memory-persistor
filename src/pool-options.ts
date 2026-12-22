/**
 * Limits for every pg Pool that talks to the memory database.
 *
 * ⚠️ THIS MODULE MUST STAY A LEAF: no imports, and NO `process.env` reads, for
 * the same reason as `src/search-path.ts` — `src/db.ts` imports it, and ESM
 * evaluates imports before `db.ts`'s `dotenv.config()`.
 *
 * Why these numbers: the default Supabase connection is Supavisor SESSION mode
 * (pooler port 5432), where a client holds a real backend for as long as it
 * stays connected and the pooler admits at most "pool size" clients per
 * role+database across EVERY process that connects. That number is the Supabase
 * dashboard's Database → Connection pooling → Pool size. Each agent session runs
 * its own MCP server with its own Pool, so the per-process share has to be
 * small. Budget it as:
 *   machines × concurrent sessions per machine × POOL_MAX + any scripts ≤ pool size
 * and re-check the sum whenever POOL_MAX, the number of machines or the
 * dashboard value changes. Only `max` enters that worst case; the idle timeout
 * lowers average use.
 * pg's defaults (max 10, idle 10 s, no connect timeout) would hang a caller
 * forever once the cap is reached.
 *
 * Constants, not env-configurable, and the same in every mode: harmless in
 * transaction mode and on local Docker, and one value to change if the budget
 * moves.
 */

/** Connections one process may hold at once. */
export const POOL_MAX = 3;

/**
 * Hand an idle backend back to the shared cap after this long. The cost: a tool
 * call after a quieter gap opens a fresh TLS + pooler-auth connection (a few
 * hundred ms). Accepted to keep average use of the shared cap low.
 */
export const POOL_IDLE_TIMEOUT_MS = 2000;

/**
 * Give up on a connection after this long. pg-pool applies it both to opening
 * a new connection and to a caller queued for a free one (pg-pool 3.14,
 * index.js:224), so a full pooler cap surfaces as a transient error, not a hang.
 */
export const POOL_CONNECTION_TIMEOUT_MS = 5000;

/**
 * Widest fan-out one call may run through allBounded (getHealth, getStatus).
 * One below POOL_MAX so a slow fan-out (health's dedup self-join is O(n²))
 * leaves a connection free for a concurrent tool call while it is the only
 * fan-out running; otherwise that call would queue behind it and time out after
 * POOL_CONNECTION_TIMEOUT_MS. Two concurrent fan-outs can still fill the pool.
 * Floored at 1: a pool of 1 has no connection to spare, and allBounded rejects
 * a limit below 1, which would fail every health and status call.
 */
export function fanoutMax(poolMax: number): number {
  return Math.max(1, poolMax - 1);
}
export const FANOUT_MAX = fanoutMax(POOL_MAX);

/** Spread into `new Pool({...})`. */
export const POOL_OPTIONS = {
  max: POOL_MAX,
  idleTimeoutMillis: POOL_IDLE_TIMEOUT_MS,
  connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
} as const;
