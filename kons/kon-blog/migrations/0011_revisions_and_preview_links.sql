-- kon-blog: a post's history on the server, and links to preview a draft
-- ============================================================================
--
-- Until now a post's history lived in the BROWSER that wrote it (the editor's local draft):
-- another device, another person or a cleared profile had nothing to go back to, and the update
-- overwrote the row with no trace.
--
-- `blog_post_revisions` holds two kinds of row:
--
--   · `revision`: what the post's editorial fields were after a save, and who saved. The list is
--     the post's history; restoring one is an ordinary update (which writes a new revision).
--   · `autosave`: work in progress that has NOT been saved to the post. One per post and writer,
--     replaced on every autosave, deleted when that writer saves. It never changes what readers
--     see, which is why a published post can be autosaved.
--
-- `saved_by` is text and has no foreign key: it is an account id or an agent id, and a revision
-- must outlive the account that wrote it.

CREATE TABLE IF NOT EXISTS blog_post_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  kind varchar(10) NOT NULL DEFAULT 'revision',
  saved_by text,
  snapshot jsonb NOT NULL,
  -- The post's `updated_at` this row belongs to (a revision) or started from (an autosave).
  post_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT blog_post_revisions_kind_check CHECK (kind IN ('revision', 'autosave'))
);

-- The history of a post, newest first.
CREATE INDEX IF NOT EXISTS blog_post_revisions_post_idx
  ON blog_post_revisions (post_id, created_at DESC);

-- One autosave per post and writer: the autosave is an upsert on this index.
CREATE UNIQUE INDEX IF NOT EXISTS blog_post_revisions_autosave_idx
  ON blog_post_revisions (post_id, saved_by)
  WHERE kind = 'autosave';

-- A link that shows ONE unpublished post to whoever holds it, until it expires or is revoked.
-- Only the SHA-256 of the token is stored: a copy of this table opens nothing.
CREATE TABLE IF NOT EXISTS blog_preview_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  created_by text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One live link per post: making a new one replaces (and so revokes) the old one.
CREATE UNIQUE INDEX IF NOT EXISTS blog_preview_links_post_idx ON blog_preview_links (post_id);
CREATE UNIQUE INDEX IF NOT EXISTS blog_preview_links_token_idx ON blog_preview_links (token_hash);
