/**
 * The rollout smoke test's checks, run against the real server in-process.
 * scripts/smoke-mcp-stdio.ts is only run by hand at rollout time; this keeps
 * its checks in step with the tools, so a changed response shape fails here
 * and not on the next deploy.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { connectHarness, type Harness } from './mcp-harness.js';
import { getMemory, trackedMemories } from './helpers.js';
import { Checks, callToolFrom, cleanup, runSmoke, type CallTool } from '../../scripts/smoke-mcp-stdio.js';

let h: Harness;
// Safety net: deletes the probes directly if the tool-based cleanup fails.
const t = trackedMemories('zz-smoke-it');
beforeAll(async () => {
  h = await connectHarness();
});
afterAll(async () => {
  await t.cleanup();
  await h.close();
});

describe('smoke-mcp-stdio checks against the real server', () => {
  it('pass, and cleanup leaves no probe behind', async () => {
    // The script's own adapter, so the test exercises what a rollout runs.
    // `created` keeps every probe id, including the merged-away source that
    // runSmoke removes from `made`.
    const callTool = callToolFrom(h.client, 15_000);
    const created: string[] = [];
    const call: CallTool = async (name, args) => {
      const r = await callTool(name, args);
      if (name === 'remember' && typeof r.body.id === 'string') {
        created.push(r.body.id);
        t.track(r.body.id);
      }
      return r;
    };
    const lines: string[] = [];
    const checks = new Checks((l) => lines.push(l));
    const made: string[] = [];

    try {
      await runSmoke(call, checks, { prefix: 'zz-smoke-it', made });
    } finally {
      await cleanup(call, made, checks);
    }

    expect(lines.filter((l) => l.startsWith('FAIL'))).toEqual([]);
    expect(checks.finish()).toBe(true);
    expect(created).toHaveLength(3);
    for (const id of created) expect(await getMemory(id)).toBeFalsy();
  });
});
