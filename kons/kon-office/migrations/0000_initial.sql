-- kon-office — initial schema
-- ============================================================================
-- A kon's tables are created HERE, never from code: the API connects with a role without the
-- CREATE privilege (which is what makes row security effective). Applied by `pnpm db:migrate`,
-- by `kitsuden kon add`, or by the panel when the kon is switched on.
--
-- A migration that was applied is history: to change the table, add 0001_<what>.sql.
--
-- The office keeps ONE thing of its own: where each agent sits and what it looks like. What an
-- agent is doing comes live from the core (`agents:activity`) and is never stored here.

CREATE TABLE IF NOT EXISTS office_desks (
  -- agent_identities.id. No foreign key: the core owns that table, and a desk left by a deleted
  -- agent is simply not drawn.
  agent_id    varchar(64) PRIMARY KEY CHECK (agent_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Position on the floor, from the top left, row by row. NULL: the next free desk.
  seat        smallint CHECK (seat BETWEEN 0 AND 99),
  -- One of the looks tallao's AgentDesk draws (office.schema.ts → LOOKS). NULL: from the id.
  look        varchar(32) CHECK (look ~ '^[a-z][a-z0-9-]{0,31}$'),
  updated_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Two agents never share a desk.
CREATE UNIQUE INDEX IF NOT EXISTS office_desks_seat_idx ON office_desks (seat) WHERE seat IS NOT NULL;

-- Row security, with the core's helpers (agent-functions.sql), so the database says the same as
-- office.policy.ts even if a query forgets a filter: the team (admin, editor), the system, and an
-- agent with `office-desk:view` (read) or `office-desk:update` (write), or the whole kon
-- (`office:*`, `kon:office:*`). Nobody else, signed in or not, reads or writes a desk.
SELECT kitsuden_rls_team('office_desks', 'office', 'office-desk:view', 'office-desk:update');
