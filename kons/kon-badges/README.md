# kon-badges

Badges that any kon can award. An administrator keeps a catalog of badges; each one is earned by
hand (an administrator, or a bot with the right scope) or by a **rule**: an event of another kon,
with the values it must carry. kon-academy-lms shares its module, course, quiz and certificate
events, so "finished a module" or "graduated from Safety" become badges without code; a
tournament or a Discord server earns badges the same way once its kon emits an event.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| experimental | content | 0.1.0 | `/api/badges` | core `auth` |

Notes for AI agents: [AGENTS.md](AGENTS.md).

## Install

```bash
kitsuden kon add badges --enable
```

Run it inside a Kitsuden project. The kon is off by default (`defaultEnabled: false` in
`package.json`): use `--enable`, or switch it on in the admin panel (**Kons**). Restart the API
afterwards. No other kon is required, and no environment variable.

## What it adds

| Table | What it holds |
| --- | --- |
| `badges` | The catalog: `key`, `name`, `description`, `image` (a path on this site), `color`, `rule`, `active`. Read by everyone; no row security. |
| `badge_awards` | Who earned what: `badge_id`, `user_id`, `subject`, `source` (`rule` or `manual`), `event`, `reason`, `awarded_by`. Row security: the owner reads their own; writes are the system's. |

- **Rules.** `rule: { event, match, subject }`. `event` is a kon event name
  (`academy-lms:module.completed`); `match` lists payload values the event must carry, compared as
  text (`{ "courseId": "c1" }`); `subject` names the payload field that tells awards apart
  (`moduleId`: one award per module). The event must carry `userId`. Without `subject`, a badge is
  earned once.
- **Listening.** At startup, and whenever a badge with a rule is created or changed, the kon
  listens to the rule's event. The core delivers another kon's event only if that kon shares it:
  `events.subscribers["kon-badges"]` in its kon.json. kon-academy-lms 1.4.0 shares
  `module.completed`, `course.completed`, `quiz.passed`, `certificate.issued` and
  `learner.erased`.
- **Awards are made once** per badge, person and subject; a repeated event changes nothing.
  Each new award emits `badges:badge.awarded`; a revoked one, `badges:badge.revoked`.
- **Erasure follows its kon.** When kon-academy-lms erases a learner
  (`academy-lms:learner.erased`), the badges earned through academy events go too; the others
  stay. When the core deletes the account (`auth:user.deleted`, a Kitsuden with account deletion),
  every award of the person goes, those given by hand included. An administrator erases
  everything of a person with `DELETE /api/badges/users/:userId/awards`.
- **Images** are paths on this site (`/media/…`, a kon-media file), never an outside address: a
  badge is shown to every visitor, and an outside image would tell that host who looked.

## Limits

- Experimental: written and tested on PGlite, not yet used on a real site.
- Awards are private: a person sees their own, an administrator anyone's. There is no public
  profile or showcase page yet; a frontend that wants one shows what `GET /api/badges/me/awards`
  returns to its owner.
- A rule is one event with equal values. No counts ("five courses"), no time windows, no "all of
  these badges": a kon that wants those emits its own event when they happen.
- kon-esports and kon-dc emit no events yet. Until they do, their badges are awarded by hand or
  by a bot with the `kon:badges:award-badge` scope.
- A rule changed later does not re-examine past events, and a switched-off badge keeps its awards.
- No Open Badges credentials: kon-academy-lms signs its certificates; these badges are internal.

## HTTP API

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/badges/badges` | anyone | Active badges by name; an administrator also gets inactive ones and their `rule` |
| `GET /api/badges/badges/:key` | anyone | One badge and `awarded` (how many have it); 404 if inactive |
| `POST /api/badges/badges` | admin | Create a badge, with or without a rule (409 if the key is taken; 422 for a bad rule or an outside image) |
| `PATCH /api/badges/badges/:key` | admin | Change it, its rule, or switch it off (`active: false`) |
| `DELETE /api/badges/badges/:key` | admin | Delete it and its awards |
| `GET /api/badges/me/awards` | signed in | What I earned, newest first, with each badge |
| `POST /api/badges/awards` | admin, agent with `kon:badges:award-badge` | Award `badge` to `userId` (once per `subject`); 200 with `already: true` if they have it |
| `DELETE /api/badges/awards/:id` | admin | Revoke one award |
| `GET /api/badges/users/:userId/awards` | admin | Everything a person earned, with how (an access request's export) |
| `DELETE /api/badges/users/:userId/awards` | admin | Erase what a person earned (`?confirm=<the same id>`) |

## Who can do what

The policy is `badges.policy.ts` (resource `badges`):

| Action | Allowed |
| --- | --- |
| `view` | everyone |
| `manage` | an administrator, or an agent that opens the whole kon (`badges:*`, `kon:badges:*`, `admin`) |
| `earn` | any signed-in person (reads their own awards); an agent only with `kon:badges:list-my-awards` |

An agent scoped to one operation (`kon:badges:award-badge`) gets that operation only.
`delete-badge` and `erase-user-awards` are sensitive: with human approval on, an agent's call
comes back `202 KITSUDEN_E_APPROVAL_REQUIRED`.

## Configuration

No environment variables. Badges and rules are data, written through the API.

To let your kon's events earn badges, emit them with a `userId` and share them in your kon.json:

```json
"events": { "subscribers": { "kon-badges": ["esports:match.won"] } }
```

## Agents and MCP

Every operation is an MCP tool `badges__<operation>`: `badges__list-badges`,
`badges__create-badge`, `badges__award-badge`, `badges__list-my-awards`… See
[AGENTS.md](AGENTS.md).

## Tests

| File | What it covers |
| --- | --- |
| `tests/unit/kon-badges.test.ts` | Rules without a database; the catalog and who writes it; listening to rule events; awards once per subject; switched-off badges; awards by hand and by a scoped agent; row security of `badge_awards`; revoking; erasure by the academy's event and by an administrator |

```bash
pnpm vitest run tests/unit/kon-badges.test.ts
```

## License

MIT
