-- 0014 — Badges (kon-academy-lms 1.4.0): what can be earned in the academy, and who earned it
--
--   · academy_badges: the catalog. Everyone reads it; academy administrators write it. A badge
--     may carry a RULE: an academy event (module completed, course completed, quiz passed,
--     certificate issued) and the payload values it must have. The kon awards it when such an
--     event happens.
--   · academy_badge_awards: who earned what. Personal: the owner reads their own; rules write as
--     the system, academy administrators by hand. `subject` tells awards of one badge apart
--     (the module); '' when a badge is earned once. Erasing a learner deletes theirs.
--
-- Idempotent.

CREATE TABLE IF NOT EXISTS academy_badges (
  id text PRIMARY KEY,
  key text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  -- A path served by this site (a kon-media file); never an outside address.
  image text CHECK (image IS NULL OR image ~ '^/[^/]'),
  color text CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$'),
  -- { "event": "academy-lms:<event>", "match": { "<payload key>": "<value>" }, "subject": "<payload key>" }
  rule jsonb,
  active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS academy_badges_key_idx ON academy_badges (key);
CREATE INDEX IF NOT EXISTS academy_badges_rule_event_idx ON academy_badges ((rule ->> 'event')) WHERE active;

ALTER TABLE academy_badges ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_badges FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_badges_system ON academy_badges;
CREATE POLICY academy_badges_system ON academy_badges AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
-- The catalog is public; its rules are only returned to administrators by the routes.
DROP POLICY IF EXISTS academy_badges_everyone_reads ON academy_badges;
CREATE POLICY academy_badges_everyone_reads ON academy_badges AS PERMISSIVE FOR SELECT
  USING (true);
DROP POLICY IF EXISTS academy_badges_administer ON academy_badges;
CREATE POLICY academy_badges_administer ON academy_badges AS PERMISSIVE FOR ALL
  USING (academy_administers() OR academy_agent_administers())
  WITH CHECK (academy_administers() OR academy_agent_administers());

CREATE TABLE IF NOT EXISTS academy_badge_awards (
  id text PRIMARY KEY,
  badge_id text NOT NULL REFERENCES academy_badges(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  subject text NOT NULL DEFAULT '' CHECK (char_length(subject) <= 200),
  source text NOT NULL CHECK (source IN ('rule', 'manual')),
  event text,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  awarded_by text,
  awarded_at timestamp DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS academy_badge_awards_once_idx ON academy_badge_awards (badge_id, user_id, subject);
CREATE INDEX IF NOT EXISTS academy_badge_awards_user_idx ON academy_badge_awards (user_id, awarded_at DESC);

ALTER TABLE academy_badge_awards ENABLE ROW LEVEL SECURITY;
ALTER TABLE academy_badge_awards FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS academy_badge_awards_system ON academy_badge_awards;
CREATE POLICY academy_badge_awards_system ON academy_badge_awards AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
-- The owner reads their own; they never write them.
DROP POLICY IF EXISTS academy_badge_awards_owner_reads ON academy_badge_awards;
CREATE POLICY academy_badge_awards_owner_reads ON academy_badge_awards AS PERMISSIVE FOR SELECT
  USING (user_id = current_setting('app.current_user_id', true));
DROP POLICY IF EXISTS academy_badge_awards_administer ON academy_badge_awards;
CREATE POLICY academy_badge_awards_administer ON academy_badge_awards AS PERMISSIVE FOR ALL
  USING (academy_administers() OR academy_agent_administers())
  WITH CHECK (academy_administers() OR academy_agent_administers());
