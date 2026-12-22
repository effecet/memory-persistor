/**
 * scripts/smoke-mcp-stdio.ts: the pure parts of the rollout smoke test.
 * The end-to-end run against the real server is
 * tests/integration/smoke-mcp-stdio.test.ts.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Checks,
  argValue,
  cleanup,
  gateAfter,
  maskSecrets,
  parseToolText,
  readServerEntry,
  runSmoke,
  type CallTool,
  type ToolReply,
} from '../scripts/smoke-mcp-stdio.js';

const cfgDir = mkdtempSync(join(tmpdir(), 'smoke-cfg-'));
afterAll(() => rmSync(cfgDir, { recursive: true, force: true }));
let cfgN = 0;

function configFile(content: unknown): string {
  const path = join(cfgDir, `claude-${cfgN++}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

const quiet = (): Checks => new Checks(() => {});

describe('readServerEntry', () => {
  it('returns command, args and env of a user-scope stdio entry', () => {
    const path = configFile({
      mcpServers: { mem: { type: 'stdio', command: 'node', args: ['a.js', '--x'], env: { A: '1' } } },
    });
    expect(readServerEntry(path, 'mem')).toEqual({ command: 'node', args: ['a.js', '--x'], env: { A: '1' } });
  });

  it('defaults missing args and env to empty', () => {
    const path = configFile({ mcpServers: { mem: { command: 'node' } } });
    expect(readServerEntry(path, 'mem')).toEqual({ command: 'node', args: [], env: {} });
  });

  it('names the file when it cannot be read', () => {
    expect(() => readServerEntry('/nonexistent/claude.json', 'mem')).toThrow(/cannot read \/nonexistent\/claude\.json/);
  });

  it('rejects invalid JSON', () => {
    expect(() => readServerEntry(configFile('{ not json'), 'mem')).toThrow(/not valid JSON/);
  });

  it('says where else to look when the entry is missing', () => {
    const path = configFile({ mcpServers: { other: { command: 'node' } }, projects: {} });
    expect(() => readServerEntry(path, 'mem')).toThrow(/no user-scope entry mcpServers\["mem"\].*project/);
  });

  it('rejects a non-stdio entry', () => {
    const path = configFile({ mcpServers: { mem: { type: 'http', url: 'http://localhost:1' } } });
    expect(() => readServerEntry(path, 'mem')).toThrow(/not a stdio server/);
  });

  it.each([
    ['command', { command: '${NODE}' }],
    ['args', { command: 'node', args: ['${HOME}/a.js'] }],
    ['env', { command: 'node', env: { X: '${HOME}' } }],
  ])('refuses ${VAR} expansion in %s rather than test a different config', (_where, entry) => {
    const path = configFile({ mcpServers: { mem: entry } });
    expect(() => readServerEntry(path, 'mem')).toThrow(/\$\{VAR\} expansion/);
  });

  it.each([
    ['args', { command: 'node', args: ['ok', 3] }],
    ['env', { command: 'node', env: { X: 1 } }],
  ])('rejects a non-string value in %s', (_where, entry) => {
    const path = configFile({ mcpServers: { mem: entry } });
    expect(() => readServerEntry(path, 'mem')).toThrow(/must be strings/);
  });
});

describe('parseToolText', () => {
  it('parses the first text block as a JSON object', () => {
    expect(parseToolText([{ type: 'text', text: '{"id":"x","n":1}' }])).toEqual({ id: 'x', n: 1 });
  });

  it.each([
    ['non-JSON text', [{ type: 'text', text: 'Tool mem not found' }], 'Tool mem not found'],
    ['a JSON array', [{ type: 'text', text: '[1,2]' }], '[1,2]'],
    ['a JSON scalar', [{ type: 'text', text: '42' }], '42'],
    ['no content', [], ''],
    ['not an array', undefined, ''],
  ])('returns { raw } for %s instead of throwing', (_label, content, raw) => {
    expect(parseToolText(content)).toEqual({ raw });
  });
});

describe('Checks', () => {
  it('counts checks and failures, and logs PASS/FAIL lines', () => {
    const lines: string[] = [];
    const c = new Checks((l) => lines.push(l));
    c.record('one', true);
    c.record('two', false, 'why');
    expect([c.count, c.failures]).toEqual([2, 1]);
    expect(lines).toEqual(['PASS  one', 'FAIL  two  (why)']);
  });

  it('finish() fails a run that made no checks', () => {
    const c = quiet();
    expect(c.finish()).toBe(false);
    expect(c.failures).toBe(1);
  });

  it('finish() passes a run with checks and no failures', () => {
    const c = quiet();
    c.record('one', true);
    expect(c.finish()).toBe(true);
  });

  it('finish() fails a run with any failure', () => {
    const c = quiet();
    c.record('one', true);
    c.record('two', false);
    expect(c.finish()).toBe(false);
  });
});

/** A fake server: answers each tool from `replies`, records every call. */
function fakeCall(replies: Record<string, (args: Record<string, unknown>) => ToolReply>) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const call: CallTool = async (name, args) => {
    calls.push({ name, args });
    const reply = replies[name];
    if (!reply) throw new Error(`unexpected tool ${name}`);
    return reply(args);
  };
  return { call, calls };
}

let nextId = 0;
const ok = (body: Record<string, unknown>): ToolReply => ({ isError: false, body });

describe('runSmoke', () => {
  it('keeps the merge source in `made` and records a FAIL when merge errors', async () => {
    const { call } = fakeCall({
      remember: (a) => ok({ id: `id-${nextId++}`, name: a.name, flags: [{ rule: 'unresolved-wikilink' }] }),
      recall_by_ids: () => ok({ results: [{ related: [] }] }),
      merge: () => ({ isError: true, body: { error: 'boom', errorCategory: 'internal' } }),
      update: () => ok({ flags: [] }),
      history: () => ok({ versions: [] }),
      status: () => ok({ total: 1 }),
    });
    const made: string[] = [];
    const lines: string[] = [];
    await runSmoke(call, new Checks((l) => lines.push(l)), { prefix: 'zz-t', made });
    expect(made).toHaveLength(3);
    expect(lines).toContain('FAIL  merge succeeds  (boom)');
  });

  it('stops before linking when a probe cannot be created', async () => {
    const { call, calls } = fakeCall({
      remember: () => ({ isError: true, body: { error: 'db down' } }),
    });
    const made: string[] = [];
    const checks = quiet();
    await runSmoke(call, checks, { prefix: 'zz-t', made });
    expect(made).toEqual([]);
    expect(calls.map((c) => c.name)).toEqual(['remember']);
    expect(checks.failures).toBe(1);
  });

  it.each([
    ['the source probe fails', 1],
    ['the linker probe fails', 2],
  ])('stops when %s, keeping every probe created so far in `made`', async (_label, failAt) => {
    let n = 0;
    const { call, calls } = fakeCall({
      remember: () => (n++ === failAt ? { isError: true, body: { error: 'db down' } } : ok({ id: `p${n}` })),
    });
    const made: string[] = [];
    const checks = quiet();
    await runSmoke(call, checks, { prefix: 'zz-t', made });
    expect(made).toHaveLength(failAt);
    expect(calls.every((c) => c.name === 'remember')).toBe(true);
    expect(checks.failures).toBe(1);
  });

  it('records a FAIL for a remember reply with no id, and creates no more probes', async () => {
    const { call, calls } = fakeCall({ remember: () => ok({ name: 'no id here' }) });
    const made: string[] = [];
    const checks = quiet();
    await runSmoke(call, checks, { prefix: 'zz-t', made });
    expect(made).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(checks.failures).toBe(1);
  });

  it('passes `source` to every remember probe', async () => {
    const { call, calls } = fakeCall({
      remember: (a) => ok({ id: `id-${nextId++}`, name: a.name }),
      recall_by_ids: () => ok({ results: [{ related: [] }] }),
      merge: () => ok({ sourceDeleted: true }),
      update: () => ok({}),
      history: () => ok({ versions: [] }),
      status: () => ok({ total: 1 }),
    });
    await runSmoke(call, quiet(), { prefix: 'zz-t', source: '/repo', made: [] });
    const remembers = calls.filter((c) => c.name === 'remember');
    expect(remembers).toHaveLength(3);
    for (const r of remembers) expect(r.args.source).toBe('/repo');
  });
});

describe('cleanup', () => {
  it('forgets every id and keeps going past a failed or thrown forget', async () => {
    const forgotten: string[] = [];
    const call: CallTool = async (_name, args) => {
      const id = args.id as string;
      forgotten.push(id);
      if (id === 'b') return { isError: true, body: { error: 'nope' } };
      if (id === 'c') throw new Error('transport closed');
      return { isError: false, body: { success: true } };
    };
    const checks = quiet();
    await cleanup(call, ['a', 'b', 'c', 'd'], checks);
    expect(forgotten).toEqual(['a', 'b', 'c', 'd']);
    expect([checks.count, checks.failures]).toEqual([4, 2]);
  });
});

/**
 * A fake server on which every check passes. `breaks` changes one reply so
 * that exactly one check should fail: proof that no check passes vacuously.
 */
function happyServer(breaks: Partial<Record<string, true>> = {}): CallTool {
  let n = 0;
  let recalls = 0;
  const ids: Record<string, string> = {};
  return async (name, args) => {
    switch (name) {
      case 'remember': {
        const role = String(args.name).split(' ').pop() as string;
        ids[role] = `id-${role}-${n++}`;
        const body: Record<string, unknown> = { id: ids[role] };
        if (role === 'linker') {
          body.flags = breaks.dangling ? [] : [{ rule: 'unresolved-wikilink', message: '' }];
          if (breaks.warnings) body.warnings = [{ step: 'link_sync' }];
        }
        return ok(body);
      }
      case 'recall_by_ids': {
        // Only the linker's edges are ever checked: any other id is a bug.
        if ((args.ids as string[])[0] !== ids.linker) return ok({ results: [{ related: [] }] });
        recalls++;
        const to = recalls === 1 ? ids.source : ids.target;
        const broken = (recalls === 1 && breaks.linked) || (recalls === 2 && breaks.moved) || (recalls === 3 && breaks.kept);
        // A broken check still sees an edge to the right id, of the wrong
        // type: only related_to edges count.
        return ok({ results: [{ related: [{ id: to, relation_type: broken ? 'supersedes' : 'related_to' }] }] });
      }
      case 'merge':
        return breaks.merge ? { isError: true, body: { error: 'boom' } } : ok({ sourceDeleted: true });
      case 'update':
        return ok({ flags: breaks.resync ? [] : [{ rule: 'renamed-wikilink', message: '' }] });
      case 'history':
        return ok({ versions: breaks.history ? [] : [{ mergedFrom: ids.source }] });
      case 'status':
        return ok(breaks.status ? {} : { total: 1 });
      default:
        throw new Error(`unexpected tool ${name}`);
    }
  };
}

async function failedLabels(breaks: Partial<Record<string, true>>): Promise<string[]> {
  const lines: string[] = [];
  await runSmoke(happyServer(breaks), new Checks((l) => lines.push(l)), { prefix: 'zz-t', made: [] });
  return lines.filter((l) => l.startsWith('FAIL')).map((l) => l.slice(6).split('  (')[0]);
}

describe('runSmoke: every check can fail', () => {
  it('passes every check against a healthy server', async () => {
    expect(await failedLabels({})).toEqual([]);
  });

  it.each([
    ['warnings', 'remember with links: no warnings'],
    ['dangling', 'dangling link is a flag'],
    ['linked', 'linked edge linker → source'],
    ['merge', 'merge succeeds'],
    ['moved', 'edge moved to the merge target'],
    ['resync', 're-sync resolves the merged-away name'],
    ['kept', 'edge kept after the re-sync'],
    ['history', 'history holds the mergedFrom row'],
    ['status', 'status answers'],
  ])('breaking %s fails exactly "%s"', async (brk, label) => {
    expect(await failedLabels({ [brk]: true })).toEqual([label]);
  });
});

describe('gateAfter', () => {
  it('passes every call through until stopped, then only forget', async () => {
    const seen: string[] = [];
    let stopped = false;
    const call = gateAfter(async (name) => {
      seen.push(name);
      return ok({});
    }, () => stopped);
    await call('remember', {});
    stopped = true;
    await expect(call('remember', {})).rejects.toThrow('deadline passed');
    await expect(call('merge', {})).rejects.toThrow('deadline passed');
    await call('forget', { id: 'x' });
    expect(seen).toEqual(['remember', 'forget']);
  });
});

describe('argValue', () => {
  it('returns the value after the flag, or the fallback when the flag is absent', () => {
    expect(argValue(['node', 's', '--name', 'mem'], '--name', 'dflt')).toBe('mem');
    expect(argValue(['node', 's'], '--name', 'dflt')).toBe('dflt');
  });

  it.each([
    ['at the end', ['node', 's', '--config']],
    ['followed by another flag', ['node', 's', '--config', '--name', 'mem']],
  ])('refuses a flag with no value (%s) instead of silently using the default', (_l, argv) => {
    expect(() => argValue(argv, '--config', 'dflt')).toThrow('--config needs a value');
  });
});

describe('maskSecrets', () => {
  it('masks connection-string credentials and password= values, keeping the rest', () => {
    const tail = 'connect postgresql://user:s3cret@db.example:5432/mem failed; dsn host=x password=hunter2 port=5432';
    const out = maskSecrets(tail);
    expect(out).toBe('connect postgresql://***@db.example:5432/mem failed; dsn host=x password=*** port=5432');
    expect(out).not.toContain('s3cret');
    expect(out).not.toContain('hunter2');
  });

  it.each([
    ['a raw @ in the password', 'postgresql://u:p@ss@db:5432/m', 'postgresql://***@db:5432/m'],
    ['a raw / in the password', 'postgres://u:ab/cd@db/m', 'postgres://***@db/m'],
    ['a user with no password', 'postgres://u@db/m', 'postgres://***@db/m'],
    ['PGPASSWORD=', 'PGPASSWORD=abc next', 'PGPASSWORD=*** next'],
    ['a quoted libpq value', "password='a b' host=x", 'password=*** host=x'],
    ['a JSON password', '{"password":"x","host":"h"}', '{"password":"***","host":"h"}'],
    ['a JSON password with an escaped quote', '{"password":"a\\"b@c","host":"h"}', '{"password":"***","host":"h"}'],
  ])('masks %s', (_label, input, want) => {
    expect(maskSecrets(input)).toBe(want);
  });

  it('leaves text without secrets unchanged', () => {
    expect(maskSecrets('Error: ECONNREFUSED 127.0.0.1:5432')).toBe('Error: ECONNREFUSED 127.0.0.1:5432');
  });
});
