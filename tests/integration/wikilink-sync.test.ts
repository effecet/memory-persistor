/**
 * syncLinkEdges: the body is the source of truth for 'linked' edges, and
 * never for any other kind.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { syncLinkEdges, loadNameIndex, type LinkSyncOptions } from '../../src/wikilinks.js';
import { LINK_FLAG_TARGET_CAP, LINK_SYNC_MAX_LINKS } from '../../src/config.js';
import { mergeMemories } from '../../src/intelligence.js';
import { testDb, insertTestRelation, getOutgoingRelations as edges, trackedMemories } from './helpers.js';

const P = 'zz-wl-sync ';
const t = trackedMemories(P);
const mem = t.mem;

/** Store `body` as the memory's observations, then sync from it (the sync reads the stored body). */
async function sync(id: string, body: string, opts?: LinkSyncOptions) {
  await testDb.execute(sql`UPDATE public.entities SET observations = ${body} WHERE id = ${id}`);
  return syncLinkEdges(id, opts);
}

async function rename(id: string, oldName: string, newName: string): Promise<void> {
  await testDb.execute(sql`INSERT INTO public.memory_versions (memory_id, name) VALUES (${id}, ${oldName})`);
  await testDb.execute(sql`UPDATE public.entities SET name = ${newName} WHERE id = ${id}`);
}

afterEach(t.cleanup);

describe('syncLinkEdges', () => {
  it('creates one linked related_to edge per distinct target', async () => {
    const b = await mem('Bravo target');
    const c = await mem('Charlie target');
    const a = await mem('Alpha source');
    const body = `see [[${P}Bravo target]] and [[zz-wl-sync-bravo-target]] and [[${P}Charlie target]]`;
    const r = await sync(a.id, body);
    expect(r).toMatchObject({ created: 2, upgraded: 0, deleted: 0, unresolved: 0, flags: [] });
    expect(await edges(a.id)).toEqual(
      [b.id, c.id].sort().map((to_id) => ({ to_id, provenance: 'linked', relation_type: 'related_to' })),
    );
  });

  it('is idempotent', async () => {
    await mem('Bravo idem');
    const a = await mem('Alpha idem');
    const body = `[[${P}Bravo idem]]`;
    await sync(a.id, body);
    expect(await sync(a.id, body)).toMatchObject({ created: 0, upgraded: 0, deleted: 0 });
    expect(await edges(a.id)).toHaveLength(1);
  });

  it('ignores self-links by current and former name, without a flag', async () => {
    const a = await mem('Alpha self');
    await rename(a.id, `${P}Alpha self`, `${P}Alpha self renamed`);
    const r = await sync(a.id, `[[${P}Alpha self]] and [[${P}Alpha self renamed]]`);
    expect(r).toMatchObject({ created: 0, flags: [] });
    expect(await edges(a.id)).toEqual([]);
  });

  it('ignores links inside code and bash tests', async () => {
    await mem('Bravo code');
    const a = await mem('Alpha code');
    const body = '```\n[[' + P + 'Bravo code]]\n```\n`[[' + P + 'Bravo code]]` and [[ -n "$X" ]]';
    expect(await sync(a.id, body)).toMatchObject({ created: 0, unresolved: 0 });
    expect(await edges(a.id)).toEqual([]);
  });

  it('deletes a linked edge when its link leaves the body, keeping the rest', async () => {
    await mem('Bravo removal');
    const c = await mem('Charlie removal');
    const a = await mem('Alpha removal');
    await sync(a.id, `[[${P}Bravo removal]] [[${P}Charlie removal]]`);
    const r = await sync(a.id, `only [[${P}Charlie removal]] now`);
    expect(r).toMatchObject({ created: 0, deleted: 1 });
    expect((await edges(a.id)).map((e) => e.to_id)).toEqual([c.id]);
  });

  it('a body with no links deletes every linked edge from it', async () => {
    await mem('Bravo none');
    const a = await mem('Alpha none');
    await sync(a.id, `[[${P}Bravo none]]`);
    expect(await sync(a.id, 'no links at all')).toMatchObject({ deleted: 1 });
    expect(await edges(a.id)).toEqual([]);
  });

  it('keeps an asserted edge when its link leaves the body, and never rewrites it', async () => {
    const b = await mem('Bravo asserted');
    const a = await mem('Alpha asserted');
    await insertTestRelation(a.id, b.id, 'related_to', 1.0, 'asserted');
    expect(await sync(a.id, `[[${P}Bravo asserted]]`)).toMatchObject({ created: 0, upgraded: 0 });
    expect(await sync(a.id, 'link gone')).toMatchObject({ deleted: 0 });
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'asserted', relation_type: 'related_to' }]);
  });

  it('keeps an inferred edge of another type untouched', async () => {
    const b = await mem('Bravo elaborates');
    const a = await mem('Alpha elaborates');
    await insertTestRelation(a.id, b.id, 'elaborates', 1.0, 'inferred');
    await sync(a.id, `[[${P}Bravo elaborates]]`);
    await sync(a.id, 'gone');
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'inferred', relation_type: 'elaborates' }]);
  });

  it('upgrades an inferred related_to edge to linked, then deletes it on removal', async () => {
    const b = await mem('Bravo upgrade');
    const a = await mem('Alpha upgrade');
    await insertTestRelation(a.id, b.id, 'related_to', 1.0, 'inferred');
    expect(await sync(a.id, `[[${P}Bravo upgrade]]`)).toMatchObject({ created: 0, upgraded: 1 });
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'linked', relation_type: 'related_to' }]);
    expect(await sync(a.id, 'gone')).toMatchObject({ deleted: 1 });
    expect(await edges(a.id)).toEqual([]);
  });

  it('an edge a later relate asserted survives the link being removed', async () => {
    const b = await mem('Bravo relate');
    const a = await mem('Alpha relate');
    await sync(a.id, `[[${P}Bravo relate]]`);
    // What `relate` does to an existing edge (mcp-tools.ts): set asserted.
    await testDb.execute(sql`UPDATE public.memory_relations SET provenance = 'asserted' WHERE from_id = ${a.id}`);
    expect(await sync(a.id, 'gone')).toMatchObject({ deleted: 0 });
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'asserted', relation_type: 'related_to' }]);
  });

  it('a renamed target still resolves through its former name and keeps the edge', async () => {
    const b = await mem('Bravo old name');
    const a = await mem('Alpha rename');
    const body = `[[${P}Bravo old name]]`;
    await sync(a.id, body);
    await rename(b.id, `${P}Bravo old name`, `${P}Bravo new name`);
    const r = await sync(a.id, body);
    expect(r).toMatchObject({ created: 0, deleted: 0 });
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'linked', relation_type: 'related_to' }]);
    expect(r.flags).toHaveLength(1);
    expect(r.flags[0].rule).toBe('renamed-wikilink');
    expect(r.flags[0].message).toContain(`${P}Bravo new name`);
  });

  it(`flags unresolved targets, listing at most ${LINK_FLAG_TARGET_CAP} then a count`, async () => {
    const a = await mem('Alpha dangling');
    const n = LINK_FLAG_TARGET_CAP + 2;
    const body = Array.from({ length: n }, (_, i) => `[[${P}missing ${i}]]`).join(' ');
    const r = await sync(a.id, body);
    expect(r.unresolved).toBe(n);
    expect(r.flags).toHaveLength(1);
    expect(r.flags[0].rule).toBe('unresolved-wikilink');
    expect(r.flags[0].message).toContain(`${P}missing 9]]`);
    expect(r.flags[0].message).not.toContain(`${P}missing 10]]`);
    expect(r.flags[0].message).toContain('and 2 more');
    expect(await edges(a.id)).toEqual([]);
  });

  it('flags a former name two memories had, and makes no edge', async () => {
    const b = await mem('Bravo amb');
    const c = await mem('Charlie amb');
    const a = await mem('Alpha amb');
    await rename(b.id, `${P}Shared old`, `${P}Bravo amb`);
    await rename(c.id, `${P}Shared old`, `${P}Charlie amb`);
    const r = await sync(a.id, `[[${P}Shared old]]`);
    expect(r.flags.map((f) => f.rule)).toEqual(['ambiguous-wikilink']);
    expect(await edges(a.id)).toEqual([]);
  });

  it('dryRun reports the counts and writes nothing', async () => {
    await mem('Bravo dry');
    const a = await mem('Alpha dry');
    expect(await sync(a.id, `[[${P}Bravo dry]]`, { dryRun: true })).toMatchObject({ created: 1 });
    expect(await edges(a.id)).toEqual([]);
  });

  it('an ambiguous link keeps the edge the body already had', async () => {
    const b = await mem('Foo dup');
    const a = await mem('Alpha dup');
    await sync(a.id, `[[${P}Foo dup]]`);
    // A second memory appears with the same name (casefold-equal).
    await mem('FOO DUP');
    const r = await sync(a.id, `[[${P}Foo dup]] still`);
    expect(r).toMatchObject({ deleted: 0, created: 0 });
    expect(r.flags.map((f) => f.rule)).toEqual(['ambiguous-wikilink']);
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'linked', relation_type: 'related_to' }]);
  });

  it('syncs from the stored body, never the one it was handed last', async () => {
    await mem('Bravo stale');
    const c = await mem('Charlie stale');
    const a = await mem('Alpha stale');
    await sync(a.id, `[[${P}Bravo stale]]`);
    await testDb.execute(sql`UPDATE public.entities SET observations = ${`[[${P}Charlie stale]]`} WHERE id = ${a.id}`);
    // Two syncs racing on one memory serialize on the row lock and both read
    // the stored body, so the end state matches it whatever the order.
    await Promise.all([syncLinkEdges(a.id), syncLinkEdges(a.id)]);
    expect(await edges(a.id)).toEqual([{ to_id: c.id, provenance: 'linked', relation_type: 'related_to' }]);
  });

  it('two memories that link each other sync concurrently without deadlocking', async () => {
    for (let round = 0; round < 5; round++) {
      const a = await mem(`Ping ${round}`, `[[${P}Pong ${round}]]`);
      const b = await mem(`Pong ${round}`, `[[${P}Ping ${round}]]`);
      const [ra, rb] = await Promise.all([syncLinkEdges(a.id), syncLinkEdges(b.id)]);
      expect([ra.created, rb.created]).toEqual([1, 1]);
    }
  });

  it('more concurrent syncs than pool connections all complete', async () => {
    await mem('Pool target');
    const srcs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => mem(`Pool src ${i}`, `[[${P}Pool target]]`)),
    );
    const results = await Promise.all(srcs.map((s) => syncLinkEdges(s.id)));
    expect(results.map((r) => r.created)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('a target deleted after the index was built is skipped, not a failure', async () => {
    const b = await mem('Bravo gone');
    const c = await mem('Charlie stays');
    const a = await mem('Alpha gone', `[[${P}Bravo gone]] [[${P}Charlie stays]]`);
    const index = await loadNameIndex();
    await testDb.execute(sql`DELETE FROM public.entities WHERE id = ${b.id}`);
    const r = await syncLinkEdges(a.id, { index });
    expect(r.created).toBe(1);
    expect(await edges(a.id)).toEqual([{ to_id: c.id, provenance: 'linked', relation_type: 'related_to' }]);
  });

  it('a stale prebuilt index never deletes an edge to a memory created after it', async () => {
    const index = await loadNameIndex();
    const n = await mem('November newer');
    const a = await mem('Alpha stale', `[[${P}November newer]]`);
    await syncLinkEdges(a.id);
    const r = await syncLinkEdges(a.id, { index });
    expect(r).toMatchObject({ created: 0, deleted: 0, unresolved: 0 });
    expect(await edges(a.id)).toEqual([{ to_id: n.id, provenance: 'linked', relation_type: 'related_to' }]);
  });

  it('a stale prebuilt index never deletes the edge a merge moved off its old hit', async () => {
    const s = await mem('Sierra merged away');
    const tg = await mem('Tango absorbs');
    const x = await mem('Xray links Sierra', `[[${P}Sierra merged away]]`);
    await syncLinkEdges(x.id);
    const index = await loadNameIndex();
    await mergeMemories(s.id, tg.id);
    expect(await edges(x.id)).toEqual([{ to_id: tg.id, provenance: 'linked', relation_type: 'related_to' }]);
    const r = await syncLinkEdges(x.id, { index });
    expect(r).toMatchObject({ created: 0, deleted: 0, unresolved: 0 });
    expect(await edges(x.id)).toEqual([{ to_id: tg.id, provenance: 'linked', relation_type: 'related_to' }]);
  });

  it('past the link cap, existing linked edges are kept', async () => {
    const b = await mem('Bravo tail');
    const a = await mem('Alpha tail');
    await sync(a.id, `[[${P}Bravo tail]]`);
    const head = Array.from({ length: LINK_SYNC_MAX_LINKS }, (_, i) => `[[${P}nothing ${i}]]`).join(' ');
    const r = await sync(a.id, `${head} [[${P}Bravo tail]]`);
    expect(r.deleted).toBe(0);
    expect(r.flags.find((f) => f.rule === 'too-many-wikilinks')?.message).toContain('no existing linked edge was removed');
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'linked', relation_type: 'related_to' }]);
  });

  it('a memory deleted before its sync syncs nothing', async () => {
    const a = await mem('Alpha deleted', 'x');
    await testDb.execute(sql`DELETE FROM public.entities WHERE id = ${a.id}`);
    expect(await syncLinkEdges(a.id)).toEqual({ created: 0, upgraded: 0, deleted: 0, unresolved: 0, flags: [] });
  });

  it(`caps distinct links at ${LINK_SYNC_MAX_LINKS} and flags the rest`, async () => {
    const a = await mem('Alpha many');
    const n = LINK_SYNC_MAX_LINKS + 2;
    const body = Array.from({ length: n }, (_, i) => `[[${P}nothing ${i}]]`).join(' ') + ` [[${P}nothing 0]]`;
    const r = await sync(a.id, body);
    expect(r.unresolved).toBe(LINK_SYNC_MAX_LINKS);
    const many = r.flags.find((f) => f.rule === 'too-many-wikilinks');
    expect(many?.message).toContain('the last 2 were ignored');
  });
});
