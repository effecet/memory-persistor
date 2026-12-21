/**
 * A link-sync failure after the row is written is a warning, never a failed
 * call: a failed call invites a retry, and a retried remember duplicates.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { connectHarness, parseOk, type Harness } from './mcp-harness.js';
import { cleanupMemories } from './helpers.js';

vi.mock('../../src/wikilinks.js', async (orig) => ({
  ...(await orig<typeof import('../../src/wikilinks.js')>()),
  syncLinkEdges: async () => {
    throw new Error('simulated link sync failure');
  },
}));

let h: Harness;
const created: string[] = [];

beforeAll(async () => {
  h = await connectHarness();
});
afterAll(async () => {
  await cleanupMemories(created);
  await h.close();
});

describe('link_sync failure', () => {
  it('remember succeeds with a link_sync warning', async () => {
    const res = await h.client.callTool({
      name: 'remember',
      arguments: { name: 'zz-wl-fail Alpha', type: 'fact', observations: 'see [[Anything]]', tags: [], importance: 0.5 },
    });
    expect(res.isError).toBeFalsy();
    const out = parseOk(res);
    created.push(String(out.id));
    expect(out.warnings).toEqual([expect.objectContaining({ step: 'link_sync' })]);
  });

  it('update succeeds with a link_sync warning', async () => {
    const res = await h.client.callTool({
      name: 'update',
      arguments: { id: created[0], observations: 'new body [[Anything]]' },
    });
    expect(res.isError).toBeFalsy();
    expect(parseOk(res).warnings).toEqual([expect.objectContaining({ step: 'link_sync' })]);
  });

  it('merge succeeds with a link_sync warning', async () => {
    const other = parseOk(await h.client.callTool({
      name: 'remember',
      arguments: { name: 'zz-wl-fail Bravo', type: 'fact', observations: 'other', tags: [], importance: 0.5 },
    }));
    const res = await h.client.callTool({ name: 'merge', arguments: { sourceId: String(other.id), targetId: created[0] } });
    expect(res.isError).toBeFalsy();
    expect(parseOk(res).warnings).toEqual([expect.objectContaining({ step: 'link_sync' })]);
  });
});
