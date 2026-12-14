-- 0010: quizzes that teach, spaced review, certificates with a state, course versions,
-- open tasks with a rubric, appeals and placement.
-- ============================================================================
-- Idempotent: ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT EXISTS, DROP POLICY IF EXISTS.

-- ── 1. Quizzes that teach ──────────────────────────────────────────────────

-- Why the right answer is right. Shown to a learner only after an attempt, and never together
-- with which option was correct (see `feedback_mode`).
ALTER TABLE questions ADD COLUMN IF NOT EXISTS explanation text;

-- Attempts: `attempts_per_window` in every `attempt_window_minutes` (it replaces the fixed 5 for
-- life, which locked a learner out for good). `feedback_mode`: `questions` tells the learner which
-- questions were right and why; `score` returns only the score, for quizzes where even that is
-- too much. `shuffle_options`: a learner sees the options in a new order each time.
ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS attempts_per_window integer NOT NULL DEFAULT 3;
ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS attempt_window_minutes integer NOT NULL DEFAULT 60;
ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS feedback_mode text NOT NULL DEFAULT 'questions';
ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS shuffle_options boolean NOT NULL DEFAULT true;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'quizzes_feedback_mode_check') THEN
    ALTER TABLE quizzes ADD CONSTRAINT quizzes_feedback_mode_check
      CHECK (feedback_mode IN ('score', 'questions'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'quizzes_attempts_check') THEN
    ALTER TABLE quizzes ADD CONSTRAINT quizzes_attempts_check
      CHECK (attempts_per_window BETWEEN 1 AND 20 AND attempt_window_minutes BETWEEN 1 AND 10080);
  END IF;
END $$;

-- A result a recertification set aside: it no longer counts as passed nor as an attempt.
ALTER TABLE quiz_results ADD COLUMN IF NOT EXISTS superseded_at timestamp;

-- ── 6. Placement: a topic completed by passing its module's quiz first ─────
ALTER TABLE topic_progress ADD COLUMN IF NOT EXISTS via_placement boolean NOT NULL DEFAULT false;

-- ── 4. Course life cycle ───────────────────────────────────────────────────

-- Courses that existed are published (learners were already seeing them); a NEW course starts as
-- a draft, which no learner sees, and is published through the checklist.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'published';
ALTER TABLE courses ALTER COLUMN status SET DEFAULT 'draft';
ALTER TABLE courses ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 0;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS published_at timestamp;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS certificate_validity_days integer;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS allow_placement boolean NOT NULL DEFAULT false;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courses_status_check') THEN
    ALTER TABLE courses ADD CONSTRAINT courses_status_check CHECK (status IN ('draft', 'published'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courses_validity_check') THEN
    ALTER TABLE courses ADD CONSTRAINT courses_validity_check
      CHECK (certificate_validity_days IS NULL OR certificate_validity_days BETWEEN 1 AND 36500);
  END IF;
END $$;

-- What a learner was certified on: the whole course as it was published, never edited again.
CREATE TABLE IF NOT EXISTS course_versions (
  id text PRIMARY KEY,
  course_id text NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  version integer NOT NULL,
  snapshot jsonb NOT NULL,
  content_hash text NOT NULL,
  published_by text,
  published_at timestamp DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS course_versions_course_version_idx ON course_versions (course_id, version);

-- ── 3. Certificates with a state ───────────────────────────────────────────
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'valid';
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS issued_at timestamp;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS expires_at timestamp;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS revoked_at timestamp;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS revoked_reason text;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS revoked_by text;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS content_hash text;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS course_version integer;
ALTER TABLE certificates ADD COLUMN IF NOT EXISTS previous_codes text[] NOT NULL DEFAULT '{}';
UPDATE certificates SET issued_at = generated_at WHERE issued_at IS NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'certificates_status_check') THEN
    ALTER TABLE certificates ADD CONSTRAINT certificates_status_check
      CHECK (status IN ('valid', 'revoked', 'expired'));
  END IF;
END $$;
-- Verifying an old code (one replaced at recertification) finds its certificate.
CREATE INDEX IF NOT EXISTS certificates_previous_codes_idx ON certificates USING gin (previous_codes);

-- The key that signs the certificates as verifiable credentials. The private half is sealed with
-- the installation's secrets key (ctx.secrets): a row read without the core is no key at all.
CREATE TABLE IF NOT EXISTS academy_issuer_keys (
  id text PRIMARY KEY,
  public_key_multibase text NOT NULL,
  private_key jsonb NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp DEFAULT now()
);

-- ── 2. Spaced review ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS flashcard_reviews (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  question_id text NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  ease_factor real NOT NULL DEFAULT 2.5,
  interval_days integer NOT NULL DEFAULT 0,
  repetitions integer NOT NULL DEFAULT 0,
  due_at timestamp NOT NULL DEFAULT now(),
  last_quality integer,
  last_reviewed_at timestamp,
  created_at timestamp DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS flashcard_reviews_user_question_idx ON flashcard_reviews (user_id, question_id);
CREATE INDEX IF NOT EXISTS flashcard_reviews_due_idx ON flashcard_reviews (user_id, due_at);

-- One row per day with at least one review: the streak is read from here.
CREATE TABLE IF NOT EXISTS review_days (
  user_id text NOT NULL,
  day date NOT NULL,
  reviews integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, day)
);

-- ── 6. Open tasks with a rubric, and appeals ───────────────────────────────
CREATE TABLE IF NOT EXISTS open_tasks (
  id text PRIMARY KEY,
  module_id text NOT NULL REFERENCES course_modules(id) ON DELETE CASCADE,
  title text NOT NULL,
  prompt text NOT NULL,
  rubric jsonb NOT NULL,
  min_passing_score integer NOT NULL DEFAULT 70,
  position integer NOT NULL DEFAULT 1,
  active boolean NOT NULL DEFAULT true,
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS open_tasks_module_idx ON open_tasks (module_id);

CREATE TABLE IF NOT EXISTS task_submissions (
  id text PRIMARY KEY,
  task_id text NOT NULL REFERENCES open_tasks(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  answer text NOT NULL,
  status text NOT NULL DEFAULT 'submitted',
  score integer,
  passed boolean,
  criteria_scores jsonb,
  feedback text,
  graded_by text,
  graded_at timestamp,
  proposed_scores jsonb,
  proposed_feedback text,
  proposed_by text,
  proposed_at timestamp,
  submitted_at timestamp DEFAULT now()
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'task_submissions_status_check') THEN
    ALTER TABLE task_submissions ADD CONSTRAINT task_submissions_status_check
      CHECK (status IN ('submitted', 'graded'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS task_submissions_user_task_idx ON task_submissions (user_id, task_id);
CREATE INDEX IF NOT EXISTS task_submissions_status_idx ON task_submissions (status);

CREATE TABLE IF NOT EXISTS grade_appeals (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  submission_id text REFERENCES task_submissions(id) ON DELETE CASCADE,
  quiz_result_id text REFERENCES quiz_results(id) ON DELETE CASCADE,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  resolution text,
  resolved_by text,
  resolved_at timestamp,
  created_at timestamp DEFAULT now()
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'grade_appeals_target_check') THEN
    ALTER TABLE grade_appeals ADD CONSTRAINT grade_appeals_target_check
      CHECK ((submission_id IS NULL) <> (quiz_result_id IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'grade_appeals_status_check') THEN
    ALTER TABLE grade_appeals ADD CONSTRAINT grade_appeals_status_check
      CHECK (status IN ('open', 'accepted', 'rejected'));
  END IF;
END $$;
-- One appeal per graded item: a rejected appeal is not opened again.
CREATE UNIQUE INDEX IF NOT EXISTS grade_appeals_submission_idx ON grade_appeals (submission_id) WHERE submission_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS grade_appeals_quiz_result_idx ON grade_appeals (quiz_result_id) WHERE quiz_result_id IS NOT NULL;

-- ── Row security for the new personal tables ───────────────────────────────
--
-- The same rules as the academy's other personal tables (0007, 0009): the system context, a
-- global admin and the owner; the academy administrator and the supervisor of the learner's
-- groups; an agent with `academy:manage`. One difference on purpose: on `task_submissions` and
-- `grade_appeals` the OWNER may read and insert but never update or delete, so a grade or a
-- resolution cannot be written by the learner it is about, whatever route a future change adds.

DO $$
DECLARE
  t text;
  is_system text := $s$((current_setting('app.current_user_id', true) = ''
      OR current_setting('app.current_user_id', true) IS NULL)
     AND COALESCE(current_setting('app.current_user_role', true), '') = '')
    OR current_setting('app.current_user_role', true) = 'admin'$s$;
BEGIN
  FOREACH t IN ARRAY ARRAY['flashcard_reviews', 'review_days', 'task_submissions', 'grade_appeals'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);

    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_owner_isolation', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_owner_reads', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_owner_inserts', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_system', t);

    IF t IN ('flashcard_reviews', 'review_days') THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING ((%s) OR user_id = current_setting(''app.current_user_id'', true)) WITH CHECK ((%s) OR user_id = current_setting(''app.current_user_id'', true))',
        t || '_owner_isolation', t, is_system, is_system);
    ELSE
      EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (%s) WITH CHECK (%s)',
        t || '_system', t, is_system, is_system);
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR SELECT TO PUBLIC USING (user_id = current_setting(''app.current_user_id'', true))',
        t || '_owner_reads', t);
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR INSERT TO PUBLIC WITH CHECK (user_id = current_setting(''app.current_user_id'', true))',
        t || '_owner_inserts', t);
    END IF;

    -- Academy administrator, or the supervisor of a group the learner is in.
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_academy_manage', t);
    IF t IN ('flashcard_reviews', 'review_days') THEN
      -- A learner's review history is read by those who manage them, never written.
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR SELECT TO PUBLIC USING (academy_administers() OR academy_supervises_user(user_id))',
        t || '_academy_manage', t);
    ELSE
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (academy_administers() OR academy_supervises_user(user_id)) WITH CHECK (academy_administers() OR academy_supervises_user(user_id))',
        t || '_academy_manage', t);
    END IF;

    -- A managing agent (0009).
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_academy_agent', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (academy_agent_manages()) WITH CHECK (academy_agent_manages())',
      t || '_academy_agent', t);
  END LOOP;
END $$;

-- The issuer key: the system context only (the routes read it with asSystem). Not even a global
-- admin reads it through a generic table route; it is sealed anyway.
ALTER TABLE academy_issuer_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_issuer_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_issuer_keys_system ON academy_issuer_keys;
CREATE POLICY academy_issuer_keys_system ON academy_issuer_keys FOR ALL TO PUBLIC
  USING (
    (current_setting('app.current_user_id', true) = '' OR current_setting('app.current_user_id', true) IS NULL)
    AND COALESCE(current_setting('app.current_user_role', true), '') = ''
  )
  WITH CHECK (
    (current_setting('app.current_user_id', true) = '' OR current_setting('app.current_user_id', true) IS NULL)
    AND COALESCE(current_setting('app.current_user_role', true), '') = ''
  );

-- Profiles carry the academy role. A learner reads their own profile but writes none of it,
-- not even their own row: that would let anyone grant themselves "administrator". The core's
-- rls-owned-tables.sql recreates training_user_profiles_owner_isolation (FOR ALL, owner may
-- write) after the kons' migrations, so the rule lives in RESTRICTIVE policies of the kon's
-- own, which that script leaves alone: every write needs the system context, a global admin, or
-- whoever administers the academy (a person or an administering agent). Supervisors read the
-- profiles of their groups and write none.
DROP POLICY IF EXISTS training_user_profiles_academy_manage ON training_user_profiles;
CREATE POLICY training_user_profiles_academy_manage ON training_user_profiles FOR SELECT TO PUBLIC
  USING (academy_administers() OR (user_id IS NOT NULL AND academy_supervises_user(user_id)));
DROP POLICY IF EXISTS training_user_profiles_academy_administer ON training_user_profiles;
CREATE POLICY training_user_profiles_academy_administer ON training_user_profiles FOR ALL TO PUBLIC
  USING (academy_administers()) WITH CHECK (academy_administers());

DO $$
DECLARE
  op text;
  allowed text := $C$
    ((current_setting('app.current_user_id', true) = '' OR current_setting('app.current_user_id', true) IS NULL)
      AND COALESCE(current_setting('app.current_user_role', true), '') = '')
    OR current_setting('app.current_user_role', true) = 'admin'
    OR academy_administers()
    OR academy_agent_administers()
  $C$;
BEGIN
  FOREACH op IN ARRAY ARRAY['insert', 'update', 'delete'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON training_user_profiles', 'training_user_profiles_writes_' || op);
    IF op = 'insert' THEN
      EXECUTE format('CREATE POLICY %I ON training_user_profiles AS RESTRICTIVE FOR INSERT TO PUBLIC WITH CHECK (%s)',
        'training_user_profiles_writes_' || op, allowed);
    ELSIF op = 'update' THEN
      EXECUTE format('CREATE POLICY %I ON training_user_profiles AS RESTRICTIVE FOR UPDATE TO PUBLIC USING (%s) WITH CHECK (%s)',
        'training_user_profiles_writes_' || op, allowed, allowed);
    ELSE
      EXECUTE format('CREATE POLICY %I ON training_user_profiles AS RESTRICTIVE FOR DELETE TO PUBLIC USING (%s)',
        'training_user_profiles_writes_' || op, allowed);
    END IF;
  END LOOP;
END $$;

-- A group assignment (user_id NULL) is read by the members of its group. Before, any signed-in
-- context read every one of them, so a supervisor saw the groups it does not supervise.
-- Supervisors and administrators read theirs through assignments_academy_manage.
DROP POLICY IF EXISTS assignments_group_select ON assignments;
CREATE POLICY assignments_group_select ON assignments FOR SELECT TO PUBLIC
  USING (
    user_id IS NULL
    AND group_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM group_users gu
      WHERE gu.group_id = assignments.group_id
        AND gu.user_id = current_setting('app.current_user_id', true)
    )
  );
