-- 0016 — Translate posts with AI, on the site's own key
-- ============================================================================
-- Idempotent. Only adds tables: no row of `blog_posts` is read or written, and `blog_posts` gets
-- no new column (every test and loader that builds the table by hand keeps working).
--
--   · `blog_ai_settings`: one row. Which core agent identity translates (its model and key are
--     that agent's, set in the panel's Secrets) and how many model calls a day the blog may make.
--   · `blog_ai_usage`: model calls per day, counted atomically before each call.
--   · `blog_ai_jobs`: a bulk translation request (many posts × languages), run in the background
--     one item per queue job.
--   · `blog_ai_translations`: every AI translation, single or bulk: what it translated, into
--     which language, what it wrote (a new DRAFT post, or an autosave of an existing translation
--     for the editor to review), with which agent, provider, model and trace, or why it failed.
--     A draft post is "made by AI" when it is the `target_post_id` of a `draft` row here.
--
-- Nothing here publishes or overwrites a post: the AI writes drafts and autosaves only.

CREATE TABLE IF NOT EXISTS blog_ai_settings (
  id text PRIMARY KEY DEFAULT 'blog' CHECK (id = 'blog'),
  translator_agent_id text,
  daily_limit integer NOT NULL DEFAULT 200 CHECK (daily_limit BETWEEN 0 AND 100000),
  updated_by text,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS blog_ai_usage (
  day date PRIMARY KEY,
  uses integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS blog_ai_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by text,
  -- The account the new drafts are signed by (resolved when the job was asked for).
  author_id text NOT NULL,
  locales jsonb NOT NULL,
  total integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A job is finished when none of its items is queued or running (computed when read).
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS blog_ai_jobs_created_idx ON blog_ai_jobs (created_at DESC);

CREATE TABLE IF NOT EXISTS blog_ai_translations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid REFERENCES blog_ai_jobs(id) ON DELETE CASCADE,
  source_post_id uuid REFERENCES blog_posts(id) ON DELETE SET NULL,
  target_locale varchar(5) NOT NULL,
  -- `draft`: a new post in a language the group lacks. `autosave`: a fresh translation of an
  -- existing one, kept as the requester's autosave of that post (the post itself is untouched).
  kind varchar(10) NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'queued',
  target_post_id uuid REFERENCES blog_posts(id) ON DELETE SET NULL,
  -- The autosave row written (no foreign key: saving the post deletes its autosave).
  autosave_id uuid,
  error text,
  generated jsonb,
  calls integer NOT NULL DEFAULT 0,
  requested_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  CONSTRAINT blog_ai_translations_kind_check CHECK (kind IN ('draft', 'autosave')),
  CONSTRAINT blog_ai_translations_status_check
    CHECK (status IN ('queued', 'running', 'done', 'failed', 'skipped', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS blog_ai_translations_job_idx ON blog_ai_translations (job_id, created_at);
CREATE INDEX IF NOT EXISTS blog_ai_translations_source_idx ON blog_ai_translations (source_post_id, created_at DESC);
CREATE INDEX IF NOT EXISTS blog_ai_translations_target_idx ON blog_ai_translations (target_post_id, created_at DESC);
