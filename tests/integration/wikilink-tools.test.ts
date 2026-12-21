/**
 * remember / update keep [[wikilink]] edges in sync, through a real MCP client
 * (the write paths).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { connectHarness, parseOk, type Harness } from './mcp-harness.js';
import { testDb, insertTestRelation, getOutgoingRelations, trackedMemories } from './helpers.js';

const P = 'zz-wl-tools ';
let h: Harness;
const t = trackedMemories(P);
const mem = (name: string, observations = 'unrelated body text about nothing in particular') => t.mem(name, observations);

/** related_to edges from `fromId`, as {to_id, provenance}. */
async function edges(fromId: string): Promise<{ to_id: string; provenance: string }[]> {
  return (await getOutgoingRelations(fromId))
    .filter((e) => e.relation_type === 'related_to')
    .map(({ to_id, provenance }) => ({ to_id, provenance }));
}

async function remember(name: string, observations: string): Promise<Record<string, unknown>> {
  const body = parseOk(await h.client.callTool({
    name: 'remember',
    arguments: { name: `${P}${name}`, type: 'fact', observations, tags: [], importance: 0.5 },
  }));
  t.track(String(body.id));
  return body;
}

async function update(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return parseOk(await h.client.callTool({ name: 'update', arguments: args }));
}

beforeAll(async () => {
  h = await connectHarness();
});
afterAll(async () => {
  await h.close();
});
afterEach(t.cleanup);

describe('remember', () => {
  it('turns links into linked edges, with no warnings', async () => {
    const b = await mem('Bravo r');
    const c = await mem('Charlie r');
    const out = await remember('Alpha r', `Depends on [[${P}Bravo r]] and [[${P}Charlie r]].`);
    expect(out.warnings).toBeUndefined();
    expect(out.flags).toBeUndefined();
    const linked = (await edges(String(out.id))).filter((e) => e.provenance === 'linked');
    expect(linked.map((e) => e.to_id).sort()).toEqual([b.id, c.id].sort());
  });

  it('reports a dangling link as a flag, never a warning, and logs no tool_warning', async () => {
    const out = await remember('Alpha dangling r', `See [[${P}does not exist]].`);
    expect(out.warnings).toBeUndefined();
    expect(out.flags).toEqual([expect.objectContaining({ rule: 'unresolved-wikilink' })]);
    const ev = await testDb.execute(sql`
      SELECT count(*)::int AS n FROM public.events
      WHERE memory_id = ${String(out.id)} AND event_type = 'tool_warning'
    `);
    expect((ev.rows[0] as { n: number }).n).toBe(0);
  });

  it('auto-relate does not add an inferred twin of a linked target', async () => {
    // A near-identical body makes the target auto-relate's top match.
    const text = 'Gradle daemon heap tuning: raise org.gradle.jvmargs to stop OOM in builds.';
    const b = await mem('Gradle daemon heap tuning', text);
    const out = await remember('Gradle daemon heap tuning again', `${text} See [[${P}Gradle daemon heap tuning]].`);
    // Every edge to the target, of ANY type: auto-relate may pick
    // elaborates/supersedes, which the (from, to, type) index would not stop.
    const r = await testDb.execute(sql`
      SELECT relation_type, provenance FROM public.memory_relations
      WHERE from_id = ${String(out.id)} AND to_id = ${b.id}
    `);
    expect(r.rows).toEqual([{ relation_type: 'related_to', provenance: 'linked' }]);
  });
});

describe('update', () => {
  it('a new body drops the edge of a removed link and keeps the rest', async () => {
    await mem('Bravo u');
    const c = await mem('Charlie u');
    const out = await remember('Alpha u', `[[${P}Bravo u]] [[${P}Charlie u]]`);
    await update({ id: out.id, observations: `only [[${P}Charlie u]] now` });
    expect((await edges(String(out.id))).filter((e) => e.provenance === 'linked').map((e) => e.to_id)).toEqual([c.id]);
  });

  it('append_observations adds an edge for a link it brings', async () => {
    const b = await mem('Bravo append');
    const out = await remember('Alpha append', 'no links yet');
    await update({ id: out.id, append_observations: `Later: [[${P}Bravo append]].` });
    expect(await edges(String(out.id))).toContainEqual({ to_id: b.id, provenance: 'linked' });
  });

  it('a tags-only update leaves linked edges alone, even when a resync would drop one', async () => {
    const b = await mem('Bravo tags');
    const out = await remember('Alpha tags', `[[${P}Bravo tags]]`);
    // Rename the target with NO version row: a resync could no longer resolve
    // the link and would delete the edge. A tags-only update must not resync.
    await testDb.execute(sql`UPDATE public.entities SET name = ${`${P}Bravo tags renamed`} WHERE id = ${b.id}`);
    for (const args of [{ tags: ['x'] }, { importance: 0.9 }, { name: `${P}Alpha tags renamed` }]) {
      const res = await update({ id: out.id, ...args });
      expect(res.warnings).toBeUndefined();
      expect(res.flags).toBeUndefined();
    }
    expect(await edges(String(out.id))).toContainEqual({ to_id: b.id, provenance: 'linked' });
  });

  it('a renamed link is reported in flags alongside the kept edge', async () => {
    const b = await mem('Bravo old');
    const out = await remember('Alpha renamed', `[[${P}Bravo old]]`);
    await update({ id: b.id, name: `${P}Bravo new` });
    const res = await update({ id: out.id, observations: `still [[${P}Bravo old]]` });
    expect(res.flags).toEqual([expect.objectContaining({ rule: 'renamed-wikilink' })]);
    expect(await edges(String(out.id))).toContainEqual({ to_id: b.id, provenance: 'linked' });
  });

  it('an asserted edge to a target whose link is removed is kept', async () => {
    const b = await mem('Bravo kept');
    const out = await remember('Alpha kept', `[[${P}Bravo kept]]`);
    parseOk(await h.client.callTool({ name: 'relate', arguments: { fromId: out.id, toId: b.id, relationType: 'related_to' } }));
    await update({ id: out.id, observations: 'link removed' });
    expect(await edges(String(out.id))).toContainEqual({ to_id: b.id, provenance: 'asserted' });
  });

  it('an existing inferred edge is upgraded by a link', async () => {
    const b = await mem('Bravo inf');
    const a = await mem('Alpha inf');
    await insertTestRelation(a.id, b.id, 'related_to', 1.0, 'inferred');
    await update({ id: a.id, observations: `[[${P}Bravo inf]]` });
    expect(await edges(a.id)).toEqual([{ to_id: b.id, provenance: 'linked' }]);
  });
});
