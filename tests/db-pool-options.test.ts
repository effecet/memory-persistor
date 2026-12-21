/**
 * The pg Pool limits that keep every connecting process under Supavisor's
 * session-mode cap.
 *
 * In session mode (pooler port 5432) every client connection holds a real
 * backend, and the pooler admits at most "pool size" clients per role+database
 * across ALL machines. pg's default `max` of 10 per MCP process would exhaust
 * that with a handful of sessions. See src/pool-options.ts.
 *
 * Like tests/db-search-path.test.ts, the wiring check mocks `pg` and reads the
 * real Pool constructor argument: a source-text check survives the line being
 * commented out.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { POOL_OPTIONS } from '../src/pool-options.js';
import { SEARCH_PATH_OPTIONS } from '../src/search-path.js';

const poolArgs: Record<string, unknown>[] = [];
const poolListeners: Record<string, ((...args: unknown[]) => void)[]> = {};

vi.mock('pg', () => {
  class FakePool {
    constructor(opts: Record<string, unknown>) {
      poolArgs.push(opts);
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      (poolListeners[event] ??= []).push(fn);
      return this;
    }
    query() {
      return Promise.resolve({ rows: [] });
    }
    end() {
      return Promise.resolve();
    }
  }
  return { default: { Pool: FakePool }, Pool: FakePool };
});

/** Point db.ts's dotenv at a throwaway .env with a fake remote URL. */
function withFakeRemoteUrl(): () => void {
  const prev = process.env.DOTENV_CONFIG_PATH;
  const file = join(mkdtempSync(join(tmpdir(), 'po-')), 'probe.env');
  writeFileSync(file, 'DATABASE_URL=postgresql://u:not-a-secret@pooler.example.invalid:5432/postgres\n');
  process.env.DOTENV_CONFIG_PATH = file;
  return () => {
    if (prev === undefined) delete process.env.DOTENV_CONFIG_PATH;
    else process.env.DOTENV_CONFIG_PATH = prev;
  };
}

describe('pool limits', () => {
  it('match the spec', () => {
    expect(POOL_OPTIONS).toEqual({ max: 3, idleTimeoutMillis: 2000, connectionTimeoutMillis: 5000 });
  });
});

describe('src/db.ts wiring (real Pool arguments)', () => {
  beforeEach(() => {
    poolArgs.length = 0;
    vi.resetModules();
  });

  it('passes the limits to its Pool and keeps the search_path pin', async () => {
    const restore = withFakeRemoteUrl();
    try {
      await import('../src/db.js');
      expect(poolArgs.length).toBeGreaterThan(0);
      expect(poolArgs[0]).toMatchObject({ max: 3, idleTimeoutMillis: 2000, connectionTimeoutMillis: 5000 });
      expect(poolArgs[0].options).toBe(SEARCH_PATH_OPTIONS);
    } finally {
      restore();
    }
  });
});

describe('an idle client dropped by the pooler does not crash the process', () => {
  beforeEach(() => {
    poolArgs.length = 0;
    for (const k of Object.keys(poolListeners)) delete poolListeners[k];
    vi.resetModules();
  });

  it('db.ts listens for pool errors and reports them on stderr only', async () => {
    // pg-pool emits 'error' when an idle client dies (pooler restart, 57P01);
    // with no listener Node throws it and the MCP server exits.
    const restore = withFakeRemoteUrl();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await import('../src/db.js');
      const handlers = poolListeners.error ?? [];
      expect(handlers.length).toBe(1);
      expect(() => handlers[0](new Error('terminating connection due to administrator command'))).not.toThrow();
      expect(err).toHaveBeenCalled();
      expect(String(err.mock.calls.at(-1)?.join(' '))).toContain('terminating connection');
      expect(out).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      out.mockRestore();
      restore();
    }
  });
});

describe('pool-options.ts stays a leaf module', () => {
  // db.ts imports evaluate before its dotenv.config(); see src/search-path.ts.
  const active = (): string =>
    readFileSync(join(resolve(__dirname, '..'), 'src/pool-options.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/.*$/gm, '');

  it('reads no environment variables', () => {
    expect(active()).not.toMatch(/process\.env/);
  });

  it('imports nothing', () => {
    expect(active()).not.toMatch(/^\s*import\s/m);
  });
});
