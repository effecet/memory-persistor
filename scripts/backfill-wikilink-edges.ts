/**
 * Backfill 'linked' edges for every memory's [[wikilinks]].
 *
 * Runs the write path's own syncLinkEdges over every memory, so the backfill
 * and remember/update cannot disagree. Idempotent: a second run reports zeros.
 *
 * Delete guard: a first run should delete nothing, because no 'linked' edge
 * exists before it (so it skips the preview). Once some exist, a dry pass runs
 * first; if it would delete any edge, the real pass refuses unless
 * --allow-delete is given. Deleting is correct only
 * after bodies changed under old code (which never removes 'linked' edges).
 * The preview and the real pass are separate transactions, so a body edited
 * between them can add deletes the preview did not show; those are still
 * correct (the body owns its links), so this is accepted.
 *
 * Cost: each sync checks the prebuilt index against current names, so a memory
 * with an unresolved or ambiguous link, or one whose hit was merged or deleted
 * since the index was built, reloads the whole name index at most twice in each
 * pass (once for a miss, once more to re-resolve when a kept id is gone).
 * Cheap at the current corpus size; revisit if it grows by an order of magnitude.
 *
 * Usage:
 *   make backfill-wikilinks ARGS=--dry-run          # local Docker
 *   make backfill-wikilinks-remote ARGS=--dry-run   # Supabase
 *   ... ARGS=--allow-delete                          # permit deletes
 */
import { isMain } from './is-main.js';
import { sql } from 'drizzle-orm';
import { db, closeDb } from '../src/db.js';
import { allBounded } from '../src/bounded.js';
import { POOL_MAX } from '../src/pool-options.js';
import { loadNameIndex, syncLinkEdges, type LinkSyncResult, type NameIndex } from '../src/wikilinks.js';

/** One sync per pool connection: each holds exactly one, inside its transaction. */
const CONCURRENCY = POOL_MAX;

export type BackfillOptions = { dryRun?: boolean; allowDelete?: boolean };
export type BackfillResult = {
  memories: number;
  created: number;
  upgraded: number;
  deleted: number;
  unresolved: number;
  /** Memories whose sync threw (e.g. a deadlock); the rest still ran. */
  failed: number;
};

/** One sync per memory; a failure is counted, never aborts the others. */
async function runPass(ids: string[], index: NameIndex, dryRun: boolean): Promise<BackfillResult> {
  const results = await allBounded<(LinkSyncResult | null)[]>(
    CONCURRENCY,
    ids.map((id) => () =>
      syncLinkEdges(id, { index, dryRun }).catch((err: unknown) => {
        console.error(`[backfill] ${id}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }),
    ),
  );
  const total: BackfillResult = { memories: ids.length, created: 0, upgraded: 0, deleted: 0, unresolved: 0, failed: 0 };
  for (const r of results) {
    if (r === null) {
      total.failed++;
      continue;
    }
    total.created += r.created;
    total.upgraded += r.upgraded;
    total.deleted += r.deleted;
    total.unresolved += r.unresolved;
  }
  return total;
}

export async function runBackfill(opts: BackfillOptions = {}): Promise<BackfillResult> {
  const res = await db.execute(sql`SELECT id::text AS id FROM public.entities ORDER BY created_at, id`);
  const ids = (res.rows as { id: string }[]).map((r) => r.id);
  const index = await loadNameIndex();

  if (opts.dryRun) return runPass(ids, index, true);
  if (opts.allowDelete) return runPass(ids, index, false);
  // The preview pass only exists to catch deletes. With no 'linked' edge in
  // the table (always true on a first run) nothing can be deleted, so it is
  // skipped: it costs a full extra pass over the pooler.
  const linked = await db.execute(sql`
    SELECT EXISTS (SELECT 1 FROM public.memory_relations WHERE provenance = 'linked') AS any
  `);
  if ((linked.rows[0] as { any: boolean }).any) {
    const preview = await runPass(ids, index, true);
    if (preview.failed > 0) {
      throw new Error(
        `Refusing: ${preview.failed} memory(ies) failed the delete preview, so their deletes are unchecked. ` +
          'Re-run (the sync is idempotent), or pass --allow-delete.',
      );
    }
    if (preview.deleted > 0) {
      throw new Error(
        `Refusing: this run would delete ${preview.deleted} linked edge(s). ` +
          'Re-run with --dry-run to inspect, then --allow-delete if bodies really changed.',
      );
    }
  }
  return runPass(ids, index, false);
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const allowDelete = process.argv.includes('--allow-delete');
  const r = await runBackfill({ dryRun, allowDelete });
  console.log(
    `${dryRun ? '[dry run] ' : ''}memories ${r.memories}: created ${r.created}, upgraded ${r.upgraded}, ` +
      `deleted ${r.deleted}, unresolved links ${r.unresolved}, failed ${r.failed}`,
  );
  await closeDb();
  // Non-zero when any memory failed, so an operator run surfaces it. Re-run:
  // the sync is idempotent.
  process.exit(r.failed > 0 ? 1 : 0);
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error('Fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
