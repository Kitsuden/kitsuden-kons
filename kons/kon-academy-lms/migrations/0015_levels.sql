-- kon-academy-lms 1.4.0: levels and ranks from community points
--
--   · Levels come from the points the ranking already counts (100 per course completed, 10 per
--     quiz passed), over all time: no points are stored. Off by default; the tiers (a name and
--     the points it starts at) are the academy administrators', NULL meaning the default ones.
--   · academy_learner_levels records the last level announced to a learner, so the event
--     academy-lms:level.reached is said once per level (as module_progress does for modules).

ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS levels_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS level_tiers jsonb;

CREATE TABLE IF NOT EXISTS academy_learner_levels (
  user_id text PRIMARY KEY,
  level integer NOT NULL CHECK (level >= 1),
  points integer NOT NULL CHECK (points >= 0),
  reached_at timestamp DEFAULT now()
);
ALTER TABLE academy_learner_levels ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_learner_levels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_learner_levels_system ON academy_learner_levels;
CREATE POLICY academy_learner_levels_system ON academy_learner_levels AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
-- The learner reads their own; only the system writes (the listener, after the commit).
DROP POLICY IF EXISTS academy_learner_levels_owner_reads ON academy_learner_levels;
CREATE POLICY academy_learner_levels_owner_reads ON academy_learner_levels AS PERMISSIVE FOR SELECT
  USING (user_id = current_setting('app.current_user_id', true));
