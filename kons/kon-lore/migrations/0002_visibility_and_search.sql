-- 0002 — Lore: team-only rows, drafts and search in an entity's text
--
-- `visibility` says who reads a row: 'public' (everyone, as before) or 'team' (the team only: a
-- secret, a game master's note). An entity can also be a draft: not finished, so the team only,
-- whatever its visibility. Rows that exist keep reading as they did: public, not drafts.
--
-- The rule is applied by the routes, not by row security: these are editorial tables that the
-- team writes, like kon-wiki's. A relation or an event that is public still hides from the public
-- the entities that are not (see lore.routes.ts).
--
-- Idempotent: every statement can run twice.

ALTER TABLE lore_entities
  ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'team'));
ALTER TABLE lore_entities
  ADD COLUMN IF NOT EXISTS is_draft BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE lore_relations
  ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'team'));
ALTER TABLE lore_events
  ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'team'));

-- Words of the name, the summary and the aliases (characters have them in `fields`). 'simple':
-- no language is assumed, a world is written in any. The expression is the one list-entities
-- searches with (lore.routes.ts → SEARCH_TEXT): keep the two the same or the index is not used.
CREATE INDEX IF NOT EXISTS lore_entities_search_idx ON lore_entities
  USING GIN (to_tsvector('simple', name || ' ' || summary || ' ' || coalesce(fields ->> 'aliases', '')));
