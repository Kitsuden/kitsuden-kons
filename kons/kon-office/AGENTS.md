# AGENTS.md — kon-office

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Keep it true when the kon changes.

## What it is

An oversight view of the agents: one desk per agent in the panel, live. It stores only where each
agent sits and how it is drawn (`office_desks`); everything else it shows is read from the core
(agents, runs, approvals, the `agents:activity` channel) and from kon-agile, with the viewer's own
session. It never runs, approves or stops an agent, and it never reads a run's input or output or a
proposal's body for the floor.

Fields (the same in `office.schema.ts`, `migrations/0000_initial.sql` and `Place` in
`office.routes.ts`; a change goes to all three, plus a new migration):

| Field | Column | Type | SQL | Required |
| --- | --- | --- | --- | --- |
| `agentId` | `agent_id` | string, `[A-Za-z0-9_-]{1,64}` | `varchar(64)`, primary key | yes |
| `seat` | `seat` | integer 0-99 | `smallint`, unique when set | no (nullable) |
| `look` | `look` | one of `LOOKS` | `varchar(32)` | no (nullable) |

## Calling it

- Every route needs the team: an admin or editor session, or a key with `office:*`, `kon:office:*`
  or the operation's fine scope (`kon:office:list-desks`, `kon:office:place-desk`,
  `kon:office:reset-desk`). There is no public read.
- No MCP tools: the operations are excluded from MCP on purpose (the floor is for people).
- `PUT /api/office/desks/:agentId` with `{ "seat": 3 }` swaps with whoever sat there. Unknown fields,
  a seat outside 0-99 or an unknown look are a 422. An id that cannot be an agent's is a 404.
- A write held for human approval answers `202 KITSUDEN_E_APPROVAL_REQUIRED`: report the proposal,
  do not retry.

## Map of the code

- `kon.json` — manifest: version, tables, mount path, the admin view. The single source.
- `index.ts` — the kon definition; reads version, tables and the view from `kon.json`.
- `office.routes.ts` — the three operations (REST route and OpenAPI entry each).
- `office.policy.ts` — the team may view, update and delete desks.
- `office.schema.ts` — the drizzle table and `LOOKS`.
- `migrations/` — numbered SQL, with the table's row security (`kitsuden_rls_team`).
- `admin-src/` — the two custom screens (Svelte 5 + tallao), built to `admin/`; `kon.json` also
  declares a generic screen, `seats`, the panel's own table over `office_desks`:
  - `OfficeRoom.svelte` — `<office-room>`, the "Office" screen (default) → `admin/office-room.js`.
  - `OfficeFloor.svelte` — `<office-floor>`, the "Desks" screen → `admin/office-floor.js`.
  - `Root.svelte` — what both elements share: API base, language, motion level.
  - `office.svelte.ts` — the reads, the realtime socket and the timers, for both screens.
  - `Room.svelte` — the pixel-art room on tallao's Stage, and the "Lately" list.
  - `Floor.svelte` — the grid of AgentDesk cards.
  - `DeskSheet.svelte` — one agent's details and Arrange.
  - `floor.ts` — the rules (what a desk says, live events, seats), pure and tested.
  - `room.ts` — where each desk stands in the room, and the activity lines, pure and tested.
  - `sprites.ts` — the pixel art as text for tallao's PixelSprite, Kitsuden's own.
  - `labels.ts` — the view's words in English and Spanish; `Lang.svelte` sets tallao's.
  - `realtime.ts` — the core's WebSocket client (copied from kon-koe).
  - `ui/` — the shared view shell (copied from kon-crm). tallao comes from npm (`"tallao"`).

## Rules that must hold

- Tables are created by migrations only, never at runtime.
- The floor plan is team only: it says which agents exist. No public read, ever.
- `updated_by` is stored and never answered.
- The view keeps only ids, names and statuses from what it reads (`floor.ts` maps every read).
  Never show a run's input or output, a prompt or a proposal's body on the floor.
- Oversight only: no button here runs, approves, rejects or stops an agent. Approvals happen in
  the core's inbox; the sheet links to it.
- A state is never colour alone (lamp shape, monitor glyph and a word), and no ambient loop runs at
  the calm motion level.
- The room's art stays Kitsuden's own (sprites.ts): never copy another product's sprites, tiles or
  layout.
- tallao is the npm package (root devDependency, `catalog:` in `pnpm-workspace.yaml`); a newer tallao is a catalog bump, then `pnpm build:admin`.

## Changing it

- Schema change: edit `office.schema.ts` and add the next numbered migration. Never edit an
  applied migration.
- View change: edit `admin-src/`, then `pnpm check:admin kon-office` and
  `pnpm build:admin kon-office` (the built `admin/office-room.js` and `admin/office-floor.js`
  are committed).
- New file next to `index.ts`: run `pnpm kon:sync` (package.json `files`).
- Behaviour change: bump `version` in `package.json` and run `pnpm kon:sync` (it copies it
  to `kon.json`).
- A new route goes into `authorization-matrix.kons.json` with its level.

## Tests

`pnpm test -- kon-office` (routes, floor rules, room layout and sprites).
