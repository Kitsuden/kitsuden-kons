# AGENTS.md — kon-badges

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

A catalog of badges (`badges`) and who earned them (`badge_awards`). A badge is earned by hand or
by a rule on another kon's event. The catalog is editorial (public to read); awards are personal
(row security: the owner reads their own, the system writes).

## Calling it

- **Start here.** `badges__list-badges` (as an administrator it shows each `rule`).
- **Scopes.** Reads of the catalog are public. Everything else:
  - `kon:badges:<operation>`, or the policy scope `badges:manage`;
  - everything: `badges:*` (or `kon:badges:*`).
  - A bot that awards: `["kon:badges:award-badge", "kon:badges:list-badges"]`.
- **MCP tools** (`badges__<operation>`); bodies go under `body`:
  - `badges__create-badge` `{ key, name, description?, image?: "/media/…", color?: "#rrggbb",
    rule?: { event, match?, subject? } | null, active? }` → `{ badge }` (201).
  - `badges__award-badge` `{ badge: <key>, userId, subject?, reason? }` → `{ award }` (201) or
    `{ award, already: true }` (200).
  - `badges__list-user-awards` → `{ awards: [{ id, subject, awardedAt, badge, source, event, reason }] }`.
- **Approval.** `delete-badge` and `erase-user-awards` are sensitive: with human approval on they
  come back `202 KITSUDEN_E_APPROVAL_REQUIRED`. Report it, do not retry.
- **Idempotency.** `award-badge` is safe to repeat (once per badge, person and subject).
  `create-badge` with a taken key is `409`.
- **Refused, and why.** A rule whose `event` is not `<namespace>:<name>`, `match` keys that are not
  field names, more than 10 conditions, an image that is not a path on this site (`/…`): 422.

## Map of the code

| File | Responsibility |
| --- | --- |
| `kon.json` | Manifest: tables, admin views, mount path, maturity, the events it emits. |
| `package.json` | npm package; `files` and `version` kept in sync by `pnpm kon:sync`. |
| `index.ts` | `defineKonSdk` definition; `onStartup` listens to the events active rules name. |
| `badges.routes.ts` | The 10 operations; `listenTo` / `listenToRules` (one listener per event and bus); `applyRules`; `eraseFor` and `ERASURE_EVENTS`. |
| `badges.engine.ts` | Pure: `BadgeRuleSchema`, `earnedBy` (who earns what from one event). |
| `badges.policy.ts` | Policy `badges`: `view`, `manage`, `earn`. |
| `badges.schema.ts` | Drizzle tables. |
| `migrations/0001_badges.sql` | Both tables, the once-per-subject index, row security of `badge_awards`. |
| `tsconfig.json` | Extends `../../tsconfig.kons.json`. |

## Rules that must hold

- **Awards are written by the system only.** Row security lets an owner read, never write, their
  awards; routes write as the system after the operation's permission let the caller in. Guard:
  `tests/unit/kon-badges.test.ts`.
- **Once per badge, person and subject** (unique index): repeat events and repeat calls change
  nothing.
- **Rule events run outside the emitting request** (`ctx.db.background`), as the system, in their
  own transaction: a failed award never fails the request that emitted the event.
- **Nothing outside.** A badge's image is a path on this site; never accept an outside address.
- **Erasure follows its kon**: `ERASURE_EVENTS` maps an erasure event to the prefix of the events
  whose awards it erases. Add an entry when another kon starts erasing people. The core's
  `auth:user.deleted` maps to `""`: every award of the person, manual ones included.

## Changing it

- A new table or column: a new migration (`0002_…`), never edit `0001`; the schema in
  `badges.schema.ts`; the table in `kon.json`.
- A new operation: in `badgesOperations`, in the README's HTTP API table and in
  `authorization-matrix.kons.json`.
- Run `pnpm kon:sync` after changing files or the version.

## Tests

```bash
pnpm vitest run tests/unit/kon-badges.test.ts
```
