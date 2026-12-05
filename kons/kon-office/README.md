# kon-office

An office for your agents: each agent drawn as a character at its desk, showing what it is doing
now, what waits for a human's approval and how its last runs went. Oversight only: nothing here
runs, approves or stops an agent.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| experimental | business | 0.1.0 | `/api/office` | a Kitsuden core with the `agents:activity` channel |

Off by default (`defaultEnabled: false`), as every `specialized` kon.

## Install

Inside a Kitsuden project: `kitsuden kon add office`, then restart the API. The panel shows
**Office** under Tools, with three screens. Without the core's `agents:activity` channel (Kitsuden's
`docs/agents/activity.md`) the floor still works and re-reads every 30 seconds.

## What you see

The kon has three screens in the panel, under Tools → Office:

- **Office** (the default; a custom screen, `<office-room>`): the agents in a pixel-art room. Each
  agent sits at its desk in pods of four, under a wall with the work board (queued and running
  kon-agile work and pending approvals; without kon-agile, agents working and pending approvals),
  a window and the live screen; the lounge is at the bottom.
  The room scales in whole steps so the pixels stay sharp, and it zooms (buttons, Ctrl/⌘ + wheel,
  keys) and pans. Under it, **Lately** lists runs and proposals as they happen.
- **Desks** (a custom screen, `<office-floor>`): the same agents as cards, one per agent, for a
  narrow panel or a screen reader.
- **Seats** (a generic screen, the panel's own table over `office_desks`): who sits where and how
  each one is drawn, as rows. Its `titleField` is `agent_id`, the table's key, so each row says
  whose desk it is.

A desk says one of: switched off, waiting for approval (with how many proposals), working, a write
was blocked, the last run failed, finished, or idle. The state is never colour alone: the monitor
shows a glyph of its own shape, a bubble or a lamp says it in words, and each desk is a button
named "Atlas: Working. Open the desk".

Both custom screens read, with the viewer's own session:

- the core's realtime channel `agents:activity` (ids and statuses only), so a desk changes the
  moment a run starts or ends, a proposal arrives or is decided, or a write is blocked;
- the agents and their last five runs (status, duration and time only; admins);
- the pending proposals of the approvals inbox (admins and editors);
- the queued and running kon-agile work per agent, when the panel's registry lists kon-agile
  (read once a page; a kon that is not installed is never called).

An editor sees the agents that have a proposal, a desk or queued work, and their live events except
blocked writes; an admin sees every agent and its runs. A click on a desk opens its details, with a
link to the approvals inbox, and **Arrange**: which desk number it sits at and how it is drawn.

Labels follow the panel's language (English or Spanish, from `<html lang>`). Motion is calm: no
ambient loop (typing, a scrolling screen, a floating bubble) unless the page sets
`data-tallao-motion="full"`; reduced motion stills everything. The room's art is Kitsuden's own,
drawn as text in `admin-src/sprites.ts`: no image files.

## What it adds

Table `office_desks`, created by `migrations/0000_initial.sql` with its row security. It stores only
where each agent sits and how it is drawn:

| Field | Column | Type | SQL | Required |
| --- | --- | --- | --- | --- |
| `agentId` | `agent_id` | string, `[A-Za-z0-9_-]{1,64}` | `varchar(64)`, primary key | yes |
| `seat` | `seat` | integer 0-99, one agent per desk | `smallint` | no (nullable) |
| `look` | `look` | `bot`, `headphones`, `cap`, `glasses`, `bun` or `beanie` | `varchar(32)` | no (nullable) |

It also keeps who moved the desk last (`updated_by`), which no route returns.

## Limits

- Experimental, and oversight only: nothing here runs, approves or stops an agent. Approving is in the
  core's approvals inbox.
- At most 100 desks (numbered 1 to 100), one agent at each.
- The last runs are read for the first 60 agents only, five per agent; a desk past those shows none.
  Queued kon-agile work is counted from the first 20 projects.
- Without the core's `agents:activity` channel nothing is live: the screens re-read every 30 seconds.
  With it, a full re-read every 2 minutes at most corrects any event that was missed.
- Labels in English and Spanish only.

## HTTP API

| Route | Who |
| --- | --- |
| `GET /api/office/desks` | admin, editor, or an agent with this kon's scope |
| `PUT /api/office/desks/:agentId` | admin, editor, or an agent with this kon's scope |
| `DELETE /api/office/desks/:agentId` | admin, editor, or an agent with this kon's scope |

`PUT` takes `{ seat?, look? }`; a field left out keeps its value and `null` clears it. Taking a desk
that another agent holds swaps the two. `DELETE` forgets the desk and answers 204 every time. An id
that cannot be an agent's is a 404.

## Who can do what

`office.policy.ts` decides, and row security checks again: the team (admin and editor) reads and
arranges the desks, and so does an agent whose key carries this kon's scope. Anonymous visitors and plain accounts get 401 and 403: the floor plan says which
agents exist.

## Configuration

None.

## Agents and MCP

No MCP tools: the routes are for people in the panel (`mcp: { exclude }`). An agent with an API key
and `office:*` may still call the REST routes. See [AGENTS.md](AGENTS.md).

## Tests

`tests/unit/kon-office.test.ts` (the routes on PGlite with row security),
`tests/unit/kon-office-floor.test.ts` (the floor's rules) and `tests/unit/kon-office-room.test.ts`
(the room's layout, the activity list and the sprites); `pnpm test -- kon-office`. The core's
channel is tested in Kitsuden (`tests/unit/agent-activity.test.ts`).

## License

MIT
