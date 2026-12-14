-- kon-academy-lms 1.4.0: 1-vs-1 challenges, turn-based
--
--   · Off by default (academy_community_settings.challenges_enabled). A learner plays only after
--     joining (academy_challenge_players, under a name they choose), and only with another
--     player enrolled in the same course.
--   · academy_challenges: who, which course, which questions, the deadline, the scores once it
--     ended. Its two participants read it; only the system writes it (the routes, after checks).
--   · academy_challenge_answers: one participant's answers and score. Their owner reads them; the
--     right options are never stored there nor sent back.
--   · academy_challenge_reports: a participant reports a challenge to the academy's team.

ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS challenges_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS challenges_per_day integer NOT NULL DEFAULT 5
  CHECK (challenges_per_day BETWEEN 1 AND 50);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS challenge_questions integer NOT NULL DEFAULT 5
  CHECK (challenge_questions BETWEEN 3 AND 20);
ALTER TABLE academy_community_settings ADD COLUMN IF NOT EXISTS challenge_hours integer NOT NULL DEFAULT 48
  CHECK (challenge_hours BETWEEN 1 AND 168);

CREATE TABLE IF NOT EXISTS academy_challenge_players (
  id text PRIMARY KEY,
  user_id text NOT NULL UNIQUE,
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40),
  joined_at timestamp DEFAULT now()
);
ALTER TABLE academy_challenge_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_challenge_players FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_challenge_players_system ON academy_challenge_players;
CREATE POLICY academy_challenge_players_system ON academy_challenge_players AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_challenge_players_owner ON academy_challenge_players;
CREATE POLICY academy_challenge_players_owner ON academy_challenge_players AS PERMISSIVE FOR ALL
  USING (user_id = current_setting('app.current_user_id', true))
  WITH CHECK (user_id = current_setting('app.current_user_id', true));

CREATE TABLE IF NOT EXISTS academy_challenges (
  id text PRIMARY KEY,
  course_id text NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  challenger_id text NOT NULL,
  opponent_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'declined', 'active', 'finished', 'expired', 'cancelled')),
  question_ids jsonb NOT NULL,
  max_score integer NOT NULL,
  deadline timestamp NOT NULL,
  challenger_score integer,
  opponent_score integer,
  winner_id text,
  created_at timestamp DEFAULT now(),
  accepted_at timestamp,
  finished_at timestamp,
  CHECK (challenger_id <> opponent_id)
);
CREATE INDEX IF NOT EXISTS academy_challenges_challenger ON academy_challenges (challenger_id, created_at);
CREATE INDEX IF NOT EXISTS academy_challenges_opponent ON academy_challenges (opponent_id, created_at);
ALTER TABLE academy_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_challenges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_challenges_system ON academy_challenges;
CREATE POLICY academy_challenges_system ON academy_challenges AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_challenges_participants_read ON academy_challenges;
CREATE POLICY academy_challenges_participants_read ON academy_challenges AS PERMISSIVE FOR SELECT
  USING (challenger_id = current_setting('app.current_user_id', true) OR opponent_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS academy_challenges_team_reads ON academy_challenges;
CREATE POLICY academy_challenges_team_reads ON academy_challenges AS PERMISSIVE FOR SELECT
  USING (academy_administers() OR academy_agent_manages()
    OR academy_supervises_user(challenger_id) OR academy_supervises_user(opponent_id));

CREATE TABLE IF NOT EXISTS academy_challenge_answers (
  id text PRIMARY KEY,
  challenge_id text NOT NULL REFERENCES academy_challenges(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  answers jsonb NOT NULL,
  score integer NOT NULL,
  answered_at timestamp DEFAULT now(),
  UNIQUE (challenge_id, user_id)
);
ALTER TABLE academy_challenge_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_challenge_answers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_challenge_answers_system ON academy_challenge_answers;
CREATE POLICY academy_challenge_answers_system ON academy_challenge_answers AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_challenge_answers_owner_reads ON academy_challenge_answers;
CREATE POLICY academy_challenge_answers_owner_reads ON academy_challenge_answers AS PERMISSIVE FOR SELECT
  USING (user_id = current_setting('app.current_user_id', true));

CREATE TABLE IF NOT EXISTS academy_challenge_reports (
  id text PRIMARY KEY,
  challenge_id text NOT NULL REFERENCES academy_challenges(id) ON DELETE CASCADE,
  reporter_id text NOT NULL,
  reported_id text NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'cancelled', 'removed')),
  resolved_by text,
  resolved_at timestamp,
  created_at timestamp DEFAULT now(),
  UNIQUE (challenge_id, reporter_id)
);
ALTER TABLE academy_challenge_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_challenge_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_challenge_reports_system ON academy_challenge_reports;
CREATE POLICY academy_challenge_reports_system ON academy_challenge_reports AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
DROP POLICY IF EXISTS academy_challenge_reports_reporter_reads ON academy_challenge_reports;
CREATE POLICY academy_challenge_reports_reporter_reads ON academy_challenge_reports AS PERMISSIVE FOR SELECT
  USING (reporter_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS academy_challenge_reports_team ON academy_challenge_reports;
CREATE POLICY academy_challenge_reports_team ON academy_challenge_reports AS PERMISSIVE FOR ALL
  USING (academy_administers() OR academy_agent_manages()
    OR academy_supervises_user(reporter_id) OR academy_supervises_user(reported_id))
  WITH CHECK (academy_administers() OR academy_agent_manages()
    OR academy_supervises_user(reporter_id) OR academy_supervises_user(reported_id));
