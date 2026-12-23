-- kon-blog 2.6.0: a version of a published post that waits for a content release
-- ============================================================================
--
-- A patch day publishes several things at once: the patch notes, and the guides that change with
-- the patch. The guides are already published, so their new text cannot be saved to the post
-- (readers would see it before the patch) and cannot wait in an autosave (an autosave is one
-- writer's scratch copy, and nothing publishes it).
--
-- A third kind of row in `blog_post_revisions`:
--
--   · `pending`: the next version of the post, saved by the team and NOT shown to readers. One per
--     post: saving it again replaces it. The `blog:post` release kind applies it with the action
--     `apply-pending` (src/releases.ts), inside the release's transaction; reverting the release
--     puts the old text back and the pending version with it, so it can go out again.
--
-- `kind` is varchar(10): "pending" fits.

ALTER TABLE blog_post_revisions DROP CONSTRAINT IF EXISTS blog_post_revisions_kind_check;
ALTER TABLE blog_post_revisions
  ADD CONSTRAINT blog_post_revisions_kind_check CHECK (kind IN ('revision', 'autosave', 'pending'));

-- One pending version per post: saving it is an upsert on this index.
CREATE UNIQUE INDEX IF NOT EXISTS blog_post_revisions_pending_idx
  ON blog_post_revisions (post_id)
  WHERE kind = 'pending';
