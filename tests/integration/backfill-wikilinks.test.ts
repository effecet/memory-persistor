/**
 * scripts/backfill-wikilink-edges.ts: dry run writes nothing, a real run is
 * idempotent, and a run that would delete refuses without --allow-delete.
 * Counts are deltas, since the test DB holds other files' leftovers.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { runBackfill } from '../../scripts/backfill-wikilink-edges.js';
import { insertTestRelation, getOutgoingRelations, trackedMemories } from './helpers.js';

const P = 'zz-wl-backfill ';
const t = trackedMemories(P);
const mem = t.mem;

async function linkedFrom(id: string): Promise<number> {
  return (await getOutgoingRelations(id)).filter((e) => e.provenance === 'linked').length;
}

afterEach(t.cleanup);

describe('backfill-wikilink-edges', () => {
  it('a dry run writes nothing; the real run then makes exactly what it reported', async () => {
    // Settle anything other files left behind, so deltas below are ours alone.
    await runBackfill({ allowDelete: true });
    await mem('B');
    await mem('C');
    const a = await mem('A', `[[${P}B]] and [[${P}C]] and [[${P}nobody]]`);

    const dry = await runBackfill({ dryRun: true });
    expect(dry.created).toBe(2);
    expect(dry.unresolved).toBeGreaterThanOrEqual(1);
    expect(await linkedFrom(a.id)).toBe(0);

    const real = await runBackfill();
    expect(real.created).toBe(2);
    expect(await linkedFrom(a.id)).toBe(2);

    const again = await runBackfill();
    expect(again).toMatchObject({ created: 0, upgraded: 0, deleted: 0 });
  });

  it('refuses a run that would delete, unless allowDelete', async () => {
    await runBackfill({ allowDelete: true });
    const b = await mem('B stale');
    const a = await mem('A stale', 'no links any more');
    await insertTestRelation(a.id, b.id, 'related_to', 1.0, 'linked');

    await expect(runBackfill()).rejects.toThrow(/would delete 1 linked edge/);
    expect(await linkedFrom(a.id)).toBe(1);

    expect(await runBackfill({ allowDelete: true })).toMatchObject({ deleted: 1 });
    expect(await linkedFrom(a.id)).toBe(0);
  });
});
