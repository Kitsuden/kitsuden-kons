-- 0005 — The game's glossary, for whoever writes or translates about it
-- ============================================================================
-- Idempotent. Adds one nullable column; no row is rewritten and `updated_at` does not move.
--
-- `glossary` is a JSON array of terms of the game: character, item and place names, mechanics.
-- Each entry is { term, keep?, translations?: { <locale>: text }, note? }:
--
--   · keep: true          the term is never translated ("Rover", "Resonance Liberation").
--   · translations.<loc>  the official name in that language ("Echo" → es "Eco").
--   · note                a hint for the writer ("always capitalised").
--
-- kon-blog 2.6.0 gives a post's games' glossaries to its AI when it translates the post or helps
-- write it. At most 300 entries; NULL = no glossary.

ALTER TABLE games ADD COLUMN IF NOT EXISTS glossary jsonb;
