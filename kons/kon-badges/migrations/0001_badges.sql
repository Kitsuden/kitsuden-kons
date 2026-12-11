-- 0001 — Badges: what can be earned, and who earned it
--
--   · badges: the catalog. Editorial, read by everyone: no row security. A badge may carry a
--     RULE: an event of another kon (or of this one) and the payload values it must have; the
--     kon awards it when such an event arrives.
--   · badge_awards: who earned what. Personal: the owner reads their own; writing is the
--     system's (rules) or an administrator's. `subject` tells awards of one badge apart (the
--     module, the tournament); '' when a badge is earned once.
--
-- Idempotent.

CREATE TABLE IF NOT EXISTS badges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  -- A path served by this site (a kon-media file); never an outside address.
  image TEXT CHECK (image IS NULL OR image ~ '^/[^/]'),
  color TEXT CHECK (color IS NULL OR color ~ '^#[0-9a-fA-F]{6}$'),
  -- { "event": "<kon>:<event>", "match": { "<payload key>": "<value>" }, "subject": "<payload key>" }
  rule JSONB,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS badges_key_idx ON badges (key);
CREATE INDEX IF NOT EXISTS badges_rule_event_idx ON badges ((rule ->> 'event')) WHERE active;

CREATE TABLE IF NOT EXISTS badge_awards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  badge_id UUID NOT NULL REFERENCES badges (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '' CHECK (char_length(subject) <= 200),
  source TEXT NOT NULL CHECK (source IN ('rule', 'manual')),
  event TEXT,
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 500),
  awarded_by TEXT,
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS badge_awards_once_idx ON badge_awards (badge_id, user_id, subject);
CREATE INDEX IF NOT EXISTS badge_awards_user_idx ON badge_awards (user_id, awarded_at DESC);

ALTER TABLE badge_awards ENABLE ROW LEVEL SECURITY;
ALTER TABLE badge_awards FORCE ROW LEVEL SECURITY;
-- The system context (rules run there) and a global administrator.
DROP POLICY IF EXISTS badge_awards_system ON badge_awards;
CREATE POLICY badge_awards_system ON badge_awards AS PERMISSIVE FOR ALL
  USING ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'))
  WITH CHECK ((((current_setting('app.current_user_id', true) = '') OR (current_setting('app.current_user_id', true) IS NULL)) AND (COALESCE(current_setting('app.current_user_role', true), '') = '')) OR (current_setting('app.current_user_role', true) = 'admin'));
-- The owner reads their own; they never write them.
DROP POLICY IF EXISTS badge_awards_owner_reads ON badge_awards;
CREATE POLICY badge_awards_owner_reads ON badge_awards AS PERMISSIVE FOR SELECT
  USING (user_id = current_setting('app.current_user_id', true));
