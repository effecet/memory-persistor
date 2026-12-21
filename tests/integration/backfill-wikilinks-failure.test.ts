/**
 * The backfill's delete guard must not pass a memory it could not check:
 * when a memory's dry-run sync throws, its deletes are unknown, so the real
 * pass refuses instead of running unchecked.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { insertTestRelation, trackedMemories } from './helpers.js';

vi.mock('../../src/wikilinks.js', async (orig) => {
  const real = await orig<typeof import('../../src/wikilinks.js')>();
  return {
    ...real,
    syncLinkEdges: async (id: string, opts: { dryRun?: boolean } = {}) => {
      if (opts.dryRun) throw new Error('simulated preview failure');
      return real.syncLinkEdges(id, opts);
    },
  };
});

const { runBackfill } = await import('../../scripts/backfill-wikilink-edges.js');
const t = trackedMemories('zz-wl-bf-fail ');
afterEach(t.cleanup);

describe('backfill delete guard with failing previews', () => {
  it('counts failures in a dry run instead of aborting', async () => {
    await t.mem('A');
    const r = await runBackfill({ dryRun: true });
    expect(r.failed).toBe(r.memories);
  });

  it('refuses the real pass when the preview could not check every memory', async () => {
    const a = await t.mem('A2');
    const b = await t.mem('B2');
    // An existing linked edge makes the preview run at all.
    await insertTestRelation(a.id, b.id, 'related_to', 1.0, 'linked');
    await expect(runBackfill()).rejects.toThrow(/failed the delete preview/);
  });
});
