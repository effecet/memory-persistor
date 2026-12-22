/**
 * Rollout smoke test: drive the memory-persistor MCP server over stdio
 * through THIS host's own launcher, exactly as Claude Code starts it.
 *
 * Integration tests import the server in-process with a test env, so they
 * cannot see what breaks a deploy: the launcher command and loader path,
 * the host's env (DOTENV_CONFIG_PATH, the real database), the spawn CWD,
 * and stdio framing. This reads the user-scope entry in ~/.claude.json ON
 * the host (no secret leaves it), spawns it, and checks link edges, merge,
 * the former-name re-sync, history and status against the real database.
 *
 * ⚠️ It writes probe memories (`zz-smoke-<date>-<rand> …`) to the database
 * the entry points at, which may be shared by several machines, and deletes
 * them at the end.
 *
 *   make smoke                                   # this host
 *   make smoke-host HOST=user@host               # another host, over SSH
 *   npx tsx scripts/smoke-mcp-stdio.ts --name memory-persistor --config ~/.claude.json
 *
 * Exit code 0 only if every check passed and at least one ran.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { isMain } from './is-main.js';
// Type-only: erased at runtime, so the script never loads src/db.ts.
import type { LinkFlagRule, ToolFlag } from '../src/wikilinks.js';

export type ToolReply = { isError: boolean; body: Record<string, unknown> };
export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolReply>;
export type ServerEntry = { command: string; args: string[]; env: Record<string, string> };

const VAR_RE = /\$\{[^}]*\}/;

/**
 * The user-scope stdio entry `mcpServers[name]` of a Claude Code config.
 * Throws a message that says what is wrong and where else to look.
 */
export function readServerEntry(configPath: string, name: string): ServerEntry {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new Error(`cannot read ${configPath}: ${(e as Error).message}`);
  }
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch (e) {
    throw new Error(`${configPath} is not valid JSON: ${(e as Error).message}`);
  }
  const servers = (config as { mcpServers?: Record<string, unknown> } | null)?.mcpServers;
  const entry = servers?.[name] as Record<string, unknown> | undefined;
  if (!entry) {
    throw new Error(
      `no user-scope entry mcpServers["${name}"] in ${configPath}; ` +
        'a local-scope server lives under projects[<path>].mcpServers and a project-scope one in .mcp.json',
    );
  }
  if ((entry.type !== undefined && entry.type !== 'stdio') || typeof entry.command !== 'string') {
    throw new Error(`mcpServers["${name}"] is not a stdio server (no command)`);
  }
  const args = entry.args ?? [];
  const env = entry.env ?? {};
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new Error(`mcpServers["${name}"].args must be strings`);
  }
  if (typeof env !== 'object' || env === null || !Object.values(env).every((v) => typeof v === 'string')) {
    throw new Error(`mcpServers["${name}"].env values must be strings`);
  }
  const strings = [entry.command, ...args, ...Object.values(env as Record<string, string>)];
  if (strings.some((s) => VAR_RE.test(s))) {
    throw new Error(
      `mcpServers["${name}"] uses \${VAR} expansion, which Claude Code applies and this script does not; ` +
        'it would test a different config; expand the variables in the entry first',
    );
  }
  return { command: entry.command, args: args as string[], env: env as Record<string, string> };
}

/** The first text block as a JSON object; anything else comes back as `{ raw }`. */
export function parseToolText(content: unknown): Record<string, unknown> {
  const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
  const text = typeof first?.text === 'string' ? first.text : '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not JSON: fall through
  }
  return { raw: text };
}

/** PASS/FAIL tally. */
export class Checks {
  #count = 0;
  #failures = 0;
  constructor(private readonly log: (line: string) => void = console.log) {}

  get count(): number {
    return this.#count;
  }

  get failures(): number {
    return this.#failures;
  }

  record(label: string, ok: boolean, detail = ''): boolean {
    this.#count++;
    if (!ok) this.#failures++;
    this.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
    return ok;
  }

  /** True only if at least one check ran and none failed. */
  finish(): boolean {
    if (this.count === 0) this.record('at least one check ran', false);
    return this.failures === 0;
  }
}

type Related = { id?: string; relation_type?: string };
const flagRules = (body: Record<string, unknown>): string[] =>
  ((body.flags as ToolFlag[] | undefined) ?? []).map((f) => f.rule);
// `satisfies` makes a renamed rule a compile error here, not a rollout surprise.
const UNRESOLVED = 'unresolved-wikilink' satisfies LinkFlagRule;
const RENAMED = 'renamed-wikilink' satisfies LinkFlagRule;
const errorOf = (r: ToolReply): string => String(r.body.error ?? r.body.raw ?? '');

async function relatedIds(call: CallTool, id: string): Promise<string[]> {
  // Full mode: summary caps related[] at 5, which a busy probe could exceed.
  // (Full mode itself degrades to summary only for rows past the response
  // cap, which these small probes never reach.)
  const r = await call('recall_by_ids', { ids: [id], output_mode: 'full' });
  const rows = (r.body.results as { related?: Related[] }[] | undefined) ?? [];
  return (rows[0]?.related ?? []).filter((e) => e.relation_type === 'related_to').map((e) => String(e.id));
}

/**
 * The checks. Every probe id is pushed to `made` the moment it exists, so
 * the caller can always clean up; a merged-away source is removed from it.
 */
export async function runSmoke(
  call: CallTool,
  checks: Checks,
  opts: { prefix: string; source?: string; made: string[] },
): Promise<void> {
  const { prefix, source, made } = opts;
  const probe = async (role: string, observations: string): Promise<{ id: string; reply: ToolReply } | null> => {
    const reply = await call('remember', {
      name: `${prefix} ${role}`,
      type: 'fact',
      observations,
      tags: ['zz-smoke'],
      importance: 0.1,
      ...(source ? { source } : {}),
    });
    const id = typeof reply.body.id === 'string' ? reply.body.id : '';
    if (id) made.push(id);
    if (!checks.record(`remember ${role} probe`, !reply.isError && id !== '', errorOf(reply))) return null;
    return { id, reply };
  };

  const target = await probe('target', 'Smoke target body.');
  if (!target) return;
  const src = await probe('source', 'Smoke source body.');
  if (!src) return;
  const linker = await probe('linker', `Links [[${prefix} source]] and [[${prefix} nowhere]].`);
  if (!linker) return;

  checks.record('remember with links: no warnings', linker.reply.body.warnings === undefined, linker.reply.body.warnings ? JSON.stringify(linker.reply.body.warnings) : '');
  checks.record('dangling link is a flag', flagRules(linker.reply.body).includes(UNRESOLVED), flagRules(linker.reply.body).join(','));
  checks.record('linked edge linker → source', (await relatedIds(call, linker.id)).includes(src.id));

  const merged = await call('merge', { sourceId: src.id, targetId: target.id });
  if (checks.record('merge succeeds', !merged.isError, errorOf(merged))) {
    made.splice(made.indexOf(src.id), 1);
  }
  checks.record('edge moved to the merge target', (await relatedIds(call, linker.id)).includes(target.id));

  const updated = await call('update', { id: linker.id, append_observations: 'Touched after merge.' });
  checks.record(
    're-sync resolves the merged-away name',
    !updated.isError && flagRules(updated.body).includes(RENAMED),
    errorOf(updated) || flagRules(updated.body).join(','),
  );
  checks.record('edge kept after the re-sync', (await relatedIds(call, linker.id)).includes(target.id));

  const history = await call('history', { id: target.id });
  const versions = (history.body.versions as { mergedFrom?: string | null }[] | undefined) ?? [];
  checks.record('history holds the mergedFrom row', !history.isError && versions.some((v) => v.mergedFrom === src.id), `${versions.length} rows`);

  const status = await call('status', {});
  checks.record('status answers', !status.isError && typeof status.body.total === 'number', errorOf(status));
}

/** Forget every probe, each in its own try; a failure never stops the loop. */
export async function cleanup(call: CallTool, made: string[], checks: Checks): Promise<void> {
  for (const id of [...made]) {
    try {
      const r = await call('forget', { id });
      checks.record(`cleanup ${id}`, !r.isError, errorOf(r));
    } catch (e) {
      checks.record(`cleanup ${id}`, false, (e as Error).message);
    }
  }
}

/**
 * Mask connection-string credentials and password=… pairs before printing
 * server output: over smoke-host it travels back to the calling terminal.
 */
export function maskSecrets(text: string): string {
  return text
    // Up to the LAST @ of the token: an unencoded password may hold @ or /.
    .replace(/(postgres(?:ql)?:\/\/)\S*@/gi, '$1***@')
    // JSON-style "password": "…"
    .replace(/("password"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"***"')
    // password=… / PGPASSWORD=… / password: …, bare or quoted
    .replace(/(password\s*[=:]\s*)('[^']*'|"[^"]*"|[^\s&,;]+)/gi, '$1***');
}

/** The CallTool the script uses: a real client, a per-request timeout, the body parsed by parseToolText. */
export function callToolFrom(client: Client, timeoutMs: number): CallTool {
  return async (name, args) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
    return { isError: Boolean(r.isError), body: parseToolText(r.content) };
  };
}

/**
 * After `isStopped()` turns true, refuse every call except `forget`, so no
 * new probe starts after the deadline while cleanup still runs.
 */
export function gateAfter(call: CallTool, isStopped: () => boolean): CallTool {
  return async (name, args) => {
    if (isStopped() && name !== 'forget') throw new Error('deadline passed');
    return call(name, args);
  };
}

/** `--flag value`; a flag given without a value is an error, never a silent default. */
export function argValue(argv: string[], flag: string, fallback: string): string {
  const i = argv.indexOf(flag);
  if (i < 0) return fallback;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
  return value;
}

const CALL_TIMEOUT_MS = 15_000; // per request; the SDK default is 60 s
// The run must finish within RUN_DEADLINE_MS. Cleanup then needs up to
// CALL_TIMEOUT_MS more per probe, plus one more for an in-flight call to
// settle: keep the total under any outer timeout.
const RUN_DEADLINE_MS = 90_000;

async function main(): Promise<boolean> {
  const checks = new Checks();
  let entry: ServerEntry;
  try {
    const name = argValue(process.argv, '--name', 'memory-persistor');
    const configPath = argValue(process.argv, '--config', `${homedir()}/.claude.json`);
    entry = readServerEntry(configPath, name);
  } catch (e) {
    checks.record('read the server entry', false, (e as Error).message);
    return checks.finish();
  }

  // cfg.env over the shell env, as Claude Code does. This replaces the SDK's
  // safe-env whitelist, so a stray exported DATABASE_URL reaches the server
  // unless the entry's env overrides it.
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args,
    env: { ...(process.env as Record<string, string>), ...entry.env },
    cwd: homedir(), // like a Claude session started outside the repo
    stderr: 'pipe', // stdout is the transport; stderr is a separate fd
  });
  // Keep a wide window and mask it BEFORE cutting to the printed 4000 chars,
  // so the cut can never fall inside a DSN whose prefix would then be gone.
  let stderrTail = '';
  transport.stderr?.on('data', (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-16000);
  });
  const client = new Client({ name: 'smoke-mcp-stdio', version: '0.0.0' });
  try {
    await client.connect(transport, { timeout: CALL_TIMEOUT_MS });
  } catch (e) {
    await new Promise((r) => setTimeout(r, 300)); // let the stderr tail arrive
    checks.record('connect', false, `${maskSecrets((e as Error).message)}\n--- server stderr ---\n${maskSecrets(stderrTail).slice(-4000)}`);
    await transport.close().catch(() => {}); // a child hung in init would keep the process alive
    return checks.finish();
  }

  let stopped = false; // after the deadline: no new calls except cleanup
  const call = gateAfter(callToolFrom(client, CALL_TIMEOUT_MS), () => stopped);

  const prefix = `zz-smoke-${new Date().toISOString().slice(0, 10)}-${randomBytes(3).toString('hex')}`;
  const made: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`smoke deadline (${RUN_DEADLINE_MS / 1000}s)`)), RUN_DEADLINE_MS);
  });
  // runSmoke always records a check before it can return, and a throw lands
  // in the catch below, so the run itself never ends with zero checks.
  const run = runSmoke(call, checks, { prefix, source: process.cwd(), made });
  try {
    await Promise.race([deadline, run]);
  } catch (e) {
    checks.record('run completed', false, (e as Error).message);
  } finally {
    clearTimeout(timer);
    stopped = true;
    // Promise.race does not cancel the run: let a call already in flight
    // settle, so a probe it creates still reaches `made`. Bounded, because
    // every later call is refused and each one times out after CALL_TIMEOUT_MS.
    await Promise.race([run.catch(() => {}), new Promise((r) => setTimeout(r, CALL_TIMEOUT_MS + 1000).unref())]);
    try {
      await cleanup(call, made, checks);
    } finally {
      await client.close().catch(() => {});
    }
  }
  if (checks.failures > 0) {
    // A create call that timed out on the client may still have committed.
    console.log(`After any FAIL that says "deadline" or "timed out", look for leftover "${prefix}" probes.`);
  }
  return checks.finish();
}

if (isMain(import.meta.url)) {
  main().then(
    (ok) => {
      console.log(ok ? 'SMOKE OK' : 'SMOKE FAILED');
      process.exitCode = ok ? 0 : 1;
    },
    (e: unknown) => {
      console.error(`SMOKE FAILED: ${(e as Error).message}`);
      process.exitCode = 1;
    },
  );
}
