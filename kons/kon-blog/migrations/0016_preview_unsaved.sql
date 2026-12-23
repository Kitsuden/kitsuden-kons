-- 0016 — A preview link can show the unsaved work of whoever made it
-- ============================================================================
-- Idempotent. Adds one column; no row is rewritten and every existing link keeps answering
-- exactly what it answered before (the saved post).
--
--   · `with_unsaved`: true = `GET /preview/:token` lays the autosave of the link's `created_by`
--     (theirs only, never another writer's) over the saved post. An editor that shows the
--     site's own page in a frame while you write asks for it, so it never has to save, and on a
--     published post saving means going live.

ALTER TABLE blog_preview_links ADD COLUMN IF NOT EXISTS with_unsaved boolean NOT NULL DEFAULT false;
