-- kon-academy-lms 1.4.0: an open catalog with self-enrolment, and scenes whose quiz counts.

-- A course is assigned (as before) or open: any signed-in account may enrol itself.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS enrollment text NOT NULL DEFAULT 'assigned';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courses_enrollment_check') THEN
    ALTER TABLE courses ADD CONSTRAINT courses_enrollment_check CHECK (enrollment IN ('assigned', 'open'));
  END IF;
END $$;

-- An assignment the learner made by enrolling: only these can be undone by the learner.
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS self_enrolled boolean NOT NULL DEFAULT false;

-- A learner's replies to the quiz of a scene topic.
CREATE TABLE IF NOT EXISTS scene_results (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  topic_id text NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  score_percent integer NOT NULL,
  passed boolean NOT NULL,
  answers jsonb NOT NULL,
  taken_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scene_results_user_topic_idx ON scene_results (user_id, topic_id, taken_at DESC);

-- Row security: the system context; the owner reads and inserts (never changes a result); the
-- academy administrator and the learner's supervisors read; a managing agent reads.
DO $$
DECLARE
  is_system text := $s$((current_setting('app.current_user_id', true) = ''
      OR current_setting('app.current_user_id', true) IS NULL)
     AND COALESCE(current_setting('app.current_user_role', true), '') = '')
    OR current_setting('app.current_user_role', true) = 'admin'$s$;
BEGIN
  ALTER TABLE scene_results ENABLE ROW LEVEL SECURITY;
  ALTER TABLE scene_results FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS scene_results_system ON scene_results;
  EXECUTE format('CREATE POLICY scene_results_system ON scene_results FOR ALL TO PUBLIC USING (%s) WITH CHECK (%s)', is_system, is_system);
  DROP POLICY IF EXISTS scene_results_owner_reads ON scene_results;
  CREATE POLICY scene_results_owner_reads ON scene_results FOR SELECT TO PUBLIC
    USING (user_id = current_setting('app.current_user_id', true));
  DROP POLICY IF EXISTS scene_results_owner_inserts ON scene_results;
  CREATE POLICY scene_results_owner_inserts ON scene_results FOR INSERT TO PUBLIC
    WITH CHECK (user_id = current_setting('app.current_user_id', true));
  DROP POLICY IF EXISTS scene_results_academy_manage ON scene_results;
  CREATE POLICY scene_results_academy_manage ON scene_results FOR SELECT TO PUBLIC
    USING (academy_administers() OR academy_supervises_user(user_id) OR academy_agent_manages());
END $$;
