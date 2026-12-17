# kon-members

Paid memberships for a Kitsuden site: membership tiers, members, and an access check that other
kons (a blog, an academy, a downloads area) call to decide whether a reader may see a piece of
content. Since 2.0.0 the reader is a Kitsuden account: the core signs them in (a magic link with
`KITSUDEN_SIGNUP=readers`), and a member is what this kon keeps about that account.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| stable (tier `essential`) | core | 2.0.0 | `/api/members` | — (core `auth`; optional: kon-payments, kon-newsletter) |

## Install

```bash
kitsuden kon add members --enable
```

`package.json` has `defaultEnabled: false`, so pass `--enable` (or switch the kon on in the admin
panel, **Kons**). Restart the API afterwards. No other kon is required; with kon-payments installed,
paid subscriptions grant access by themselves (see [Paid access from kon-payments](#paid-access-from-kon-payments)).

For readers to create their own account, set `KITSUDEN_SIGNUP=readers` in the API (a core with that mode: not in
a release yet): a magic link to a new address creates an account with the role `user`, while
password sign-up stays closed. The link goes through the host's mailer.

**Upgrading from 1.x.** The kon's own sign-in (`/signin`, `/signin/verify`, `/signout`, the
`kitsuden_member` cookie) is gone: the site's sign-in page asks the core's magic link
(`/api/auth/sign-in/magic-link`) instead. Existing members are kept and linked to the account
with the same verified address the first time it signs in. `member_signins` and
`member_sessions` stay in the database, no longer written.

## What it adds

A reader is a Kitsuden account with the role `user`; nothing a reader does here gives them
backoffice permissions. Their member is found by `authUserId`, and linked or created the first
time (on the core's `auth:user.created` event, or on their first `GET /api/members/me`):

- an existing member with the same address and no account is linked, only when the account's
  address is verified (a social provider may hand over one nobody proved);
- otherwise a member is created (`source: "account"`, not subscribed to the newsletter);
- an agent, or an account whose address is not verified, has no member.

Tables (from `kon.json`, created by `migrations/0001_members.sql`):

| Table | What it holds |
| --- | --- |
| `member_tiers` | Membership levels: `slug`, `name`, `level` (0-100), monthly and yearly price in cents, `currency` (default `EUR`), `benefits`, `visible`, `active`. |
| `members` | Readers: unique `email` (stored lower-case), `name`, `status` (`free`, `paid`, `comped`, `canceled`), `newsletterSubscribed`, `source`, `labels`, internal `note`, `authUserId` (the reader's Kitsuden account; empty only for a member nobody has signed in as yet, such as an import). |
| `member_access` | Access grants: member, tier, `source` (`subscription`, `comp`, `manual`, `import`), optional `subscriptionId`, `startsAt`, `endsAt` (null = no end), `revokedAt`. Revoking keeps the row as history. |
| `member_signins` | Before 2.0.0: the kon's own sign-in links (hashed). No longer written. |
| `member_sessions` | Before 2.0.0: the kon's own reader sessions (hashed). No longer written. |

How access is decided (`members.access.ts`, pure functions):

- Content declares `visibility`: `public` (anyone), `members` (any signed-in reader, free tier
  included) or `paid` (a live grant to a tier whose `level` is at least `minTierLevel`, default 1).
- A reader's level is the highest level among their live grants. A grant is live when it has
  started, has not ended (the end instant itself no longer counts) and is not revoked.
- An unknown `visibility` value is treated as `paid`, never as `public`.
- `gateBlocks` and `gateHtml` cut gated content on the server, keeping only the first N blocks or
  paragraphs, so hidden content is never sent to the client.

### Paid access from kon-payments

On startup the kon listens on the core event bus to kon-payments' subscription events
(`payment:subscription.created`, `.updated`, `.canceled`, `.payment_succeeded`, `.payment_failed`,
`payment:payment.failed`, `payment:payment.refunded`). Nothing is imported from kon-payments; without
it, no event arrives. Each event goes through `syncPaymentSubscription`:

- The member is the one whose `authUserId` is the paying CMS account. A payment is never matched to
  a member by e-mail; an event with no linked member changes nothing and is logged.
- The tier comes from `MEMBERS_PLAN_TIERS` (`planId:tierSlug` pairs). An event without a plan (a
  cancellation, a refund) keeps the tier of the grant that subscription already has. A plan not in
  the list grants nothing and is logged.
- `syncSubscriptionAccess` then writes the grant, idempotent by `subscriptionId`: `active` and
  `trialing` grant access until the end of the paid period; a `canceled` subscription keeps access
  until that period ends; anything else revokes the grant (the row stays as history).
- The member's `status` follows: `paid` while the subscription pays; when it is cancelled,
  `canceled` (or `paid`/`comped` if another live grant remains); when it lapses for non-payment,
  `free` (with the same exception).

`syncSubscriptionAccess`, `syncPaymentSubscription` and the pure rule `grantFromSubscription` are
exported for code that runs on the server.

### The newsletter, with kon-newsletter

A reader turns the newsletter on or off with `PATCH /api/members/me`. The change is announced
(`members:newsletter.subscribed` / `.unsubscribed`, with `{ memberId, userId, email, name }`) and
kon-newsletter follows it: subscribed with the consent sealed then, or unsubscribed and
suppressed. When the reader leaves from an email's unsubscribe link (or the provider reports a
complaint), kon-newsletter announces `newsletter:member.unsubscribed` and the member's flag turns
off. When someone confirms the public form (`newsletter:member.subscribed`), the member with that
address, if any, is marked subscribed. And someone who subscribed through the form before having
an account is tied to it when they make one with a verified address
(`newsletter:member.linked`): their member is created or linked already subscribed. What arrives
from kon-newsletter only sets the flag, and is not announced back. Neither kon imports the other.

## Limits

- It charges nobody. Paid access comes only from kon-payments events mapped in `MEMBERS_PLAN_TIERS`;
  without kon-payments, a paid tier is given by hand (`gift-access`). A tier's price is what the
  pricing page shows: nothing checks it against the amount the payment plan charges.
- It signs nobody in: that is the core's (`KITSUDEN_SIGNUP=readers` for readers to create their
  own account). An account whose address is not verified has no member, so no paid access.
- A member who was never linked to an account (an import, a press contact) gets paid access only
  once someone signs in with that address.
- No route deletes a member or edits a tier; a reader changes only their name and newsletter
  choice, and cannot delete or export their own record. The staff list is 50 per page, newest
  first, with no search.
- The newsletter choice travels by events after commit: a reader who turns it on and off within
  the same instant may leave kon-newsletter one step behind until the next change.
- Nothing is deleted on a schedule: grants are revoked and the rows stay. The tables of the old
  sign-in (`member_signins`, `member_sessions`) are kept until a later release drops them.

## HTTP API

All paths are under `/api/members`. "Reader" means the Kitsuden account of the request's session.

Reader portal:

| Route | Who may call it | What it does |
| --- | --- | --- |
| `GET /api/members/tiers` | Anyone | Active, visible tiers ordered by level, with prices and benefits. Whole (declared `unpaginated`). |
| `GET /api/members/me` | Anyone | The signed-in reader: public profile, `level` and the highest tier that level reaches. Links or creates the member the first time. `{ data: null }` without a session, for an agent, or for an unverified address. |
| `PATCH /api/members/me` | A signed-in reader | Body `{ name?, newsletterSubscribed? }` (nothing else: 422). Changes them and announces a newsletter change. 401 without a session; 404 for an account with no member. |
| `POST /api/members/gate` | Anyone | Body `{ visibility, minTierLevel? }`. Returns `{ allowed, reason?, viewerLevel, requiredLevel }` for the signed-in reader. `reason` is `anonymous`, `needs-paid` or `needs-higher-tier`. |

Backoffice (needs a CMS session or an agent key):

| Route | Who may call it | What it does |
| --- | --- | --- |
| `GET /api/members/admin/members` | Staff | All members, newest first, 50 per page (`?page=`). |
| `GET /api/members/admin/members/:id` | Staff | The full member record (with `note`) and its grants. 404 for anyone else. |
| `POST /api/members/admin/tiers` | Admin | Creates a tier. 201 with the row; 409 if the slug exists. |
| `POST /api/members/admin/access/comp` | Staff | Body `{ memberId, tierId, endsAt? }`. Adds a `comp` grant and sets the member's status to `comped`. |
| `POST /api/members/admin/access/revoke` | Staff | Body `{ memberId, tierId }` (both required, 400 otherwise). Sets `revokedAt` on every live grant of that member for that tier. |

There are no routes to edit or delete members or tiers.

## Who can do what

The policy file is `members.policy.ts`. It governs the backoffice only; a reader's access to
content is decided by `members.access.ts` and never goes through it.

| Role | Can |
| --- | --- |
| Anonymous | `tiers`, `me` (null) and `gate` (as anonymous). |
| Reader (any signed-in account) | The portal routes, as themselves. Nothing in the backoffice: 403 on lists and writes, 404 on a member record. |
| Editor | List and read members, give and revoke access (resource `member`: `view`, `create`, `update`). Cannot create tiers. |
| Admin | Everything above, plus creating tiers (resource `member-tier`) and the `delete` action of `member` (no route uses it yet). |
| Agent | As staff with `members:*`, `kon:members:*` or `admin` (as admin for tiers too). Narrower: `member:view`, `member:update`, `member-tier:create`, or the fine scope of the operation. |

Row security (`migrations/0006_english_rls.sql`, `0007_fine_scope_rls.sql`):

- `members` and `member_access`: the system, human admins and editors, and agents with
  `member:view|create|update|delete`, `members:*`, `kon:members:*` or `admin`. A fine scope opens
  the rows its operation touches: `kon:members:list-members` and `kon:members:get-member` read
  `members` (`get-member` also reads `member_access`), `kon:members:gift-access` writes both, and
  `kon:members:revoke-access` writes `member_access`. A deny of the scope or of `members:*` wins.
  Everyone else sees no rows, which is why a member record answers 404 rather than 403.
- `member_signins` and `member_sessions`: the system only (no longer written).
- The portal routes run as the system, limited to the member of the session's account.
- `member_tiers` has no row security: tiers are public.

The policy lets a CMS account read the member linked to it (`authUserId`), but row security on
`members` does not, so in practice that account gets 404 too.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `MEMBERS_PLAN_TIERS` | empty | Comma-separated `planId:tierSlug` pairs (`price_123:supporter,price_456:pro`): which tier each kon-payments plan grants. Read on each event. Empty: payments grant no tier. |
| `KITSUDEN_SIGNUP` (core) | `closed` in production | `readers` lets readers create their own account by magic link (role `user`). |

Events: emits `members:newsletter.subscribed` and `members:newsletter.unsubscribed` (only
kon-newsletter may listen, `kon.json` `events.subscribers`); listens to `auth:user.created`,
`newsletter:member.subscribed`, `.linked`, `.unsubscribed` and kon-payments' subscription events.

## Agents and MCP

Each operation has an MCP tool `members__<op>` and a fine scope `kon:members:<op>`.

| Operation | Route | MCP tool | Writes |
| --- | --- | --- | --- |
| `list-plans` | `GET /api/members/tiers` | `members__list-plans` | no |
| `check-access` | `POST /api/members/gate` | `members__check-access` | no |
| `list-members` | `GET /api/members/admin/members` | `members__list-members` | no |
| `get-member` | `GET /api/members/admin/members/:id` | `members__get-member` | no |
| `create-plan` | `POST /api/members/admin/tiers` | `members__create-plan` | yes |
| `gift-access` | `POST /api/members/admin/access/comp` | `members__gift-access` | yes |
| `revoke-access` | `POST /api/members/admin/access/revoke` | `members__revoke-access` | yes, sensitive |

`get-reader` and `update-reader` are not MCP tools: they are the reader's own, from their browser
session, and an agent is not a reader. Through MCP, `check-access` therefore always answers for
an anonymous reader.

`revoke-access` is marked sensitive: when human approval is on, an agent's call comes back
`202 KITSUDEN_E_APPROVAL_REQUIRED` until an admin approves it. An admin can turn approval on for
other operations too. Details for agents: [AGENTS.md](AGENTS.md).

## Tests

| File | Covers |
| --- | --- |
| `tests/unit/members-access.test.ts` | Grant validity, levels, `canAccess`, `gateBlocks`, `gateHtml`, `grantFromSubscription`. |
| `tests/unit/kon-members-routes.test.ts` | Routes: tiers, the reader as an account (linking only by a verified address, none for an agent, no newsletter opt-in, the old sign-in gone), `PATCH /me` and its events, `/gate`, `syncSubscriptionAccess`, backoffice refusals, `auth:user.created` and `newsletter:member.unsubscribed`. |
| `tests/unit/members-newsletter-bridge.test.ts` | With kon-newsletter on one bus: subscribe and unsubscribe follow, suppressions, the unsubscribe link back to the member, a form subscriber who makes an account, a confirmed form. |
| `tests/unit/kon-members-fine-scopes.test.ts` | Agents with only a fine scope list, read, gift and revoke; a read-only fine scope cannot write; a deny wins. |
| `tests/unit/kon-members-payments-sync.test.ts` | kon-payments events through the event bus grant, keep and revoke access; `MEMBERS_PLAN_TIERS`; member status `paid`, `canceled`, `free`. |
| `tests/unit/effective-agents-in-kons.test.ts` | Agents with `admin`, `members:*` or `member:view` list members; row security with a deny. |
| `tests/guards/rls-kon-personal-data.test.ts` | Row security on the member tables. |

```bash
pnpm vitest run tests/unit/members-access.test.ts
pnpm vitest run tests/unit/kon-members-routes.test.ts
pnpm vitest run tests/unit/members-newsletter-bridge.test.ts
```

## License

MIT
