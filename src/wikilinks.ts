/**
 * [[wikilinks]] in memory bodies, kept as graph edges with provenance 'linked'.
 *
 * The body owns these edges: a link in the body means an edge from that memory
 * to the one it names, and a link removed from the body removes its edge — but
 * only a 'linked' one, never an edge someone asserted with `relate`.
 *
 * The resolver (NameIndex) is pinned by tests/fixtures/wikilinks.json, a
 * language-neutral fixture: a second implementation (e.g. a link auditor over
 * the markdown mirror) can assert the same file to stay in step. Two behaviours
 * matter specifically to the write path: former names (from memory_versions) resolve, so renaming a target does
 * not make the next edit of a linking memory drop its edge; and a key shared by
 * two memories resolves to neither, instead of depending on load order.
 */
import { sql } from 'drizzle-orm';
import { db } from './db.js';
import { LINK_FLAG_TARGET_CAP, LINK_SYNC_MAX_LINKS } from './config.js';
import { provenanceRankSql } from './provenance.js';
import type { ClaimFlag } from './claim-contract.js';

// ── Extraction ─────────────────────────────────────────────────────────────

const LINK_RE = /\[\[([^[\]\n]+?)\]\]/g;
// Code is not prose: `[[ -n "$X" ]]` in a shell snippet is a bash test.
const CODE_RE = /```[\s\S]*?```|`[^`\n]*`/g;

/**
 * Raw link targets in a body's prose, in order, duplicates kept. `|` is NOT
 * split here: a memory name can contain it, so NameIndex tries the whole text
 * first. A target starting with `-` or `$` is a bash test outside backticks.
 */
export function extractLinks(body: string): string[] {
  const prose = body.replace(CODE_RE, ' ');
  const out: string[] = [];
  for (const m of prose.matchAll(LINK_RE)) {
    const t = m[1].trim();
    if (t && t[0] !== '-' && t[0] !== '$') out.push(t);
  }
  return out;
}

// ── Normalisation ──────────────────────────────────────────────────────────

/**
 * Python's str.casefold() closely enough for memory names: lower-case, then
 * the full-case-folding expansions lower() does not do. ß → ss is the one the
 * corpus can plausibly contain; the fixture pins it.
 */
export function casefold(s: string): string {
  return s.toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ');
}

// Casefolds (ß → ss) where file-sync's filename slug only lower-cases, so a
// link copied from the filename of a memory whose name contains ß or ς may not
// resolve; the current name or a casefolded slug does. A rare, known gap.
export function linkSlug(s: string): string {
  return casefold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Filename stems are `<type>_<slug>` — underscore only, so a real word such as
// "fact-checking" is never stripped.
const TYPE_PREFIX_RE = /^(?:user|feedback|project|reference|decision|fact|pattern)_/i;
const SLUG_SHAPED_RE = /^[a-z0-9_-]+$/i;
// file-sync cut filenames at 60 (older versions) or 120 chars; a cut can end
// on "-", which linkSlug strips, hence 59/119. Only a slug-shaped link of
// exactly these lengths may resolve as a unique prefix.
const SLUG_CUT_LENGTHS = new Set([59, 60, 119, 120]);

// ── Resolution ─────────────────────────────────────────────────────────────

export type NameEntry = { id: string; name: string; former?: boolean };

export type Resolution =
  | { kind: 'hit'; id: string; via: 'current' | 'former'; currentName: string }
  /** `ids`: every memory the link could mean. syncLinkEdges keeps their edges. */
  | { kind: 'ambiguous'; ids: string[] }
  | { kind: 'none' };

/** One memory's id, or the ids of every memory that shares the key. */
type Slot = string | Set<string>;

class KeyMap {
  readonly exact = new Map<string, Slot>();
  readonly slugs = new Map<string, Slot>();

  add(id: string, name: string): void {
    put(this.exact, casefold(name), id);
    const s = linkSlug(name);
    if (s) put(this.slugs, s, id);
  }
}

function put(m: Map<string, Slot>, key: string, id: string): void {
  const prev = m.get(key);
  if (prev === undefined) m.set(key, id);
  else if (typeof prev === 'string') {
    if (prev !== id) m.set(key, new Set([prev, id]));
  } else prev.add(id);
}

type Lookup = { kind: 'hit'; id: string } | { kind: 'ambiguous'; ids: string[] } | { kind: 'none' };

function slot(v: Slot | undefined): Lookup | null {
  if (v === undefined) return null;
  return typeof v === 'string' ? { kind: 'hit', id: v } : { kind: 'ambiguous', ids: [...v] };
}

/**
 * Resolves a link target the way a reader would: exact name (case-blind), the
 * name's slug (links copied from filenames), the slug minus a `type_` prefix,
 * or — for a slug-shaped link of a cut length only — a unique slug prefix.
 * Current names are tried before former ones, in full, so a current name
 * always beats a former name of a different memory.
 */
export class NameIndex {
  private readonly current = new KeyMap();
  private readonly former = new KeyMap();
  private readonly names = new Map<string, string>();

  constructor(entries: readonly NameEntry[]) {
    for (const e of entries) {
      (e.former ? this.former : this.current).add(e.id, e.name);
      if (!e.former) this.names.set(e.id, e.name);
    }
  }

  resolve(target: string): Resolution {
    let r = this.resolveFull(target);
    if (r.kind === 'none' && target.includes('|')) {
      // [[target|alias]]
      r = this.resolveFull(target.split('|', 1)[0].trim());
    }
    return r;
  }

  private resolveFull(target: string): Resolution {
    for (const [keys, via] of [[this.current, 'current'], [this.former, 'former']] as const) {
      const hit = lookup(keys, target);
      if (hit.kind === 'ambiguous') return hit;
      if (hit.kind === 'hit') {
        return { kind: 'hit', id: hit.id, via, currentName: this.names.get(hit.id) ?? '' };
      }
    }
    return { kind: 'none' };
  }
}

function lookup(keys: KeyMap, target: string): Lookup {
  const exact = slot(keys.exact.get(casefold(target)));
  if (exact) return exact;
  for (const cand of [target, target.replace(TYPE_PREFIX_RE, '')]) {
    const s = linkSlug(cand);
    if (!s) continue;
    const bySlug = slot(keys.slugs.get(s));
    if (bySlug) return bySlug;
    if (SLUG_SHAPED_RE.test(cand) && SLUG_CUT_LENGTHS.has(s.length)) {
      // A truncated filename: it resolves only when ONE slug extends it.
      // Several extending slugs resolve to nothing: ambiguity is not a guess.
      const hits: Slot[] = [];
      for (const [k, v] of keys.slugs) if (k.startsWith(s)) hits.push(v);
      if (hits.length === 1) return slot(hits[0]) ?? { kind: 'none' };
    }
  }
  return { kind: 'none' };
}

// ── Sync: the body's links become 'linked' edges ───────────────────────────

export type LinkFlagRule =
  | 'unresolved-wikilink'
  | 'renamed-wikilink'
  | 'ambiguous-wikilink'
  | 'too-many-wikilinks';
export type LinkFlag = { rule: LinkFlagRule; message: string };
/** Every `flags` entry a write tool can return. */
export type ToolFlag = ClaimFlag | LinkFlag;

export type LinkSyncResult = {
  /** New 'linked' edges written. */
  created: number;
  /** Weaker edges (today: 'inferred') promoted to 'linked'. */
  upgraded: number;
  /** 'linked' edges removed because their link left the body. */
  deleted: number;
  /** Distinct link targets that matched no memory. */
  unresolved: number;
  flags: LinkFlag[];
};

export type LinkSyncOptions = {
  /**
   * A prebuilt index (the backfill builds one for the whole run). It may be
   * stale: a link it cannot resolve to exactly one memory is re-checked
   * against a fresh index before its edge could be deleted.
   */
  index?: NameIndex;
  /** Compute the counts, then roll the transaction back. */
  dryRun?: boolean;
};

/**
 * Every memory's current name, plus each name a memory had before (from its
 * `memory_versions` snapshots, including the rows `merge` writes for the memory
 * it absorbs) where that differs from the current one.
 */
export async function loadNameIndex(exec: Pick<typeof db, 'execute'> = db): Promise<NameIndex> {
  const r = await exec.execute(sql`
    SELECT e.id::text AS id, e.name, false AS former FROM public.entities e
    UNION
    SELECT DISTINCT v.memory_id::text, v.name, true
    FROM public.memory_versions v
    JOIN public.entities e ON e.id = v.memory_id
    WHERE v.name <> e.name
  `);
  return new NameIndex(r.rows as NameEntry[]);
}

/** Already-formatted items, capped at LINK_FLAG_TARGET_CAP then "and N more". */
function listed(items: string[]): string {
  const shown = items.slice(0, LINK_FLAG_TARGET_CAP).join(', ');
  const more = items.length - LINK_FLAG_TARGET_CAP;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

const link = (t: string): string => `[[${t}]]`;

class DryRun extends Error {}

type Resolved = {
  /** Ids to hold a 'linked' edge to. */
  targets: Set<string>;
  /** Ids whose existing 'linked' edge survives: targets + every candidate of an ambiguous link. */
  keep: Set<string>;
  unresolved: Set<string>;
  ambiguous: Set<string>;
  renamed: Map<string, string>; // link text → current name
  dropped: number; // distinct link texts past LINK_SYNC_MAX_LINKS
};

async function resolveLinks(
  entityId: string,
  body: string,
  index: NameIndex | undefined,
  exec: Pick<typeof db, 'execute'>,
): Promise<Resolved> {
  const self = entityId.toLowerCase();
  const all = [...new Set(extractLinks(body))];
  const links = all.slice(0, LINK_SYNC_MAX_LINKS);
  const out: Resolved = {
    targets: new Set(), keep: new Set(), unresolved: new Set(), ambiguous: new Set(),
    renamed: new Map(), dropped: all.length - links.length,
  };
  if (links.length === 0) return out;
  // On the caller's connection: inside the sync's transaction a second pool
  // connection would be needed, and with the pool capped at 3 three concurrent
  // syncs would starve each other until the connect timeout.
  const idx = index ?? (await loadNameIndex(exec));
  // A prebuilt index predates any memory created or renamed since: re-check a
  // miss against the current names (one extra index load per sync), so a stale index cannot
  // delete an edge the body's own save just made correctly.
  let fresh: NameIndex | null = index ? null : idx;
  for (const text of links) {
    let r = idx.resolve(text);
    if (r.kind !== 'hit' && fresh !== idx) {
      fresh ??= await loadNameIndex(exec);
      r = fresh.resolve(text);
    }
    if (r.kind === 'none') out.unresolved.add(text);
    else if (r.kind === 'ambiguous') {
      // Which one the author meant is unknown, so make no new edge, but never
      // delete one this body already holds to any of them: a duplicate name
      // appearing elsewhere must not cost this memory its link.
      out.ambiguous.add(text);
      for (const id of r.ids) if (id.toLowerCase() !== self) out.keep.add(id);
    } else if (r.id.toLowerCase() !== self) {
      out.targets.add(r.id);
      out.keep.add(r.id);
      if (r.via === 'former') out.renamed.set(text, r.currentName);
    }
  }
  // A stale HIT is the other half: a memory merged or deleted since the index
  // was built still resolves to its old id, so `keep` would miss the edge the
  // merge transferred to the target and the DELETE would remove it. If any id
  // the body keeps is gone, resolve the whole body again against current names.
  // (The count and the DELETE are separate statements: a merge committing
  // between them can still cost that one edge until the next save or
  // backfill, which re-resolves the former name. Accepted: a narrow window.)
  if (index && out.keep.size > 0) {
    const ids = [...out.keep];
    const live = await exec.execute(sql`
      SELECT count(*)::int AS n FROM public.entities
      WHERE id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
    `);
    if ((live.rows[0] as { n: number }).n < ids.length) return resolveLinks(entityId, body, undefined, exec);
  }
  return out;
}

function linkFlags(r: Resolved): LinkFlag[] {
  const specs: { rule: LinkFlagRule; items: string[]; says: string; advice?: string }[] = [
    {
      rule: 'unresolved-wikilink',
      items: [...r.unresolved].map(link),
      says: 'match no memory, so no edge was made',
      advice: 'Fix the name, or create the memory and save this one again.',
    },
    {
      rule: 'ambiguous-wikilink',
      items: [...r.ambiguous].map(link),
      says: 'match more than one memory, so no new edge was made (an existing one is kept)',
      advice: 'Link by the exact current name.',
    },
    {
      rule: 'renamed-wikilink',
      items: [...r.renamed].map(([text, now]) => `${link(text)} → "${now}"`),
      says: "use a memory's former name; the edge is kept, but update the link",
    },
  ];
  const flags: LinkFlag[] = specs
    .filter((f) => f.items.length > 0)
    .map((f) => ({
      rule: f.rule,
      message: `${f.items.length} link(s) ${f.says}: ${listed(f.items)}.${f.advice ? ` ${f.advice}` : ''}`,
    }));
  if (r.dropped > 0) {
    flags.push({
      rule: 'too-many-wikilinks',
      message: `This body has more than ${LINK_SYNC_MAX_LINKS} distinct links; the last ${r.dropped} were ignored: no new edge was made for them, and no existing linked edge was removed.`,
    });
  }
  return flags;
}

/**
 * Make `entityId`'s 'linked' edges match the [[links]] in its STORED body:
 * insert an edge per resolved target, promote a weaker edge to 'linked'
 * (PROVENANCE_RANK), and delete 'linked' edges whose link is gone. 'asserted'
 * edges are never touched.
 *
 * The body is read under `SELECT … FOR NO KEY UPDATE` inside the transaction,
 * never taken from the caller: two syncs of one memory run one after the
 * other, each from the body actually stored, so the edges always end up
 * matching the latest body. NO KEY, not plain FOR UPDATE: inserting an edge
 * takes FOR KEY SHARE on the target's row (the FK check), which FOR UPDATE
 * blocks — so two memories that link each other, synced at once, deadlocked.
 * A memory deleted meanwhile syncs nothing.
 */
export async function syncLinkEdges(entityId: string, opts: LinkSyncOptions = {}): Promise<LinkSyncResult> {
  let resolved: Resolved | null = null;
  const counts = { created: 0, upgraded: 0, deleted: 0 };
  try {
    await db.transaction(async (tx) => {
      const row = await tx.execute(sql`
        SELECT COALESCE(observations, '') AS body FROM public.entities WHERE id = ${entityId} FOR NO KEY UPDATE
      `);
      if (row.rows.length === 0) return;
      const r = await resolveLinks(entityId, (row.rows[0] as { body: string }).body, opts.index, tx);
      resolved = r;
      const keep = [...r.keep];
      // Past the link cap the tail was never resolved, so which existing
      // 'linked' edges it still owns is unknown: delete none rather than
      // remove edges whose links are still in the body.
      const del = r.dropped > 0 ? { rowCount: 0 } : await tx.execute(sql`
        DELETE FROM public.memory_relations
        WHERE from_id = ${entityId}
          AND provenance = 'linked'
          ${keep.length > 0 ? sql`AND to_id NOT IN (${sql.join(keep.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``}
      `);
      counts.deleted = del.rowCount ?? 0;

      if (r.targets.size > 0) {
        // Joined against entities, so a target deleted since the index was
        // built is skipped instead of failing the whole sync on its FK. Not a
        // guarantee: a delete committing between this statement's snapshot and
        // its FK check still raises 23503, which fails this sync (a
        // `link_sync` warning; the next save or a backfill re-syncs).
        const ins = await tx.execute(sql`
          INSERT INTO public.memory_relations AS rel (from_id, to_id, relation_type, provenance)
          SELECT ${entityId}::uuid, e.id, 'related_to', 'linked'
          FROM public.entities e
          WHERE e.id IN (${sql.join([...r.targets].map((id) => sql`${id}::uuid`), sql`, `)})
          ORDER BY e.id
          ON CONFLICT (from_id, to_id, relation_type) DO UPDATE
            SET provenance = EXCLUDED.provenance
            WHERE ${provenanceRankSql(sql.raw('EXCLUDED.provenance'))} > ${provenanceRankSql(sql.raw('rel.provenance'))}
          RETURNING (xmax = 0) AS inserted
        `);
        for (const x of ins.rows as { inserted: boolean }[]) {
          if (x.inserted) counts.created++;
          else counts.upgraded++;
        }
      }
      if (opts.dryRun) throw new DryRun();
    });
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }
  const r = resolved as Resolved | null;
  return { ...counts, unresolved: r?.unresolved.size ?? 0, flags: r ? linkFlags(r) : [] };
}
