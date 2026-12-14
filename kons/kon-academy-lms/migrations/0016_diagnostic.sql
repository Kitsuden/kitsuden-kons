-- kon-academy-lms 1.4.0: an entry exam per course
--
--   · A course may offer a diagnostic: questions drawn from its module quizzes, graded on the
--     server. A module passed is marked as known, as placement does (topics via_placement).
--   · academy_diagnostic_attempts keeps the questions served and the result per module. The
--     learner reads their own attempts; only the system writes them (the route, after its checks),
--     so nobody rewrites the questions or the result.

ALTER TABLE courses ADD COLUMN IF NOT EXISTS diagnostic_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS diagnostic_attempts integer NOT NULL DEFAULT 1
  CHECK (diagnostic_attempts BETWEEN 1 AND 5);
ALTER TABLE courses ADD COLUMN IF NOT EXISTS diagnostic_questions integer NOT NULL DEFAULT 3
  CHECK (diagnostic_questions BETWEEN 1 AND 10);

CREATE TABLE IF NOT EXISTS academy_diagnostic_attempts (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  course_id text NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  question_ids jsonb NOT NULL,
  started_at timestamp DEFAULT now(),
  submitted_at timestamp,
  results jsonb,
  placed_modules integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS academy_diagnostic_attempts_user ON academy_diagnostic_attempts (user_id, course_id);
-- At most one open attempt per learner and course: a second start returns the open one.
CREATE UNIQUE INDEX IF NOT EXISTS academy_diagnostic_attempts_one_open
  ON academy_diagnostic_attempts (user_id, course_id) WHERE submitted_at IS NULL;
ALTER TABLE academy_diagnostic_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_diagnostic_attempts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_diagnostic_attempts_system ON academy_diagnostic_attempts;
CREATE POLICY academy_diagnostic_attempts_system ON academy_diagnostic_attempts AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_diagnostic_attempts_owner_reads ON academy_diagnostic_attempts;
CREATE POLICY academy_diagnostic_attempts_owner_reads ON academy_diagnostic_attempts AS PERMISSIVE FOR SELECT
  USING (user_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS academy_diagnostic_attempts_team_reads ON academy_diagnostic_attempts;
CREATE POLICY academy_diagnostic_attempts_team_reads ON academy_diagnostic_attempts AS PERMISSIVE FOR SELECT
  USING (academy_administers() OR academy_supervises_user(user_id) OR academy_agent_manages());
