-- kon-academy-lms 1.4.0: personal paths, their recalibration, and the break notice
--
--   · academy_learner_paths: one learner's suggested order of a course's EXISTING modules, from
--     their diagnostic and profile, adjusted by rules after each quiz result. Advisory only: it
--     never opens a module, never marks anything passed, never counts toward a certificate (the
--     routes read nothing from it for access or completion). Its owner only (and the system).
--   · Per course: personal paths on or off, and the thresholds of the recalibration, which an
--     academy administrator sets.
--   · academy_learner_wellbeing: a learner's break-notice choices and their study clock (when the
--     current session started, the last activity). Time signals only: no text is read, no emotion
--     is inferred. Its owner only.
--   · academy_wellbeing_notices: the last notice, written only while the learner shares it with
--     the academy's team (who then reads it). Turning sharing off deletes it.

ALTER TABLE courses ADD COLUMN IF NOT EXISTS personal_paths boolean NOT NULL DEFAULT true;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS path_far_gap integer NOT NULL DEFAULT 20
  CHECK (path_far_gap BETWEEN 1 AND 100);
ALTER TABLE courses ADD COLUMN IF NOT EXISTS path_ahead_margin integer NOT NULL DEFAULT 20
  CHECK (path_ahead_margin BETWEEN 1 AND 100);

CREATE TABLE IF NOT EXISTS academy_learner_paths (
  user_id text NOT NULL,
  course_id text NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  steps jsonb NOT NULL,
  source text NOT NULL DEFAULT 'rules' CHECK (source IN ('rules', 'ai')),
  generated jsonb,
  revision integer NOT NULL DEFAULT 1,
  last_change jsonb,
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now(),
  PRIMARY KEY (user_id, course_id)
);
ALTER TABLE academy_learner_paths ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_learner_paths FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_learner_paths_system ON academy_learner_paths;
CREATE POLICY academy_learner_paths_system ON academy_learner_paths AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_learner_paths_owner ON academy_learner_paths;
CREATE POLICY academy_learner_paths_owner ON academy_learner_paths AS PERMISSIVE FOR ALL
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS wellbeing_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS session_minutes integer NOT NULL DEFAULT 120
  CHECK (session_minutes BETWEEN 30 AND 600);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS break_minutes integer NOT NULL DEFAULT 15
  CHECK (break_minutes BETWEEN 5 AND 120);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS late_start_hour integer NOT NULL DEFAULT 23
  CHECK (late_start_hour BETWEEN 0 AND 23);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS late_end_hour integer NOT NULL DEFAULT 5
  CHECK (late_end_hour BETWEEN 0 AND 23);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS failed_attempts integer NOT NULL DEFAULT 5
  CHECK (failed_attempts BETWEEN 2 AND 50);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS failed_window_minutes integer NOT NULL DEFAULT 30
  CHECK (failed_window_minutes BETWEEN 5 AND 240);

CREATE TABLE IF NOT EXISTS academy_learner_wellbeing (
  user_id text PRIMARY KEY,
  notices boolean NOT NULL DEFAULT true,
  share_with_team boolean NOT NULL DEFAULT false,
  time_zone text CHECK (time_zone IS NULL OR time_zone ~ '^[A-Za-z0-9_+/-]{1,64}$'),
  session_started_at timestamp,
  last_activity_at timestamp,
  updated_at timestamp DEFAULT now()
);
ALTER TABLE academy_learner_wellbeing ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_learner_wellbeing FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_learner_wellbeing_system ON academy_learner_wellbeing;
CREATE POLICY academy_learner_wellbeing_system ON academy_learner_wellbeing AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_learner_wellbeing_owner ON academy_learner_wellbeing;
CREATE POLICY academy_learner_wellbeing_owner ON academy_learner_wellbeing AS PERMISSIVE FOR ALL
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

CREATE TABLE IF NOT EXISTS academy_wellbeing_notices (
  user_id text PRIMARY KEY,
  signals jsonb NOT NULL,
  noticed_at timestamp NOT NULL DEFAULT now()
);
ALTER TABLE academy_wellbeing_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_wellbeing_notices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_wellbeing_notices_system ON academy_wellbeing_notices;
CREATE POLICY academy_wellbeing_notices_system ON academy_wellbeing_notices AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
-- The owner keeps it, and only while they share it.
DROP POLICY IF EXISTS academy_wellbeing_notices_owner ON academy_wellbeing_notices;
CREATE POLICY academy_wellbeing_notices_owner ON academy_wellbeing_notices AS PERMISSIVE FOR ALL
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (
    user_id = current_setting('app.current_user_id', true)
    AND EXISTS (
      SELECT 1 FROM academy_learner_wellbeing w
      WHERE w.user_id = academy_wellbeing_notices.user_id AND w.share_with_team
    )
  );
DROP POLICY IF EXISTS academy_wellbeing_notices_team ON academy_wellbeing_notices;
CREATE POLICY academy_wellbeing_notices_team ON academy_wellbeing_notices AS PERMISSIVE FOR SELECT
  USING (academy_administers() OR academy_supervises_user(user_id) OR academy_agent_manages());
