-- kon-academy-lms 1.4.0: the learner profile
--
--   · What a learner says about how they learn: a goal, their level, a language, hours a week and
--     how they like explanations. The AI tutor, practice and explanations use it, only with the
--     learner's AI consent and while use_for_ai is on.
--   · Personal data: the owner only (and the system). Exported and erased with the rest.

CREATE TABLE IF NOT EXISTS academy_learner_profiles (
  user_id text PRIMARY KEY,
  goal text CHECK (goal IS NULL OR char_length(goal) <= 500),
  level text CHECK (level IS NULL OR level IN ('beginner', 'intermediate', 'advanced')),
  language text CHECK (language IS NULL OR language ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$'),
  hours_per_week integer CHECK (hours_per_week IS NULL OR hours_per_week BETWEEN 0 AND 80),
  explanation_style text CHECK (explanation_style IS NULL OR explanation_style IN ('brief', 'detailed', 'examples', 'step-by-step')),
  use_for_ai boolean NOT NULL DEFAULT true,
  updated_at timestamp DEFAULT now()
);
ALTER TABLE academy_learner_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_learner_profiles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_learner_profiles_system ON academy_learner_profiles;
CREATE POLICY academy_learner_profiles_system ON academy_learner_profiles AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_learner_profiles_owner ON academy_learner_profiles;
CREATE POLICY academy_learner_profiles_owner ON academy_learner_profiles AS PERMISSIVE FOR ALL
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));
