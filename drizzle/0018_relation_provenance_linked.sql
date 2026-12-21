-- 0018_relation_provenance_linked.sql
--
-- A third provenance value, 'linked': an edge that exists because the
-- from-memory's body holds a [[wikilink]] to the to-memory. Before this, a
-- corpus could hold many resolvable wikilinks that had no edge at all.
--
-- Why not 'asserted': a link edge is owned by the body. When the link leaves
-- the body, the server deletes the edge, and it may only ever delete edges it
-- can tell apart from those a person made with `relate`.
--
-- Rollout: apply BEFORE any machine runs the new code. It writes 'linked'
-- (which would hit this CHECK, a non-fatal `link_sync` warning) and reads
-- and writes memory_versions.merged_from (`history` and `merge` would fail on
-- the missing column). Old code keeps working against it: it never writes
-- 'linked' and reads it like any non-asserted edge. But upgrade every server
-- together: an old server's `merge` does not rank 'linked' (an asserted source
-- edge can lose to the target's 'linked' one), writes no former names (links
-- to the merged-away name stop resolving), and its `health` leaves 'linked'
-- out of the asserted/inferred split.
--
-- Idempotent. Apply to local Docker first, then to a managed instance over a
-- direct (non-pooled) connection or its SQL console; avoid DDL through the
-- pooler. Never drizzle-kit generate (hand-written migrations).

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def
  FROM pg_constraint
  WHERE conname = 'memory_relations_provenance_check'
    AND conrelid = 'public.memory_relations'::regclass;

  IF def IS NULL OR position('''linked''' IN def) = 0 THEN
    IF def IS NOT NULL THEN
      ALTER TABLE public.memory_relations
        DROP CONSTRAINT memory_relations_provenance_check;
    END IF;
    ALTER TABLE public.memory_relations
      ADD CONSTRAINT memory_relations_provenance_check
      CHECK (provenance IN ('asserted', 'linked', 'inferred'));
  END IF;
END $$;

-- `merge` writes a memory_versions row for the target carrying the absorbed
-- memory's name, so [[links]] to it keep resolving as a former name. That row
-- was never the target's own state; this column says so (history exposes it as
-- `mergedFrom`). No FK: the absorbed memory is deleted in the same transaction.
-- Nullable with no default, so adding it rewrites nothing.
ALTER TABLE public.memory_versions ADD COLUMN IF NOT EXISTS merged_from uuid;

COMMIT;
