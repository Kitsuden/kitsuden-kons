# AGENTS.md — kon-members

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

Paid memberships: tiers, members and the access decision for gated content. Since 2.0.0 a
reader is a Kitsuden account (the core signs them in; `KITSUDEN_SIGNUP=readers` lets readers make
one by magic link) and a member is what this kon keeps about that account (`authUserId`). Mounted at `/api/members`. Stable, tier
`essential`: other kons and sites depend on its routes and on `members.access.ts`.

## Calling it

Scopes for an agent key:

- Read the member base: `members:*`, `kon:members:*`, `member:view`, or `admin`.
- Give or revoke access: `members:*`, `kon:members:*`, `member:update`, or `admin`.
- Create a tier: `members:*`, `kon:members:*`, `member-tier:create`, or `admin`.
- Fine scopes per operation: `kon:members:list-members`, `kon:members:get-member`,
  `kon:members:create-plan`, `kon:members:gift-access`, `kon:members:revoke-access`. Each opens
  its route and the rows that operation touches (`migrations/0007_fine_scope_rls.sql`): the two
  read scopes read, `gift-access` and `revoke-access` write. A read scope never writes.
- A deny wins: `!members:*` closes the kon even for a key with `admin`, in the application and in
  row security.

MCP tools (`members__<op>`):

| Tool | Returns |
| --- | --- |
| `members__list-plans` | `{ data: [tier] }`: active, visible tiers by level. |
| `members__check-access` | `{ data: { allowed, reason?, viewerLevel, requiredLevel } }`. An agent is not a reader, so this answers for an anonymous reader. |
| `members__list-members` | A page of 50 members (`?page=`), newest first, with internal notes. |
| `members__get-member` | `{ data: member, grants: [grant] }`. |
| `members__create-plan` | `{ data: tier }` (201). |
| `members__gift-access` | `{ ok: true }`. |
| `members__revoke-access` | `{ ok: true }`. Sensitive: may come back `202 KITSUDEN_E_APPROVAL_REQUIRED`. Report the proposal to the human and do not retry. |

Other things to know:

- 404 on `GET /api/members/admin/members/:id` means the member does not exist or row security hides
  it from you; the two are not told apart.
- `create-plan` returns 409 when the slug exists; `gift-access` declares 409 when the member or the
  tier does not exist (foreign keys).
- `revoke-access` is idempotent (it only touches live grants). `gift-access` and `create-plan` are
  not: send an `idempotency_key` (MCP) or `Idempotency-Key` header (REST) if you may retry, or
  `gift-access` adds a second grant.
- Refused or impossible on purpose: signing a reader in (the core does it); reading or changing a
  reader's own profile (`get-reader`, `update-reader` are theirs, from their browser session, not
  MCP tools); deleting members or editing tiers (no route); recording a gift as a payment
  (`gift-access` always writes `source = comp`).

## Map of the code

| File | Responsibility |
| --- | --- |
| `index.ts` | Kon definition (`defineKonSdk`), re-exports, `membersEvents`, registers the policy on startup, `listenToPayments` (kon-payments subscription events) and `listenToAccounts` (`auth:user.created`, `newsletter:member.subscribed`, `.linked`, `.unsubscribed`). |
| `operations.ts` | `KON_ID`, the operation registry shaped like a router, `onMembers()` permission helper. |
| `members.routes.ts` | All nine operations, `MEMBER_EVENTS`, `publicMember()` projection. The reader is the operation's `user`. |
| `members.policy.ts` | Backoffice policies `member` and `member-tier`. |
| `members.access.ts` | Pure access logic: `isGrantActive`, `viewerLevel`, `canAccess`, `gateBlocks`, `gateHtml`, `grantFromSubscription`. |
| `members.service.ts` | Database work: members, `memberForAccount` (link or create by a verified address), `updateReader`, `newsletterJoined`, `newsletterLeft`, grants, `syncSubscriptionAccess`, `syncPaymentSubscription`, `planTiers` (`MEMBERS_PLAN_TIERS`), `compAccess`, `revokeAccess`. |
| `members.schema.ts` | Drizzle tables and enums. |
| `migrations/` | SQL migrations `0001`-`0007` and `history.json`. |
| `kon.json`, `package.json`, `tsconfig.json` | Manifest, package, compiler settings. |

## Rules that must hold

| Rule | Where | Guarded by |
| --- | --- | --- |
| No sign-in of its own: no `/signin` route, no cookie, no rate limit to keep. The reader is the session's account. | `members.routes.ts`, `index.ts` | `tests/guards/kon-http-declarations.test.ts`, `kon-members-routes.test.ts` |
| An account is linked to an existing member, or gets a new one, only when its address is verified; never an agent; an address already linked to another account is never claimed. | `members.service.ts` `memberForAccount` | `kon-members-routes.test.ts` ("the reader is a Kitsuden account") |
| A new member is never subscribed to the newsletter (`newsletterSubscribed: false`, although the column defaults to true); only the reader's own `PATCH /me` turns it on. | `members.service.ts` | `kon-members-routes.test.ts` |
| A newsletter change is announced once per change; what arrives from kon-newsletter (`newsletter:member.subscribed`, `.linked`, `.unsubscribed`) only sets the flag and is not announced back. | `members.routes.ts`, `index.ts` | `kon-members-routes.test.ts`, `tests/unit/members-newsletter-bridge.test.ts` |
| Portal responses use `publicMember()`: no `note`, `source` or `labels`. | `members.routes.ts` | `kon-members-routes.test.ts` |
| Unknown `visibility` is treated as `paid`; the end instant of a grant no longer grants; the level is the maximum of live grants. | `members.access.ts` | `tests/unit/members-access.test.ts` |
| Gated content is cut on the server and the input is never mutated. | `members.access.ts` | `members-access.test.ts` |
| Grants are revoked, never deleted; subscription sync is idempotent by `subscriptionId`. | `members.service.ts` | `kon-members-routes.test.ts` |
| kon-payments is followed only through the event bus (no import). A payment reaches a member only through `authUserId`, never by e-mail; the tier only through `MEMBERS_PLAN_TIERS`, never from checkout metadata. A cancelled subscription sets the member `canceled` unless another live grant remains. | `index.ts` `listenToPayments`, `members.service.ts` | `tests/unit/kon-members-payments-sync.test.ts` |
| Being a reader never grants backoffice rights: an ordinary account gets 403/404 there. | `members.policy.ts` | `kon-members-routes.test.ts` ("backoffice with any account") |
| Row security: `members`/`member_access` for the team and the operations' fine scopes, `member_signins`/`member_sessions` for the system only. Portal routes use `ctx.db.asSystem` and touch only the member of the session's account. | `migrations/0006_english_rls.sql`, `0007_fine_scope_rls.sql` | `tests/guards/rls-kon-personal-data.test.ts`, `tests/unit/effective-agents-in-kons.test.ts`, `tests/unit/kon-members-fine-scopes.test.ts` |
| Policies use `isEffectiveStaff`/`isEffectiveAdmin`, never `role === "admin"`, so agents with `members:*` see rows. | `members.policy.ts` | `effective-agents-in-kons.test.ts` |

## Changing it

- New migration: the next number in `migrations/` (now `0008_…`). Never edit an applied one: the
  runner checks checksums, and `migrations/history.json` lists the accepted older checksums
  (`previousChecksums`) and the old file names of renamed migrations (`renamed`). Add an entry
  there only when you rename a file.
- Row security policies are dropped and recreated by name; use the core helpers
  (`kitsuden_rls_team` and friends) as `docs/kons/README.md` in the core describes.
- New file at the kon root: run `pnpm kon:sync` (updates `package.json` `files` and `kon.json`).
- Behaviour change: bump `version` in `package.json` and run `pnpm kon:sync`, which copies it to `kon.json` (`index.ts` reads it from there).
- Operation ids are part of the contract (MCP tool, fine scope, stored agent keys). Do not rename
  one; `0005_english_names.sql` shows what a rename costs.
- Keep `members.access.ts` free of database and clock access (`now` is a parameter).
- `member_signins` and `member_sessions` are no longer written (2.0.0). Dropping them is a
  migration of its own, with the kon.json `tables` entries, in a later release.

## Tests

```bash
pnpm vitest run tests/unit/members-access.test.ts        # after touching members.access.ts
pnpm vitest run tests/unit/kon-members-routes.test.ts    # routes, service, policy
pnpm vitest run tests/unit/members-newsletter-bridge.test.ts   # with kon-newsletter
pnpm vitest run tests/unit/effective-agents-in-kons.test.ts      # policy or RLS
pnpm vitest run tests/unit/kon-members-fine-scopes.test.ts       # fine scopes and RLS
pnpm vitest run tests/unit/kon-members-payments-sync.test.ts     # kon-payments events → grants
pnpm vitest run tests/guards/rls-kon-personal-data.test.ts       # migrations
pnpm vitest run tests/guards/kon-docs.test.ts -t "kon-members"   # these docs
```
