-- kon-academy-lms 1.4.0: generate with AI on the academy's own key (docs: README "Generate with AI").
--
-- Authors get drafts marked as AI; learners get personalized help after consenting. Every model
-- call goes through the core's agent engine with the agent an administrator chose here.

-- ── 1. Where content came from ──────────────────────────────────────────────
-- `origin` is 'person' or 'ai'; `generated` holds the agent, the model and the trace of an AI row.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['courses', 'course_modules', 'topics', 'quizzes', 'questions'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT ''person''', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS generated jsonb', t);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_origin_check') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (origin IN (''person'', ''ai''))', t, t || '_origin_check');
    END IF;
  END LOOP;
END $$;

-- A translated course is a new draft that remembers its original.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS language text;
ALTER TABLE courses ADD COLUMN IF NOT EXISTS translated_from text REFERENCES courses(id) ON DELETE SET NULL;

-- A topic is text (as before) or a tallao-stage scene.
ALTER TABLE topics ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'text';
ALTER TABLE topics ADD COLUMN IF NOT EXISTS scene jsonb;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'topics_kind_check') THEN
    ALTER TABLE topics ADD CONSTRAINT topics_kind_check CHECK (kind IN ('text', 'scene'));
  END IF;
END $$;

-- A grade proposal says whether a person, an agent by MCP, or the academy's AI made it.
ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS proposed_origin text;
ALTER TABLE task_submissions ADD COLUMN IF NOT EXISTS proposed_generated jsonb;

-- ── 2. Cards and glossary of a course ───────────────────────────────────────
-- Content, like topics: no row security; the routes show learners the published ones only.
CREATE TABLE IF NOT EXISTS course_cards (
  id text PRIMARY KEY,
  course_id text NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'card' CHECK (kind IN ('card', 'term')),
  front text NOT NULL,
  back text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  position integer NOT NULL DEFAULT 1,
  origin text NOT NULL DEFAULT 'person' CHECK (origin IN ('person', 'ai')),
  generated jsonb,
  created_by text,
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS course_cards_course_idx ON course_cards (course_id, kind, position);

-- ── 3. The academy's AI settings (one row) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS academy_ai_settings (
  id text PRIMARY KEY DEFAULT 'academy' CHECK (id = 'academy'),
  author_agent_id text,
  tutor_agent_id text,
  learner_features boolean NOT NULL DEFAULT false,
  learner_daily_limit integer NOT NULL DEFAULT 20 CHECK (learner_daily_limit BETWEEN 0 AND 1000),
  academy_daily_limit integer NOT NULL DEFAULT 500 CHECK (academy_daily_limit BETWEEN 0 AND 100000),
  updated_by text,
  updated_at timestamp DEFAULT now()
);

-- ── 4. Consent, usage and what was generated for one learner ────────────────
CREATE TABLE IF NOT EXISTS ai_consents (
  user_id text PRIMARY KEY,
  granted boolean NOT NULL,
  granted_at timestamp,
  withdrawn_at timestamp,
  updated_at timestamp DEFAULT now()
);

-- Calls per day: one row per learner, and one with subject '*academy*' for the whole academy.
CREATE TABLE IF NOT EXISTS ai_usage (
  day date NOT NULL,
  subject text NOT NULL,
  uses integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, subject)
);

CREATE TABLE IF NOT EXISTS ai_learner_items (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  course_id text REFERENCES courses(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('tutor', 'practice', 'explanation')),
  source_id text,
  content jsonb NOT NULL,
  generated jsonb,
  created_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_learner_items_user_idx ON ai_learner_items (user_id, created_at DESC);

-- ── Row security ─────────────────────────────────────────────────────────────
-- Settings: the system context and academy administrators (person or agent). Learners' calls read
-- the agent through the system context. Usage: the system context only. Consent and learner items:
-- the owner and the system context; nobody else reads what was generated for a learner.
DO $$
DECLARE
  t text;
  is_system text := $s$((current_setting('app.current_user_id', true) = ''
      OR current_setting('app.current_user_id', true) IS NULL)
     AND COALESCE(current_setting('app.current_user_role', true), '') = '')
    OR current_setting('app.current_user_role', true) = 'admin'$s$;
BEGIN
  FOREACH t IN ARRAY ARRAY['academy_ai_settings', 'ai_usage', 'ai_consents', 'ai_learner_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_system', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (%s) WITH CHECK (%s)',
      t || '_system', t, is_system, is_system);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_owner', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_administer', t);
    IF t IN ('ai_consents', 'ai_learner_items') THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (user_id = current_setting(''app.current_user_id'', true)) WITH CHECK (user_id = current_setting(''app.current_user_id'', true))',
        t || '_owner', t);
    ELSIF t = 'academy_ai_settings' THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (academy_administers() OR academy_agent_administers()) WITH CHECK (academy_administers() OR academy_agent_administers())',
        t || '_administer', t);
    END IF;
  END LOOP;
END $$;
