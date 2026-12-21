-- 0013 — The editorial workflow: scheduling, locks, translation state, notes, review, contributors
-- ============================================================================
-- Idempotent. Adds columns and tables; the only rows it rewrites are the posts already
-- `scheduled` (see `scheduled_by`), with the `updated_at` trigger off so their date stays.
--
--   · `scheduled_by`: who scheduled the post. The scheduler (kon schedule `publish-scheduled`)
--     publishes ONLY a `scheduled` post whose date has come AND that has it. A post scheduled
--     before this version is handed to the scheduler here (its author; `kon-blog-0013` only if a
--     row somehow has none): it goes public on its date like any other, and one whose date has already passed
--     goes public at the scheduler's first tick after the upgrade (the owner's decision,
--     2026-12-16).
--   · `translated_from_id` / `translated_from_at`: the post a translation was made from, and
--     when it was last up to date with it. A newer revision of the original = outdated.
--   · `review_state` and who asked and who answered: the review before publishing.
--   · `blog_post_locks`: who is editing a post, until when.
--   · `blog_post_notes`: the team's notes on a post (not the public comments).
--   · `blog_contributors`: accounts that may write drafts of their own without being staff.

ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS scheduled_by text;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS translated_from_id uuid;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS translated_from_at timestamptz;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS review_state varchar(20) NOT NULL DEFAULT 'none';
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS review_requested_by text;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS review_requested_at timestamptz;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS reviewed_by text;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'blog_posts_review_state_check') THEN
    ALTER TABLE blog_posts ADD CONSTRAINT blog_posts_review_state_check
      CHECK (review_state IN ('none', 'requested', 'approved', 'changes_requested'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'blog_posts_translated_from_id_fk') THEN
    ALTER TABLE blog_posts ADD CONSTRAINT blog_posts_translated_from_id_fk
      FOREIGN KEY (translated_from_id) REFERENCES blog_posts(id) ON DELETE SET NULL;
  END IF;
END $$;

-- The posts already scheduled go to the scheduler, as if their author had scheduled them.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_blog_posts_updated_at' AND tgrelid = 'blog_posts'::regclass) THEN
    ALTER TABLE blog_posts DISABLE TRIGGER update_blog_posts_updated_at;
  END IF;
END $$;

UPDATE blog_posts
   SET scheduled_by = coalesce(author_id, 'kon-blog-0013')
 WHERE status = 'scheduled'
   AND scheduled_by IS NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'update_blog_posts_updated_at' AND tgrelid = 'blog_posts'::regclass) THEN
    ALTER TABLE blog_posts ENABLE TRIGGER update_blog_posts_updated_at;
  END IF;
END $$;

-- What the scheduler reads every minute.
CREATE INDEX IF NOT EXISTS blog_posts_scheduled_idx ON blog_posts (published_at)
  WHERE status = 'scheduled';
-- The review queue.
CREATE INDEX IF NOT EXISTS blog_posts_review_idx ON blog_posts (review_state, review_requested_at)
  WHERE review_state <> 'none';

CREATE TABLE IF NOT EXISTS blog_post_locks (
  post_id uuid PRIMARY KEY REFERENCES blog_posts(id) ON DELETE CASCADE,
  held_by text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS blog_post_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id uuid NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  author_id text,
  body text NOT NULL,
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS blog_post_notes_post_idx ON blog_post_notes (post_id, created_at);

CREATE TABLE IF NOT EXISTS blog_contributors (
  user_id text PRIMARY KEY,
  added_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
