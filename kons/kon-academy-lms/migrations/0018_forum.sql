-- kon-academy-lms 1.4.0: a broader forum
--
--   · A question may be about a whole course, not only a topic: topic_posts.topic_id becomes
--     optional and course_id says the course (answers carry their question's topic and course).
--   · Categories the academy's administrators keep; a question may name one. Deleting a category
--     leaves its questions without one.
--   · The same moderation, accepted answer and row security as questions per topic (0013).

CREATE TABLE IF NOT EXISTS academy_forum_categories (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  position integer NOT NULL DEFAULT 1,
  active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);
ALTER TABLE academy_forum_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_forum_categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_forum_categories_system ON academy_forum_categories;
CREATE POLICY academy_forum_categories_system ON academy_forum_categories AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_forum_categories_signed_in_reads ON academy_forum_categories;
CREATE POLICY academy_forum_categories_signed_in_reads ON academy_forum_categories AS PERMISSIVE FOR SELECT
  USING (COALESCE(current_setting('app.current_user_id', true), '') <> '');
DROP POLICY IF EXISTS academy_forum_categories_administer ON academy_forum_categories;
CREATE POLICY academy_forum_categories_administer ON academy_forum_categories AS PERMISSIVE FOR ALL
  USING (academy_administers() OR academy_agent_administers())
  WITH CHECK (academy_administers() OR academy_agent_administers());

ALTER TABLE topic_posts ALTER COLUMN topic_id DROP NOT NULL;
ALTER TABLE topic_posts ADD COLUMN IF NOT EXISTS course_id text REFERENCES courses(id) ON DELETE CASCADE;
ALTER TABLE topic_posts ADD COLUMN IF NOT EXISTS category_id text REFERENCES academy_forum_categories(id) ON DELETE SET NULL;
-- Every post is about a topic or a course.
ALTER TABLE topic_posts DROP CONSTRAINT IF EXISTS topic_posts_about_something;
ALTER TABLE topic_posts ADD CONSTRAINT topic_posts_about_something CHECK (topic_id IS NOT NULL OR course_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS topic_posts_course ON topic_posts (course_id, created_at) WHERE topic_id IS NULL;
