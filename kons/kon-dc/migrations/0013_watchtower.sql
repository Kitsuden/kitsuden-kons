-- kon-dc — Watchtower: what goes wrong with the bot in each server, and why
-- ============================================================================
--   dc_problems         one row per thing that is wrong in a server (a command that fails, a
--                       channel the bot cannot write in, a feed that does not answer), with its
--                       cause, how often and since when. The same problem again counts; a success of
--                       the same source, a new permission check or the staff resolve it.
--   dc_health           per server, hour and area: how many runs went well and how many failed.
--                       The health % and "failed commands in 24 h" come from here.
--   dc_gateway_workers  what each gateway worker last said about its connection (shards, latency,
--                       reconnects, buffer), every 30 s. The bot's connection, plus one row per
--                       branded bot's session (guild_id set).

CREATE TABLE IF NOT EXISTS dc_problems (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guild_id     varchar(20) NOT NULL REFERENCES dc_guilds (id) ON DELETE CASCADE,
  area         varchar(16) NOT NULL
               CHECK (area IN ('connection', 'commands', 'events', 'permissions', 'feeds', 'schedule', 'ai', 'sync', 'panels', 'modules')),
  source       varchar(120) NOT NULL,
  cause        varchar(32) NOT NULL,
  message      varchar(500) NOT NULL,
  hint         varchar(300),
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  count        integer NOT NULL DEFAULT 1,
  first_at     timestamptz NOT NULL DEFAULT now(),
  last_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  CONSTRAINT dc_problems_key UNIQUE (guild_id, area, source, cause)
);
CREATE INDEX IF NOT EXISTS dc_problems_open ON dc_problems (guild_id, last_at DESC) WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS dc_health (
  guild_id  varchar(20) NOT NULL REFERENCES dc_guilds (id) ON DELETE CASCADE,
  hour      integer NOT NULL,
  area      varchar(16) NOT NULL,
  ok        integer NOT NULL DEFAULT 0,
  failed    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (guild_id, hour, area)
);

CREATE TABLE IF NOT EXISTS dc_gateway_workers (
  worker_id         varchar(80) PRIMARY KEY,
  kind              varchar(8) NOT NULL CHECK (kind IN ('go', 'api')),
  version           varchar(40) NOT NULL DEFAULT '',
  shard_count       integer NOT NULL,
  shards            jsonb NOT NULL DEFAULT '[]'::jsonb,
  forwarded         bigint NOT NULL DEFAULT 0,
  dropped           bigint NOT NULL DEFAULT 0,
  pending           integer NOT NULL DEFAULT 0,
  last_batch_ok_at  timestamptz,
  reported_at       timestamptz NOT NULL DEFAULT now(),
  -- A branded bot's session (kon-dc-ee): the one server it serves. NULL for the installation's bot.
  guild_id          varchar(20)
);
-- For a database that ran an earlier draft of this file.
ALTER TABLE dc_gateway_workers ADD COLUMN IF NOT EXISTS guild_id varchar(20);

SELECT kitsuden_rls_team('dc_problems', 'dc', 'dc-bot:view', 'dc-bot:update');
SELECT kitsuden_rls_team('dc_health', 'dc', 'dc-bot:view', 'dc-bot:update');
SELECT kitsuden_rls_team('dc_gateway_workers', 'dc', 'dc-bot:view', 'dc-bot:update');
