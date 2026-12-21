/**
 * Edge provenance as SQL. PROVENANCE_RANK (src/config.ts) is the one ranking;
 * this turns it into a CASE so every write that can meet an existing edge
 * (merge's transfer, the wikilink upsert) compares claims the same way.
 */
import { sql, type SQL } from 'drizzle-orm';
import { PROVENANCE_RANK, type EdgeProvenance } from './config.js';

/** A provenance column's rank: a stronger claim replaces a weaker one, never the reverse. */
export function provenanceRankSql(provenance: SQL): SQL {
  const arms = (Object.entries(PROVENANCE_RANK) as [EdgeProvenance, number][])
    .map(([p, rank]) => sql`WHEN ${sql.raw(`'${p}'`)} THEN ${sql.raw(String(rank))}`);
  return sql`(CASE ${provenance} ${sql.join(arms, sql` `)} ELSE -1 END)`;
}
