-- kon-academy-lms 1.4.0: community — completed modules, questions per topic, an opt-in ranking
--
--   · module_progress: unused until now. It records each module a learner completed, so the kon
--     can say "module completed" once (event academy-lms:module.completed, which badges listen to).
--     It has no user column: its rows are visible exactly when their course_progress row is.
--   · topic_posts: questions about a topic and their answers (one level). Learners of the course
--     read and write them; the academy's team moderates.
--   · academy_community_settings: questions on or off (on), ranking on or off (OFF).
--   · ranking_entries: who chose to appear in the ranking, and under what name. Nobody appears
--     without choosing to.

-- ── module_progress ──────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS module_progress_once
  ON module_progress (course_progress_id, module_id);

ALTER TABLE module_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE module_progress FORCE ROW LEVEL SECURITY;
-- The subquery runs under course_progress's own policies: owner, academy team, system, admin.
DROP POLICY IF EXISTS module_progress_with_course_progress ON module_progress;
CREATE POLICY module_progress_with_course_progress ON module_progress AS PERMISSIVE FOR ALL
  USING (EXISTS (SELECT 1 FROM course_progress cp WHERE cp.id = module_progress.course_progress_id))
  WITH CHECK (EXISTS (SELECT 1 FROM course_progress cp WHERE cp.id = module_progress.course_progress_id));

-- ── topic_posts ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS topic_posts (
  id text PRIMARY KEY,
  topic_id text NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  -- NULL for a question; the question for an answer (one level only, checked by the route).
  parent_id text REFERENCES topic_posts(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  -- A copy of the author's display name when they wrote it (the core owns accounts).
  author_name text,
  -- Whether the author was on the academy's team (administrator or supervisor) when writing.
  by_team boolean NOT NULL DEFAULT false,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  status text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
  accepted boolean NOT NULL DEFAULT false,
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS topic_posts_topic ON topic_posts (topic_id, created_at);
CREATE INDEX IF NOT EXISTS topic_posts_parent ON topic_posts (parent_id);
CREATE INDEX IF NOT EXISTS topic_posts_user ON topic_posts (user_id, created_at);

ALTER TABLE topic_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE topic_posts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS topic_posts_system ON topic_posts;
CREATE POLICY topic_posts_system ON topic_posts AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
-- Learners of a course read its posts: the route checks the course, the row is readable to anyone
-- signed in (a hidden post's text never leaves the route for a learner).
DROP POLICY IF EXISTS topic_posts_signed_in_reads ON topic_posts;
CREATE POLICY topic_posts_signed_in_reads ON topic_posts AS PERMISSIVE FOR SELECT
  USING (COALESCE(current_setting('app.current_user_id', true), '') <> '');
DROP POLICY IF EXISTS topic_posts_owner_writes ON topic_posts;
CREATE POLICY topic_posts_owner_writes ON topic_posts AS PERMISSIVE FOR INSERT
  WITH CHECK (user_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS topic_posts_owner_edits ON topic_posts;
CREATE POLICY topic_posts_owner_edits ON topic_posts AS PERMISSIVE FOR UPDATE
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS topic_posts_owner_deletes ON topic_posts;
CREATE POLICY topic_posts_owner_deletes ON topic_posts AS PERMISSIVE FOR DELETE
  USING (user_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS topic_posts_academy_team ON topic_posts;
CREATE POLICY topic_posts_academy_team ON topic_posts AS PERMISSIVE FOR ALL
  USING (academy_administers() OR academy_supervises_user(user_id) OR academy_agent_manages())
  WITH CHECK (academy_administers() OR academy_supervises_user(user_id) OR academy_agent_manages());

-- ── academy_community_settings ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS academy_community_settings (
  id text PRIMARY KEY DEFAULT 'academy' CHECK (id = 'academy'),
  questions_enabled boolean NOT NULL DEFAULT true,
  ranking_enabled boolean NOT NULL DEFAULT false,
  updated_by text,
  updated_at timestamp DEFAULT now()
);
ALTER TABLE academy_community_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_community_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_community_settings_system ON academy_community_settings;
CREATE POLICY academy_community_settings_system ON academy_community_settings AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_community_settings_administer ON academy_community_settings;
CREATE POLICY academy_community_settings_administer ON academy_community_settings AS PERMISSIVE FOR ALL
  USING (academy_administers() OR academy_agent_administers())
  WITH CHECK (academy_administers() OR academy_agent_administers());

-- ── ranking_entries ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ranking_entries (
  user_id text PRIMARY KEY,
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40),
  joined_at timestamp DEFAULT now()
);
ALTER TABLE ranking_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ranking_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ranking_entries_system ON ranking_entries;
CREATE POLICY ranking_entries_system ON ranking_entries AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS ranking_entries_owner ON ranking_entries;
CREATE POLICY ranking_entries_owner ON ranking_entries AS PERMISSIVE FOR ALL
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));
