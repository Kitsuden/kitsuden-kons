# Changelog

Each kon has its own version in its `package.json` (copied to `kon.json` by `pnpm kon:sync`) and
its maturity in the table of the [README](README.md). This file records releases of the repository.

## Unreleased

- **The kons ship their own admin screens** (needs a Kitsuden panel that loads element views; the
  core drops its copies in Kitsuden/kitsuden, branch feat/kon-views-out-of-core). Each screen the
  core's panel carried for these kons is now an element view built from the kon's `admin-src/`
  (`node scripts/build-admin.mjs <kon>`), with its test in `tests/unit/kon-*-admin-view.test.ts`:
  - **kon-blog 2.2.0:** `<blog-posts>`, the post list and editor (markdown and quick editors, live
    preview, SEO, scheduling, media picker, promote from a dataset, autosave). Removing the last
    tag is now saved, From Dataset no longer writes a URL as the featured image or invents tag
    ids, a post that failed to load cannot be saved, and the live preview is escaped. Blocks are
    shown and saved as they are, but not edited here yet: the block editor is the core's.
  - **kon-games 2.3.0:** `<games-collections>`: games, collections, platforms and tags.
  - **kon-conta 1.3.0:** `<conta-journal-form>`, `<conta-reports>`, `<conta-disbursement-form>`
    and `<conta-template-form>`, now calling the kon's own routes with its payloads (amounts,
    counterparty, journal types, template rules). A form opens the record named in `params`.
  - **kon-dms 2.2.0:** `<dms-documents>`: documents, templates, folders, notifications and
    statistics, with the detail drawer, plus upload and download of each version's files.
  - **kon-newsletter 1.3.0:** `<newsletter-admin>`: campaigns, members, suppressions, segments.
  - **kon-directory 1.2.0:** a new `org-chart` view, `<directory-org-chart>`, which was a page of
    the core's panel.
  - Update these kons before the core that drops its copies, or their tabs come up empty.

- **The kons declare the rules the core held for them** (needs Kitsuden with `http` in kon.json,
  Kitsuden/kitsuden#87). The core no longer names the kons of this
  repository:
  - **Role gates** (`http.gates` in kon.json) come from the core's `ADMIN_ONLY_ROUTES`, rule for
    rule: blog, games, streamers, esports, cardsim, autobattler, crm, directory, booking and dms.
  - **Own body limit** (`http.ownBodyLimit`): academy, dms, koe and vlkr.
  - **kon-members 1.0.4** limits its sign-in link to 5 per hour, fail-closed (`rateLimits`).
  - **kon-blog 2.1.0** serves `GET /api/blog/posts/count` (`count-posts`), which the core used to
    answer by reading `blog_posts`.
  - **Events** that the core's legacy lists granted are now opened by each emitter in kon.json:
    blog (`events.public`), payments, ecommerce, newsletter and crm (`events.subscribers`).
  - The guard `tests/guards/kon-http-declarations.test.ts` pins all of this.
  - A patch release for every other kon involved: academy-lms 1.2.1, autobattler 1.1.1,
    booking 1.2.1, cardsim 2.6.1, crm 1.3.1, directory 1.1.1, dms 2.1.2, ecommerce 1.3.1,
    esports 1.1.1, games 2.2.2, newsletter 1.2.2, payments 1.3.1 and streamers 1.1.1. koe and
    vlkr ship it in 0.4.0 and 2.1.0, with the `upstream` declarations below.
  - A core from Kitsuden/kitsuden#87 on keeps the former rules for an older version of these kons,
    with a warning, so the core can be updated first.

- **Admin views build with tallao 0.8.5 from npm.** The kons no longer carry a copy of tallao in
  `admin-src/tallao/`: they import `"tallao"` and `"tallao/motion"`, a devDependency of the root
  pinned by `catalog:` in `pnpm-workspace.yaml`, and `build:admin` bundles it into each
  `admin/*.js`. `admin-src/tallao.json`, `scripts/sync-tallao.mjs` and `pnpm sync:tallao` are gone.

- **Weekly npm updates from a workflow, not Dependabot.** Dependabot's npm runs failed every week
  (`ERR_PNPM_NO_MATCHING_VERSION hono@0.0.0`) because the workspace links hono, zod, typescript and
  the `@kitsuden/*` packages from `./.kitsuden`, a core checkout Dependabot does not have.
  `.github/workflows/deps.yml` checks the core out as CI does, runs `pnpm update -r` within the
  declared ranges, and pushes `deps/weekly` with a pull request. The pull request lists the majors
  still to do (`scripts/deps-report.mjs`) and starts CI and Security on the branch. Dependabot keeps
  the GitHub Actions.

- **Operations say which outside service they call (`upstream`).** 46 operations in 12 kons that
  call a service outside Kitsuden while they answer now declare it, which needs Kitsuden with
  `upstream` on operations (Kitsuden/kitsuden#85). The declaration adds the 502
  (`KITSUDEN_E_BAD_GATEWAY`) to the operation's errors, so the hand-written 502s are gone, and keeps
  the operation out of contract fuzzing, where no such service exists. `vlkr` (kon-vlkr: send, sync,
  check, summary, health), `facebook` (kon-blog `refresh-og-cache`), `tournament-platform` and
  `matcherino` (kon-esports import and prize pool), `startgg` (kon-broadcast), `aws-sns` (kon-newsletter
  SES webhook), `payment-provider` (kon-payments checkout, portal, cancel, order checkout, PayPal
  webhook, Tilopay return; kon-ecommerce `pay-my-order`), `odoo` (kon-odoo connection check, wallet,
  orders and cart checkout with wallet), `meta` (kon-koe channel check and templates), `koe-media`
  (kon-koe `upload-media`), `discord` (kon-dc: member login and purchase, channels, roles, emojis,
  commands, panels, permissions, Watchtower, assistant), `mail-provider` (kon-crm send and sync) and
  `ocr` (kon-assistant attachments). Not declared: storage, the LLM and embeddings, which the core
  provides and answers for, and work done in queue jobs or after the response.

- **kon-vlkr 2.1.0: documents through koe, and from documents to records.** The kon follows each
  job it sends (`vlkr:sync` `follow` jobs from 3 seconds to 8 minutes), and a 5-minute `resync`
  schedule catches the rest; the vlkr webhook (`POST /api/vlkr/webhook`) is optional. Each sync
  updates the mirror and acts once per change: events `vlkr:document.read`, `.corrected`, `.applied` and
  `.apply-failed` (ID numbers masked to their last 4 characters). The rule step
  `kon-vlkr:read-media`, fired on `koe:media.ready`, reads the photo a contact sends and answers in
  the conversation through koe: another photo when it is unreadable, then a person after
  `maxAttempts`; notes for the team. Destinations per document type (`vlkr_destinations`, admin):
  link to the koe contact, complete the CRM contact, suggest which open invoice a receipt pays (a
  person records it), or record a supplier invoice as a project expense. Also `submitDocument()` for
  other kons, the `vlkr:submit` queue, operations `submit-document`, `sync-document` and the
  destinations, and rule steps `read-document` and `link-document`. The connection to vlkr is set in
  the admin (view **VLKR connection**, operations `get-connection`, `save-connection`,
  `check-connection`, table `vlkr_settings`, migration `0002_connection.sql`): address, key sealed
  with the installation's secrets key, optional webhook with a secret the kon generates and sends
  with each job, and how many days vlkr keeps the original (30, sent per job). `VLKR_URL`,
  `VLKR_API_KEY`, `VLKR_CALLBACK_URL` and `VLKR_WEBHOOK_SECRET` remain only as a fallback. Other kons
  read text through `vlkr.bridge.ts` (`vlkrReader()`), with this connection and never its key.

- **kon-ingest 0.2.3: vlkr through kon-vlkr.** Images and scanned PDFs are read through kon-vlkr's
  bridge when kon-vlkr runs and its connection is set, so the key lives only in kon-vlkr's panel.
  Without kon-vlkr, `VLKR_URL` and `VLKR_API_KEY` work as before; `OCR_SIDECAR_URL` still wins.

- **kon-koe 0.4.0: files for other kons.** `koe:media.ready` once a contact's file is stored (shared
  with kon-vlkr) and `readMedia(mediaId)` to read it in-process. The queue `koe:document-replies`,
  open to kon-vlkr only, sends its answer as the bot (as the system before a handoff), writes the note
  and hands off, under koe's own rules. It also keeps one line on what was read on the file (migration
  `0001_media_summary.sql`, column `koe_media.summary`): the AI bot reads "[image: cedula received and
  read …]" instead of "[image]", IDs masked.

- **kon-crm 1.3.0: `crm.bridge.ts`.** `completeContact()` merges custom fields into an existing
  contact for other kons; it never creates one.

- **kon-conta 1.3.0: `findInvoiceForPayment()`** in the bridge: which issued invoice a payment's amount
  (and reference) fits. It only reads; a person records the payment.

- **kon-crm 1.3.0: agents with a job.** `get-deal-brief` (one read to prepare a meeting, with `attention`
  codes), `propose-deal-update` (a note, the next task, a stage move and observations in one sensitive
  bundle: one proposal, every part checked before anything is written), `list-stale-deals` and
  `schedule-recheck` (a task for the caller and the event `crm:recheck:due`), tool groups `brief`,
  `followup` and `steward`, and three agent presets a person creates in Agents (`list-agent-presets`).
  The bundle moves through `moveDeal` and records through `observe`, as `move-deal` and
  `record-observation` do; `checkObservation` checks an observation without writing it.

- **kon-chat is now kon-assistant 2.0.0** ("Assistant", mounted at `/api/assistant`). Scopes are
  `kon:assistant:<op>`, `assistant:configure`, `assistant:use` and `assistant:*`, MCP tools
  `assistant__<op>`, the channel queue `assistant:channel-turns`, the admin element
  `<assistant-admin>`. The tables keep their `chat_*` names and migrations 0000–0004 do not run again
  (`migrations/history.json`; the core's migration 0101 renames the stored history, scopes, toolsets,
  approval settings and queued jobs). `/api/chat` still answers through `mount.formerPaths`, with
  `Deprecation` and `Link` headers, until 3.0; kon-chat's `chat-channel-turns` is drained for one
  version. On a core with them, it uses `ctx.knowledge` (documents from before move in the background,
  `knowledge-move`), redacts personal data and blocks injected orders for public and channel bots
  (`blocked` is stored), continues a team bot's run after an approval (`resumed`), and summarizes
  conversations past 30 messages. See "Upgrading from kon-chat" in its README.

- **kon-koe 0.3.1:** queues channel turns on `assistant:channel-turns` and opens `koe-bot-replies` to
  kon-assistant (and kon-chat, until it is gone).

- **kon-lore 0.1.0 (new): worldbuilding data next to kon-wiki and kon-maps.** A world holds typed
  entities (character, place, faction, item, event), each with its own fields and an optional link
  to a kon-wiki page and a kon-maps marker; typed relations with an inverse label ("child of" /
  "parent of"), symmetric ones stored once per pair, and `GET .../entities/:slug/graph` for the
  nodes and edges up to 4 hops. Between entities linked to pages of one wiki, kon-wiki 1.4's page
  relations are read in too (`source: "wiki"`), never copied, and listed once when a lore relation
  says the same. And a timeline on the world's own calendar (months of any length,
  weekdays, eras on one absolute year line), with events that have a start, an optional end and
  the entities involved, filtered by entity, era or years. Everything is public to read; admins
  set worlds, calendars and relation types, the team writes the rest. The admin view
  (`lore-console`) is for configuration and oversight only.

- **kon-wiki 1.4.0: typed relations between pages.** A `[[link]]` says one page mentions another; a
  relation says how: "Margit *drops* Talisman Pouch", "Pikachu *evolves into* Raichu". An admin
  declares each wiki's relation types with an inverse label (`PUT /wikis/:wiki/relation-types/:type`),
  so the target page reads "*dropped by* Margit". The team sets a page's outgoing relations as a list
  (`PUT /wikis/:wiki/pages/:slug/relations`), with the same permission as editing the page.
  `get-page` adds `relations: { out, in }`, and `GET /wikis/:wiki/relations` lists every edge for a
  graph, filtered by `type` or `page`. Relations live next to the content, not inside it: `[[…]]` is
  still the only syntax in the text, so the public sites render pages exactly as before. Migration
  0005 adds `wiki_relation_types` and `wiki_relations`; nothing existing changes.

- **Security: the open findings of the 2026-11-19 audit in kon-conta, kon-crm and kon-koe.**
  - **kon-conta 1.2.1:** an `externalRef` replay of work, an expense or a client-funds payment matches only
    on its own project. The ref is unique across the ledger, and a CRM editor could read another
    project's row (rates, amounts) or take a ref before its owner; a ref used on another project is now
    a 409 that shows nothing of that row. `update-journal` and `delete-journal` ask for `draft` in the
    write itself, so a journal posted between the check and the write is no longer rewritten or deleted.
  - **kon-crm 1.3.0:** `log-deal-work` and `record-deal-expense` send kon-conta the ref scoped to the deal
    (`crm:<dealId>:<ref>`): the same ref on two deals is two entries. A retry of a ref recorded before this
    version records once more. Inbound email: provider `mailgun` also needs `CRM_INBOUND_MAILGUN_TOKEN`,
    a secret in the route URL, because Mailgun's HMAC covers no part of the email and the account key signs
    every other webhook (kon-newsletter's too); **set it, or Mailgun inbound answers 404.** SPF and DKIM
    count only aligned with the From domain, and on Postmark only the first `Received-SPF` is read.
  - **kon-koe 0.3.1:** a web-chat visitor's email no longer joins it to an existing contact, and the bot
    looks up orders and CRM deals by email or phone only for contacts known through a channel that vouches
    for the address. Contacts already joined this way are not split.

- kon-dc 0.6.0: feeds for Steam game news, Kick going live, and TikTok, X and Instagram through an
  RSSHub bridge; statistics channels (`stat-channels`: members, humans, bots, online, boosts, a
  role, YouTube subscribers, Bluesky followers); `/search` and `/youtube` (`search`); AI characters
  that answer through a webhook (`ai-characters`); `role_add` and `role_remove` blueprint
  triggers read from the audit log; and the server's custom emojis from the panel
  (`GET/POST /guilds/:guildId/emojis`, `DELETE …/emojis/:emojiId`).
  Live panels can be taken down (`DELETE /guilds/:guildId/panels/:messageId`): the message is
  deleted in Discord and no longer redrawn.

- **kon-vlkr 2.0.0 (new): everything about documents and OCR, through vlkr.** It replaces
  kon-vekstudio and kon-ocr-training, which are removed. The kon forwards vlkr's contract under
  `/api/vlkr/v1` (read, jobs, SSE events, corrections, recipes, training, analytics) and VLKR Studio
  under `/api/vlkr/studio`, adding the server's key (`VLKR_URL`, `VLKR_API_KEY`), and keeps a
  `vlkr_documents` mirror that records who sent each job and links it to a Kitsuden record. Its
  first migration copies `ocr_documents` (sender, record, reviewed) and renames the old scopes.
  `GET /api/vlkr/documents` takes the paging that kon-vekstudio's list got (`offset`,
  `X-Has-More`), and filters `status` in SQL before the page is cut. The vision LLM settings that
  kon-ocr-training kept are now vlkr's backend configuration.

- **kon-ingest 0.2.2: images and scanned PDFs go to vlkr.** Without an `OCR_SIDECAR_URL`, images
  go to `${VLKR_URL}/ocr?format=text`; a PDF that `unpdf` cannot read, or whose text layer is
  empty, goes there too. The vlkr key is only ever sent to vlkr, never to the sidecar.

- **kon-site 0.1.0 (new): several public sites from one Kitsuden.** Each site keeps the frame its
  frontend draws (name, description, locale, logo, favicon, named colours, a two-level menu and
  `extra` JSON) and the domains that lead to it. `GET /api/site/resolve?host=` answers which site a
  request's Host is (case, port and trailing dot ignored; `www.` falls back to the bare domain, never
  the other way); `GET /api/site/sites/:slug` reads one by slug. Admins write, the site team lists,
  anyone reads. At most one primary domain per site; images and links refuse `javascript:`, `data:`
  and `//host`. Nothing in the kon caches, so a change in the panel shows on the next request on
  every replica.

- **kon-newsletter 1.2.1: consent is sealed with the IP the core resolved.** Sign-up and confirmation
  stored `cf-connecting-ip` or the first `x-forwarded-for` entry as the client sent them, so a consent
  record could carry any address the sender typed. They now read `clientIp`, which the core sets on
  every `/api` request with `clientIp()` and `TRUSTED_PROXY_HOPS`; a core that does not set it stores
  no IP rather than a guessed one.

- **kon-dc 0.5.0: the Discord gateway can run as a core kon worker.** With `DISCORD_GATEWAY=worker`
  the kon declares the worker `dc:gateway` (`dc.gateway.ts`): the Go worker's rules (heartbeats and
  zombie detection, resume, fatal and blocked close codes, the identify gate, re-identify on new
  intents, the drop-oldest buffer) inside the API image, handing batches straight to the engine
  with no agent key and no HTTP hop. The core keeps one copy across replicas and stops it when the
  kon is switched off; `KITSUDEN_WORKERS=only` runs it in a process of its own. Unset, nothing
  changes: the Go worker in `gateway/` stays the default. Never run both.
  - The routes and the worker share one engine per kon context (`dcEngineOf`): two engines in one
    process would subscribe to kon events twice and announce everything twice.
  - The Go worker kept only `id`, `name` and `unavailable` of a server, so the engine never got
    `preferred_locale` and stored every server's language as empty. Both workers now keep it.

- **kon-koe 0.3.0: the sweep is a core kon schedule.** Snoozes, windows, SLAs, inactivity, campaigns
  and sequences ran from a `setInterval` in every API process, which kept running after the kon was
  switched off. On a core that runs kon schedules (it marks the kon context with `workers`) the sweep
  is the schedule `koe:sweep`, once a minute across every replica, skipped while the kon is off; the
  interval stays only as the fallback for an older core. WhatsApp webhooks needed no worker: the
  route stores and queues them, and the queue handlers run wherever the core runs its queue.

- **Kons store files only through `ctx.storage`** (guard `tests/guards/kons-store-files-through-ctx-storage.test.ts`).
  The core picks the bucket for every key, and with `S3_PRIVATE_BUCKET` a `private/…` key lives in a bucket
  with no public access (Kitsuden/kitsuden#54). A kon with its own S3 client, or the core's raw client and
  bucket name, could put a private file in the public bucket. The guard fails if a kon imports `@aws-sdk/*`,
  lists it in its `package.json`, imports the core's storage modules directly (`@api/lib/storage`,
  `@api/lib/store`, `services/storage`), or imports `s3`, `BUCKET`, `PUBLIC_URL` or `getS3Client` from
  `@kitsuden/engine`. No kon does today.

- The gaming kons name a game the same way: `game`, the game's slug in the catalog (kon-games), in a
  `game` column, and `?game=<slug>` on their lists. A site asks each one for a game's things with
  the same value. kon-formulas 1.1.0, kon-maps 1.1.0, kon-tierlist 1.2.0, kon-character-builder
  1.3.0, kon-cardsim 2.6.0 and kon-wiki 1.3.0; kon-autobattler already called it `game`.
  - Each takes `game` on save (left out keeps it, `null` clears it) and returns it. It is optional,
    and nothing checks that the game exists: kon-games does not have to be installed.
  - kon-maps gains `list-maps` (`GET /api/maps/maps`): it had no way to list its maps.
  - kon-wiki keeps `gameId` (the catalog's uuid), takes either one on create and on `?game=`, and
    fills `game` from the catalog for the wikis that already exist (migration 0004).
  - kon-cardsim's `game` is the catalog game; its `gameId` on decks, rooms and matches is still the
    simulator game. A forked personal tier list copies its template's game.

- **Every kon passes Kitsuden's contract rules** (Spectral, the core's `scripts/api-contract/` ruleset; needs a Kitsuden with `unpaginated` and `deprecated` in `defineOperation`). CI runs them on every kon's SDK operations and now fails on an error: `pnpm api:lint`, or `KITSUDEN_DIR=<core> node scripts/api-contract.mjs` locally. The first run found 140 errors in 27 kons; all are closed:
  - **Lists that could hide rows**: every `list-*`/`search-*` either pages or says why it is bounded. A list that stopped at a hidden cap takes `limit` (default: the old cap, so a client that sends nothing gets the same rows) and `offset`, and answers `hasMore`; a list that returned everything takes an optional `limit` and still returns everything without it. The bounded ones (catalogues, configuration, the few children of one record) declare `unpaginated` with the reason. kon-esports' players, teams and sets answer a bare array, so they say `X-Has-More` in a header instead.
  - **Lists that took a size but could not reach the next page** (31 more, found when the rule began asking for a way forward, not only a `limit`): agile's issues, notifications and work queues, crm's work, observations, inbound emails and inbox, conta's accounts, counterparties, projects, disbursements and client-fund transactions, directory's employees (no one could read employee 101), koe's contacts, notices, quick replies, stickers and campaigns, and the lists of esports, wiki, shop, vekstudio, character-builder, newsletter and listings take `offset` and answer `hasMore` (or `X-Has-More`). Three relevance searches stay `unpaginated` with the reason: agile's issue search and ingest's semantic chunk search re-rank or take a top-k, and dms search falls back to a title match when the full-text query finds nothing.
  - **Routes renamed without breaking**: kon-agile's `/agile_intakes/:id/approve|decline|convert` and kon-ingest's `/chunks/_model`, `/documents/_model` keep working, deprecated until 2027-05-18 (`Deprecation`/`Sunset` headers), next to kebab-case routes (new: `POST /agile/intakes/:intakeId/convert`, `GET /ingest/chunks/model`, `GET /ingest/documents/model`). kon-booking's `include_bookings` became `includeBookings` the same way.
  - **Ambiguous route templates**: kon-cardsim's `/showcase/entries/{slug}` and `{id}`, and kon-autobattler's `/comps/{slug}` and `{id}`, are one template, `{ref}` (the URLs are the same). The generated clients' and MCP tools' argument is now `ref`.
  - Versions: academy-lms 1.2.0, agile 1.5.0, autobattler 1.1.0, blog 2.0.4, booking 1.1.0, broadcast 1.1.1, cardsim 2.4.0, character-builder 1.2.0, chat 1.2.0, conta 1.1.0, crm 1.2.0, dc 0.4.0, directory 1.1.0, dms 2.1.0, ecommerce 1.3.0, esports 1.1.0, formulas 1.0.3, games 2.2.0, ingest 0.2.0, koe 0.2.0, listings 0.2.0, members 1.0.3, newsletter 1.2.0, payments 1.2.1, streamers 1.1.0, tierlist 1.1.0, vekstudio 1.1.0, wiki 1.2.0. Each kon's README and AGENTS.md describe its new parameters and routes; `tests/unit/*-pagination.test.ts` cover the pages.

- kon-agile 1.4.0 closes most of the gap with Plane's open edition. Issues take attachments from the
  media library, subscribers who hear about comments and state changes, and reactions on comments
  from any member. One request changes up to 100 issues, all or nothing. Search is full text over
  keys, titles, descriptions and comments, with a snippet per hit. People log time, and each issue
  answers what it cost: hours at the project's `hourlyRateUsd` plus what agents reported. A connected
  GitHub repository posts its pull requests through a signed webhook (secret sealed with
  `ctx.secrets`); a merged one that says `fixes KEY` completes the issue. The kon declares
  `agile:issue.*` events for automation rules, ships the `agile.issue-event` mail template and five
  ready-made rules (`GET /api/agile/rule-templates`), and gains ten MCP tools. The agent rule holds
  for all of it, in the routes and in row security (migration 0006).
- The CRM, the shop, payments and the newsletter know about each other, through events and links, with
  none importing another (kon-crm 1.1.0, kon-ecommerce 1.2.0, kon-payments 1.2.0, kon-newsletter 1.1.0):
  - new event names `crm:contact.created`, `crm:deal.moved`, `crm:deal.won`, `crm:deal.lost`,
    `shop:order.delivered` and `newsletter:member.subscribed`; the old names still go out.
    `shop:order.paid` carries the buyer, and `payment:payment.*` the `pay_events` row
    (`paymentEventId`). Each kon declares what it emits and listens to (`events`), for Kitsuden's
    catalog.
  - kon-crm turns a paid order, a newsletter subscription and a payment into a contact (through its
    duplicate detector, never from an address on the exclusion list) and a link (`ordered_by`,
    `same_person`, `paid_by`). `view-timeline` shows a contact's or a deal's activities, stage moves
    and links together.
  - kon-ecommerce declares kon-payments as optional (it always charged through it at runtime).
- kon-crm contributes six steps to Kitsuden's automation rules (`kon-crm:create-activity`,
  `create-task`, `create-calendar-event`, `log-time`, `update-field`, `move-stage`). On a Kitsuden
  with the rule engine (`ctx.automation`) a stage's on-enter and on-exit actions become rules of the kon
  and leave the stage; on one without it, the CRM's own runner keeps them. Moving a deal lives in one
  place (`crm.moves.ts`).
- kon-crm has an inbox (`/api/crm/inbox`, migration 0015): a person's Gmail and Google Calendar or Microsoft 365
  mailbox, synced incrementally on the queue through Kitsuden's connections (`ctx.connections`), metadata only
  (no bodies). The owner picks the mailboxes and shares threads with the team; removing a mailbox or revoking its
  connection deletes what it brought. Each message and meeting goes on the contacts' timeline, which shows a
  private one only as "an email" to everyone but its owner. A message from a contact suggests the name they write
  under and their company's domain, as `mail-header` evidence a person accepts. Events `crm:message.received`
  and `crm:meeting.synced`.
- kon-crm sells: product lines on a deal with a frozen price, quotes (draft, sent, accepted, rejected)
  whose acceptance can open a kon-payments payment or a kon-ecommerce order, forecast and targets per
  person and period, and a CSV import that marks the rows its duplicate detector matches. Its reports
  (funnel, conversion per stage, lost reasons) answer as `get-report` and are declared for Kitsuden's
  report engine.
- kon-crm keeps its entity types in Kitsuden's entities when the host has them (`ctx.entities.define`,
  `crm-<entityName>`, with flags, pipeline, numbering and activity kinds in `settings`) and stops reading
  `crm_entity_configs`: each row moves once at startup and is marked `migratedTo`; a row the core refuses
  stays readable. Migration 0014 drops the foreign key from `crm_deals.entity_config_id`, which now holds
  the old row id or the entity's slug. Without `ctx.entities`, the table is used as before.
- kon-payments (Stripe, Lemon Squeezy, Paddle) and kon-newsletter (Resend, Mailgun) register their providers
  in Kitsuden's connections (`ctx.connections`) and can take their API key from an organization connection
  instead of the environment; the key never reaches them, and the environment still wins.
- One "do not contact" between kon-crm and kon-newsletter. An unsubscribe, a complaint or a manual
  suppression in the newsletter excludes the address in the CRM, and an exclusion in the CRM suppresses it
  in the newsletter (`newsletter:address.suppressed|unsuppressed`, `crm:address.suppressed|unsuppressed`).
  Taking an address off one list lifts it from the other only if that is where it came from. A bounce is
  not mirrored, and neither is a domain excluded in the CRM (the newsletter's list is by address).
- kon-analytics is part of Kitsuden now (`/api/analytics`, same routes, scopes and MCP tools; the core's
  migration 0083 keeps its data), and leaves this repository. Remove it from an installation with
  `kitsuden kon remove analytics` once the API runs a Kitsuden that has it.
- Kons import Zod from `@kitsuden/engine/zod`, as Kitsuden's lint requires (73 files);
  `tests/guards/kons-import-zod-from-engine.test.ts` keeps it so. Patch versions for the kons whose only
  change is that import: kon-academy-lms 1.1.2, kon-agile 1.3.4, kon-analytics 1.0.3, kon-autobattler 1.0.2,
  kon-blog 2.0.3, kon-booking 1.0.2, kon-broadcast 1.0.5, kon-cardsim 2.3.2, kon-character-builder 1.1.3,
  kon-chat 1.0.4, kon-collection 1.0.2, kon-comments 1.0.3, kon-conta 1.0.3, kon-directory 1.0.1,
  kon-dms 2.0.1, kon-esports 1.0.5, kon-formulas 1.0.2, kon-games 2.1.3, kon-maps 1.0.2, kon-members 1.0.2,
  kon-ocr-training 1.1.2, kon-streamers 1.0.3, kon-tierlist 1.0.3, kon-vekstudio 1.0.2, kon-wiki 1.1.4.
- New kon-listings 0.1.0 (experimental): listings of any kind (real estate, vehicles, jobs) with a
  public search for the agency's own site, inquiries from visitors (announced as
  `listings:inquiry.received`), and the XML feeds portals read, built from one mapping per portal.
  Trovit and Mitula ship as unverified mappings: neither publishes its specification, so check
  them against the one the portal sends and edit `portals/<portal>.json`. A new kind of listing or
  a new portal is a JSON file, not code.
- kon-crm 1.1.0: a `real-estate` preset for agencies: numbered sales and rentals tied to a listing,
  buyer and tenant requirements on the contact, visits, valuations and signings, buyer, seller,
  tenant and landlord roles, a visit confirmation and a reservation letter, and broker, agent and
  assistant profiles. Presets are also read from the installation's own folder (`CRM_PRESETS_DIR`);
  one with a shipped id replaces it, and a broken file is skipped and listed in `problems` by
  `GET /api/crm/presets` instead of breaking the list and every apply. A preset's stages bring
  their automation (`onEnterActions`, `onExitActions`, `entryRequirements`, `estimatedDays`), so
  a CRM set up from a preset creates its tasks and meetings from the first move; both shipped
  presets do. Applying again fills a stage the team never configured and leaves the rest.
- The admin views carry tallao f8eab12: a confirmation dialog no longer draws an empty band
  between its title and its buttons, and DiffView can show a hidden value. kon-conta's view titles
  are in sentence case ("New journal entry", "Reimbursable expenses", "New template").
  kon-agile 1.3.3, kon-broadcast 1.0.4, kon-character-builder 1.1.2, kon-chat 1.0.3,
  kon-comments 1.0.2, kon-conta 1.0.2, kon-crm 1.0.4, kon-esports 1.0.4, kon-tierlist 1.0.2,
  kon-wiki 1.1.3.
- The twelve admin views the kons ship follow one layout, built on the current tallao kit: sections
  as cards with an h2 (the panel draws the page title), a skeleton while a list loads, an empty
  state with the next action, an error with Retry, a SaveBar with dirty state on forms, a
  confirmation before destructive actions, and every result as a toast. Lists are DataTables with
  sorting and a pinned row menu. Requests are unchanged, except that a new tier list takes its row
  colours from the kit's series tokens. kon-agile 1.3.2, kon-broadcast 1.0.3,
  kon-character-builder 1.1.1, kon-chat 1.0.2, kon-comments 1.0.1, kon-crm 1.0.3, kon-esports 1.0.3,
  kon-tierlist 1.0.1, kon-wiki 1.1.2.
- `pnpm sync:tallao` follows every import of a component (`$lib/motion`, `$lib/toast.svelte`,
  `$lib/components/…`, `internal/*.svelte`) and takes `"modules"` in `admin-src/tallao.json` for
  tallao's other entry points.

- **Every kon README has a `## Limits` section: what the kon does not do.** Three to six plain
  bullets per kon, each read from its code, migrations or `kon.json`: maturity and what is not
  tested, outside services it needs, hard caps, missing features. The `kon-docs` guard requires the
  section and fails when it has no bullet.

- **kon-booking 1.2.0: a booking must fit the room's opening days and hours.** The slot list read
  `availableDays`, `availableFrom` and `availableUntil`; creating a booking did not, so a room open
  Monday to Friday, 08:00 to 18:00 took a booking at 03:00 on a Sunday. Now that is a 422, in UTC
  like the slot list, and a day the room does not open lists no slots. With hours set a booking fits
  inside one day's hours; an empty `availableDays` and null hours restrict nothing, as before.
  The slot list now follows that same rule: a room with no hours lists the whole UTC day (it listed
  08:00 to 18:00 and then took bookings at any hour), an opening at 08:30 starts the list at 08:30,
  and a slot that overlaps a blackout period is marked unavailable (it showed as free and the
  booking was refused with a 409).

- **kon-dms 2.1.1: folders nest at most `maxDepth` (5) deep.** `kon.json` declared the depth and no
  code enforced it; a sixth level is now a 422. The `retentionDays: 365` it also declared is
  removed: nothing ever pruned the audit log, and it still keeps every entry.

- **kon-games 2.2.1: deleting a game clears the cached collections.** The delete took the game's
  collection entries with it, but the two-minute cache of the collections list kept showing it.

- **Docs that said what the code does not:** kon-autobattler's description no longer promises a TFT
  set (none ships); kon-broadcast's README lists `STARTGG_TOKEN`; kon-collection's README names its
  real security test file.

- **`pnpm api:lint` clean on Windows.** kon-chat's and kon-koe's widget descriptions no longer embed
  a literal `<script>` tag (Spectral's `no-script-tags-in-markdown`); they say how to load the
  script instead. The contract script writes the spec under the long form of the temp folder: given
  an 8.3 short name (`C:/Users/LONGNA~1/…`), Spectral could not match the spec's own references and
  reported the `Problem` schema as unused.

## 0.9.0-beta — first public release

- Security scanning on every push and pull request with Kitsuden's scanners: gitleaks, OSV-Scanner,
  Checkov and CodeQL (`.github/workflows/security.yml`). Actions are pinned by commit and kept
  current by Dependabot. `exceljs` gets `uuid` 11.1.1 (its own `uuid@8` has a HIGH advisory).
- 30 kons under MIT, grouped by category: core (blog, members), business, content and community,
  gaming, and documents and OCR. `stable` is reserved for the essential kons; the rest are `beta`
  or `experimental`.
- Every kon carries a `README.md` (install, routes, permissions, configuration, MCP, tests) and an
  `AGENTS.md` (scopes, MCP tools, code map, invariants), checked against the code by
  `tests/guards/kon-docs.test.ts`.
- Agents work through the core's scopes in every kon: broad `<kon>:*`, fine `kon:<kon>:<operation>`,
  and a deny that wins. Row security honours fine scopes as well as broad ones.
- Everything is in English: code, routes, messages, migrations (renamed ones are recorded in each
  `migrations/history.json`, so installed databases do not run them again).
- kon-cardsim absorbs the former deck showcase and hand-test kons.
- `kitsuden make kon <name>` works inside this repository and writes a kon that passes every guard.
- A 4xx a kon writes after Postgres refused a value no longer leaves the request's transaction
  aborted (a 500 on PGlite 0.5.16, which Kitsuden's `main` now uses): kon-crm 1.0.2 throws the
  error for its `onError`; kon-blog 2.0.2, kon-streamers 1.0.2 and kon-esports 1.0.2 run the
  statement in a savepoint. Same status and body as before.
- kon-crm 1.0.2 no longer runs its own migrations at startup: it warns when a table is missing,
  like every other kon. The guard `kons-do-not-create-tables` now also refuses a kon source that
  reads its migration files.
- kon-ecommerce 1.1.2: generated license keys use every letter of their alphabet with the same
  probability. kon-broadcast 1.0.2: the live overlay loads a team or sponsor logo only from
  `http(s)` or an inline image. kon-blog 2.0.2 drops an unused regex HTML sanitizer.
- kon-analytics 1.0.2, kon-games 2.1.2 and kon-streamers 1.0.2 declare `zod` as the peer
  dependency they import. `pnpm build` type-checks kon-ingest too (it had no `build` script).
- The READMEs of kon-academy-lms, kon-agile, kon-booking and kon-conta install with `--enable`:
  Kitsuden leaves those kons off until they are switched on.
- CI also runs `kon:sync:check` and `check:admin`, and once a week on its own, against Kitsuden's
  `main`. `node scripts/link-core.mjs --check` verifies the core link without changing it.
  `pnpm sync:tallao` reads a tallao checkout at `../tallao`.
