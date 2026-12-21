-- 0004 — The game's current version, for the "written for an older patch" notice
-- ============================================================================
-- Idempotent. Adds one nullable column; no row is rewritten and `updated_at` does not move.
--
-- `current_patch` is the version the game is at now (≤ 40 characters, free text: "2.1",
-- "Season 4", "1.0.3b"), edited by whoever edits the game. kon-blog 2.4.0 stores the version a
-- post was written for (`blog_posts.game_patch`); a site compares the two and says when a guide
-- may be out of date. NULL = nobody said.

ALTER TABLE games ADD COLUMN IF NOT EXISTS current_patch varchar(40);
