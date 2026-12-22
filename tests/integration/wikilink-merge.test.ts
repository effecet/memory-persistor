/**
 * merge and 'linked' edges:
 * provenance only ever moves up PROVENANCE_RANK, the merged body's links are
 * synced onto the target, and a link to the merged-away memory keeps resolving.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { connectHarness, parseOk, type Harness } from './mcp-harness.js';
import { getHistory, mergeMemories } from '../../src/intelligence.js';
import { syncLinkEdges } from '../../src/wikilinks.js';
import { sql } from 'drizzle-orm';
import type { CategorizedError } from '../../src/errors.js';
import { testDb, insertTestRelation, getOutgoingRelations, trackedMemories } from './helpers.js';

const P = 'zz-wl-merge ';
let h: Harness;
const t = trackedMemories(P);
const mem = t.mem;

/** Provenance of the related_to edge(s) fromId → toId. */
async function provenance(fromId: string, toId: string): Promise<string[]> {
  return (await getOutgoingRelations(fromId))
    .filter((e) => e.to_id === toId && e.relation_type === 'related_to')
    .map((e) => e.provenance);
}

beforeAll(async () => {
  h = await connectHarness();
});
afterAll(async () => {
  await h.close();
});
afterEach(t.cleanup);

describe('merge provenance ranks', () => {
  it.each([
    ['linked', 'inferred', 'linked'],
    ['asserted', 'linked', 'asserted'],
    ['asserted', 'inferred', 'asserted'],
    ['inferred', 'linked', 'linked'],
    ['linked', 'asserted', 'asserted'],
  ] as const)("source %s over target's %s keeps %s", async (fromSource, onTarget, want) => {
    const x = await mem(`X ${fromSource}-${onTarget}`);
    const src = await mem(`S ${fromSource}-${onTarget}`);
    const tgt = await mem(`T ${fromSource}-${onTarget}`);
    await insertTestRelation(src.id, x.id, 'related_to', 1.0, fromSource);
    await insertTestRelation(tgt.id, x.id, 'related_to', 1.0, onTarget);
    await mergeMemories(src.id, tgt.id);
    expect(await provenance(tgt.id, x.id)).toEqual([want]);
  });
});

describe('merge and links', () => {
  it('syncs the merged body links onto the target', async () => {
    const x = await mem('X body link');
    const src = await mem('S body link', `see [[${P}X body link]]`);
    const tgt = await mem('T body link', 'no links');
    parseOk(await h.client.callTool({ name: 'merge', arguments: { sourceId: src.id, targetId: tgt.id } }));
    expect(await provenance(tgt.id, x.id)).toEqual(['linked']);
  });

  it("a link to the merged-away memory still resolves after the linker's next edit", async () => {
    const src = await mem('S merged away');
    const tgt = await mem('T survivor');
    const c = await mem('C linker', `see [[${P}S merged away]]`);
    await syncLinkEdges(c.id);
    expect(await provenance(c.id, src.id)).toEqual(['linked']);

    parseOk(await h.client.callTool({ name: 'merge', arguments: { sourceId: src.id, targetId: tgt.id } }));
    expect(await provenance(c.id, tgt.id)).toEqual(['linked']);

    // The linker's body still names the source. Its next edit must keep the edge.
    const res = parseOk(await h.client.callTool({
      name: 'update',
      arguments: { id: c.id, observations: `see [[${P}S merged away]] again` },
    }));
    expect(await provenance(c.id, tgt.id)).toEqual(['linked']);
    expect(res.flags).toEqual([expect.objectContaining({ rule: 'renamed-wikilink' })]);
  });

  it("history marks the absorbed memory's row with mergedFrom", async () => {
    const src = await mem('S history', 'source body');
    const tgt = await mem('T history', 'target body');
    await mergeMemories(src.id, tgt.id);
    const merged = (await getHistory(tgt.id)).filter((v) => v.mergedFrom !== null);
    expect(merged).toEqual([
      expect.objectContaining({ mergedFrom: src.id, name: `${P}S history`, observations: 'source body' }),
    ]);
  });

  it("the source's own older names also resolve to the target after merge", async () => {
    const src = await mem('S current');
    const tgt = await mem('T keeps');
    // The source was renamed once before the merge.
    await testDb.execute(sql`INSERT INTO public.memory_versions (memory_id, name) VALUES (${src.id}, ${`${P}S oldest`})`);
    const c = await mem('C old-name linker', `[[${P}S oldest]]`);
    await syncLinkEdges(c.id);
    parseOk(await h.client.callTool({ name: 'merge', arguments: { sourceId: src.id, targetId: tgt.id } }));
    await syncLinkEdges(c.id);
    expect(await provenance(c.id, tgt.id)).toEqual(['linked']);
  });

  it('merge reports a dangling link in the merged body as a flag', async () => {
    const src = await mem('S dangling', `[[${P}nobody here]]`);
    const tgt = await mem('T dangling');
    const res = parseOk(await h.client.callTool({ name: 'merge', arguments: { sourceId: src.id, targetId: tgt.id } }));
    expect(res.warnings).toBeUndefined();
    expect(res.flags).toEqual([expect.objectContaining({ rule: 'unresolved-wikilink' })]);
  });
});

describe('merge vs a concurrent link sync', () => {
  it('an edge to the source inserted by an in-flight transaction is transferred, not cascaded away', async () => {
    const src = await mem('Source inflight');
    const tgt = await mem('Target inflight');
    const a = await mem('Alpha inflight');
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let inserted!: () => void;
    const ready = new Promise<void>((r) => { inserted = r; });
    // Stands in for syncLinkEdges(a): an uncommitted 'linked' edge a → src.
    const writer = testDb.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO public.memory_relations (from_id, to_id, relation_type, provenance)
        VALUES (${a.id}, ${src.id}, 'related_to', 'linked')
      `);
      inserted();
      await held;
    });
    await ready;
    const merging = mergeMemories(src.id, tgt.id);
    // Release only once merge itself is blocked on a lock (its FOR UPDATE, or
    // without it the DELETE of the source), so the interleaving really happened.
    let waited = false;
    try {
      for (let i = 0; i < 250 && !waited; i++) {
        const w = await testDb.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND (query LIKE '%FOR UPDATE%' OR query LIKE '%DELETE FROM%entities%')
        `);
        waited = w.rows.length > 0;
        if (!waited) await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      release();
    }
    await writer;
    await merging;
    expect(waited).toBe(true);
    expect(await provenance(a.id, tgt.id)).toEqual(['linked']);
  });
});

describe('merge vs a sync of one of its own endpoints', () => {
  /**
   * Stand-in for syncLinkEdges(syncing): lock its own row as the sync does
   * (FOR NO KEY UPDATE), wait until merge is blocked on a lock, then insert
   * syncing → linked (an FK key-share lock on `linked`) and commit. A merge
   * that locked both rows FOR UPDATE in id order would deadlock here.
   */
  async function raceSync(syncing: string, linked: string, src: string, tgt: string): Promise<void> {
    let locked!: () => void;
    const ready = new Promise<void>((r) => { locked = r; });
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    const writer = testDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM public.entities WHERE id = ${syncing} FOR NO KEY UPDATE`);
      locked();
      await gate;
      await tx.execute(sql`
        INSERT INTO public.memory_relations (from_id, to_id, relation_type, provenance)
        VALUES (${syncing}, ${linked}, 'related_to', 'linked')
      `);
    });
    await ready;
    const merging = mergeMemories(src, tgt);
    let waited = false;
    try {
      for (let i = 0; i < 250 && !waited; i++) {
        const w = await testDb.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FOR %UPDATE%'
        `);
        waited = w.rows.length > 0;
        if (!waited) await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      go();
    }
    // Neither side may be aborted (40P01 deadlock_detected).
    await Promise.all([writer, merging]);
    expect(waited).toBe(true);
  }

  /** Two memories, returned as [lower id, higher id]. */
  async function pair(label: string) {
    const a = await mem(`${label} one`);
    const b = await mem(`${label} two`);
    return a.id < b.id ? [a, b] : [b, a];
  }

  it('a sync of the source that links the target does not deadlock the merge', async () => {
    // Target below source in id order: the order an id-ordered FOR UPDATE takes.
    const [tgt, src] = await pair('Deadlock src-sync');
    await raceSync(src.id, tgt.id, src.id, tgt.id);
  });

  it('a sync of the target that links the source does not deadlock the merge', async () => {
    const [src, tgt] = await pair('Deadlock tgt-sync');
    await raceSync(tgt.id, src.id, src.id, tgt.id);
    expect(await provenance(tgt.id, src.id)).toEqual([]); // the source is gone, and its edges with it
  });
});

describe('merge vs a concurrent delete of its source', () => {
  it('a source deleted while the merge waits for it fails the merge and leaves the target alone', async () => {
    const src = await mem('Source deleted midway', 'forgotten body');
    const tgt = await mem('Target deleted midway', 'target body');
    let deleted!: () => void;
    const ready = new Promise<void>((r) => { deleted = r; });
    let go!: () => void;
    const gate = new Promise<void>((r) => { go = r; });
    // Stands in for a forget(src) that wins the race for the source row: it
    // holds a lock that merge's pre-transaction reads and version snapshot pass
    // (NO KEY UPDATE does not block their key-share FK checks), then deletes
    // the row once merge is waiting for it at its FOR UPDATE.
    const forgetting = testDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM public.entities WHERE id = ${src.id} FOR NO KEY UPDATE`);
      deleted();
      await gate;
      await tx.execute(sql`DELETE FROM public.entities WHERE id = ${src.id}`);
    });
    await ready;
    const merging = mergeMemories(src.id, tgt.id);
    const outcome = merging.then(() => 'merged', (e: Error) => e.message);
    let waited = false;
    try {
      for (let i = 0; i < 250 && !waited; i++) {
        const w = await testDb.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FOR UPDATE%'
        `);
        waited = w.rows.length > 0;
        if (!waited) await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      go();
    }
    await forgetting;
    expect(waited).toBe(true);
    expect(await outcome).toContain('Memory not found');
    const [row] = (await testDb.execute(sql`SELECT observations FROM public.entities WHERE id = ${tgt.id}`)).rows as { observations: string }[];
    expect(row.observations).toBe('target body');
  });
});

/**
 * Hold a row lock on `id` from another transaction until merge is waiting for
 * it, run `then` inside that transaction, and return merge's outcome: 'merged'
 * or the error message, plus the error's category. `lockQuery` matches the
 * merge statement that waits.
 */
async function raceMerge(
  lockedId: string,
  sourceId: string,
  targetId: string,
  lockQuery: string,
  then: (tx: Parameters<Parameters<typeof testDb.transaction>[0]>[0]) => Promise<unknown>,
): Promise<{ waited: boolean; outcome: string; category?: string }> {
  let held!: () => void;
  const ready = new Promise<void>((r) => { held = r; });
  let go!: () => void;
  const gate = new Promise<void>((r) => { go = r; });
  const holder = testDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM public.entities WHERE id = ${lockedId} FOR NO KEY UPDATE`);
    held();
    await gate;
    await then(tx);
  });
  await ready;
  const outcome = mergeMemories(sourceId, targetId).then(
    () => ({ message: 'merged', category: undefined }),
    (e: Error) => ({ message: e.message, category: (e as CategorizedError).category }),
  );
  let waited = false;
  try {
    for (let i = 0; i < 250 && !waited; i++) {
      const w = await testDb.execute(sql`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND query LIKE ${lockQuery}
      `);
      waited = w.rows.length > 0;
      if (!waited) await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    go();
  }
  await holder;
  const o = await outcome;
  return { waited, outcome: o.message, category: o.category };
}

describe('merge vs a concurrent delete of its target', () => {
  it('a target deleted while the merge waits for it fails the merge and keeps the source', async () => {
    const src = await mem('Source of a vanished target', 'source body');
    const tgt = await mem('Target deleted under merge', 'target body');
    const r = await raceMerge(tgt.id, src.id, tgt.id, '%FOR NO KEY UPDATE%', (tx) =>
      tx.execute(sql`DELETE FROM public.entities WHERE id = ${tgt.id}`));
    expect(r.waited).toBe(true);
    expect(r.outcome).toContain('Memory not found');
    expect(r.outcome).toContain(tgt.id);
    expect(r.category).toBe('validation');
    const rows = (await testDb.execute(sql`SELECT observations FROM public.entities WHERE id = ${src.id}`)).rows as { observations: string }[];
    expect(rows).toEqual([{ observations: 'source body' }]);
  });
});

describe('merge vs a concurrent edit of its target', () => {
  it('a target body changed while the merge waits fails the merge as retryable, keeping both', async () => {
    const src = await mem('Source beside an edit', 'source body');
    const tgt = await mem('Target edited under merge', 'old target body');
    const r = await raceMerge(tgt.id, src.id, tgt.id, '%FOR NO KEY UPDATE%', (tx) =>
      tx.execute(sql`UPDATE public.entities SET observations = 'edited concurrently' WHERE id = ${tgt.id}`));
    expect(r.waited).toBe(true);
    expect(r.outcome).toContain('changed while the merge ran');
    expect(r.outcome).toContain(tgt.id);
    expect(r.category).toBe('transient');
    // Nothing was merged, but the pre-merge snapshot stays (it is written
    // before the transaction): one row, and no mergedFrom row.
    expect((await getHistory(tgt.id)).map((v) => v.mergedFrom)).toEqual([null]);
    expect((await getHistory(src.id)).map((v) => v.mergedFrom)).toEqual([null]);
    const rows = (await testDb.execute(sql`
      SELECT id, observations FROM public.entities WHERE id IN (${src.id}, ${tgt.id}) ORDER BY observations
    `)).rows as { id: string; observations: string }[];
    expect(rows).toEqual([
      { id: tgt.id, observations: 'edited concurrently' },
      { id: src.id, observations: 'source body' },
    ]);
  });
});

describe('merge vs other concurrent edits', () => {
  it('a source body changed while the merge waits fails as transient, naming the source', async () => {
    const src = await mem('Source edited under merge', 'old source body');
    const tgt = await mem('Target beside a source edit', 'target body');
    const r = await raceMerge(src.id, src.id, tgt.id, '%FOR UPDATE%', (tx) =>
      tx.execute(sql`UPDATE public.entities SET observations = 'new source body' WHERE id = ${src.id}`));
    expect(r.waited).toBe(true);
    expect(r.outcome).toContain(`changed while the merge ran: ${src.id}`);
    expect(r.category).toBe('transient');
    const rows = (await testDb.execute(sql`SELECT observations FROM public.entities WHERE id = ${tgt.id}`)).rows as { observations: string }[];
    expect(rows).toEqual([{ observations: 'target body' }]);
  });

  it.each([
    ['tags', sql`tags = ARRAY['zz-retagged']`, sql`tags::text`, '{zz-retagged}'],
    ['importance', sql`importance = 0.9`, sql`importance::text`, '0.9'],
    ['name', sql`name = name || ' renamed'`, sql`right(name, 8)`, ' renamed'],
  ] as const)('a %s-only edit of the target while the merge waits fails as transient and keeps it', async (_field, set, read, want) => {
    const src = await mem('Source beside a field edit', 'source body');
    const tgt = await mem('Target field-edited under merge', 'target body');
    const r = await raceMerge(tgt.id, src.id, tgt.id, '%FOR NO KEY UPDATE%', (tx) =>
      tx.execute(sql`UPDATE public.entities SET ${set} WHERE id = ${tgt.id}`));
    expect(r.waited).toBe(true);
    expect(r.category).toBe('transient');
    const rows = (await testDb.execute(sql`SELECT ${read} AS v, observations FROM public.entities WHERE id = ${tgt.id}`)).rows as { v: string; observations: string }[];
    expect(rows).toEqual([{ v: want, observations: 'target body' }]);
  });
});
