# AGENTS.md — kon-blog

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

The blog: posts (`blog_posts`) with a draft/scheduled/published/archived workflow, categories,
tag and game links, translations, content blocks, SEO/Open Graph/JSON-LD metadata and GEO fields.
It is a `stable`, tier `essential` kon: most sites run it, so behaviour changes need care.

## Calling it

- **Scopes.** Reads are public. Writes need the blog staff rule (`isEffectiveStaff(user, "blog")`):
  for an agent, `blog:*`, `kon:blog:*` or `admin`. A single operation is also granted by its fine
  scope (`kon:blog:create-post`, `kon:blog:update-post`, `kon:blog:publish-post`…) or by the policy
  scope `blog_post:<action>` / `blog_category:<action>`. `content:edit` does not open the blog.
  - Writer that cannot publish or delete:
    `["kon:blog:create-post", "kon:blog:update-post", "kon:blog:list-categories"]`.
  - Whole blog but never delete: `["blog:*", "!kon:blog:delete-post", "!kon:blog:delete-category"]`.
- **Seeing drafts.** An agent sees unpublished posts only with `blog_post:viewUnpublished`,
  `blog:viewUnpublished`, `kon:blog:update-post` or `kon:blog:publish-post` (or the whole blog).
  Otherwise a draft is a `404`, like for the public.
- **Author.** An agent is not an account, so `create-post` needs `authorId`: the id of an existing
  account the post is written for. An agent with a human signer can only write as that signer
  (unless it has `admin`); otherwise `403`. The same rule holds for `authorId` in `update-post` and
  `promote-from-source`.
- **MCP tools** (`blog__<operation>`): `list-posts` returns `{ docs, totalDocs, … }`;
  `get-by-slug` / `get-post` a post with relations; `post-seo` `{ success, post, seo, social,
  html }`; `post-geo` `{ success, data, _meta }`; `list-categories` `{ docs, total }`;
  `create-post` the post (201); `update-post` / `publish-post` the post; `delete-post`
  `{ deleted, id }`; category writes the category or `{ success, id }`; `validate-seo` and
  `validate-image` a report; `promote-from-source` `{ success, postId, slug }`; `post-source` the
  source record. `refresh-og-cache` is REST only.
- **History and unsaved work.** `list-revisions` / `get-revision` read a post's saved versions;
  `restore-revision` writes one back (text and SEO fields only, never the status). To keep work
  without changing what readers see, use `save-autosave` (editorial fields only; yours alone) and
  then `update-post` when it is ready.
- **Text for a patch day.** To rewrite a published post for a release, `save-pending-version`
  (one per post, replaced on each call) and add the release item
  `{ "kind": "blog:post", "ref": "<post id>", "action": "apply-pending" }`: the text goes out with
  the release, not before. Do not `update-post` a live guide ahead of its patch.
- **Writing help.** `assist-with-ai` shortens, lengthens or proofreads a text, or proposes titles,
  excerpts and meta descriptions; it writes nothing. Pass `postId` so the game's glossary goes
  along, and save only what a person chose.
- **Translations.** `create-translation` with `{ locale }` makes the draft and ties the group: do
  not build a translation with `create-post` and a hand-written `translationGroupId`. A `409`
  carries `existingId`: edit that post. An agent without a signer sends `authorId`.
- **Authors.** `list-authors` gives the account ids usable as `authorId`.
- **Preview links.** `create-preview-link` returns a token ONCE; anyone holding it reads the post
  unpublished until it expires. Report the link to the person who asked; never post it elsewhere.
  With `unsaved: true` the link also shows the maker's own autosave (only theirs) over the saved
  post; the read answers `unsaved: true` when it does.
- **Approval.** `publish-post`, `schedule-post`, `approve-review`, `add-contributor`, `delete-post`,
  `delete-category` and `create-preview-link` are sensitive: with human approval on they come back
  `202 KITSUDEN_E_APPROVAL_REQUIRED`. Report it, do not retry.
  An agent publishes ONLY through `publish-post` and schedules ONLY through `schedule-post`:
  `create-post` / `update-post` with `status: "published"` or `"scheduled"`, `update-post` with
  `publishedAt` on a published or scheduled post, and `promote-from-source` with `autoPublish`
  answer `403` to an agent. Save a draft, then publish or schedule.
- **Editing alongside people.** Before a series of saves, `acquire-lock`; renew it every minute and
  `release-lock` when done. A save answered `409` with `error: "Locked"` means a person has the post:
  stop and report who (`lock.name`); never pass `takeOver` unless the person asked you to.
- **Review and notes.** `review-queue` lists what waits; `add-note` leaves a remark for the team
  (not a public comment). `request-changes` with a `note` sends a post back. Approving is a person's
  call (`approve-review` is sensitive) and is not publishing.
- **One site's posts.** `list-posts` with `collection=<slug>` (and `withoutCollection=true` for the
  hub's). The order of `gameIds` matters: the first game in a collection decides the site.
- **Warnings on save.** A save answered with `warnings` was kept; a block it names is drawn as
  nothing by the sites. Tell the person, or use a type the renderer knows.
- **Translations to update.** `list-translations` marks `outdated` versions and `missingLocales`.
  After bringing a translation up to date, `mark-translation-current`.
- **404 vs missing.** There is no row security. A `404` on a read means missing, not a uuid, or not
  visible to you (unpublished or future-dated). The handlers never answer `403` for a hidden post.
- **Idempotency.** `create-post`, `create-category` and `promote-from-source` are not idempotent:
  send `Idempotency-Key` (MCP `idempotency_key`) when you may retry; a second create with the same
  slug is `409`. `PATCH` with `expectedUpdatedAt` refuses to overwrite a newer save (`409`).
- **Refused, and why.**
  - Tag or category names instead of uuids (`tags`, `categories`): use `tagIds`, `categoryIds`.
  - A reserved or malformed slug: `400`.
  - Blocks with 0.8 Spanish keys (`titulo`, `campos`…): `422` with the English key to use.
  - A BLUF over 50 words: `400`.
  - Promoting a row of a table (`sourceType: "kon"`) unless the caller's role is `admin`, and never
    from auth, agent, secret, session, token, OAuth, webhook, audit or `pg_` tables.

## Map of the code

| File | Responsibility |
| --- | --- |
| `kon.json` | Manifest: tables, enum, admin views, dependencies, mount path, maturity. |
| `package.json` | npm package; `files` and `version` kept in sync by `pnpm kon:sync`. |
| `index.ts` | Re-exports `src/index.ts` (the package entry). |
| `src/index.ts` | `defineKonSdk` definition (operations, admin views, startup check) and the kon's public exports (schema, SEO and GEO helpers). |
| `src/routes.ts` | All operations (`blogOperations`), visibility rules (`canViewUnpublished`, `alreadyPublic`), slug rules, banned tables for promotion, events, cache. |
| `src/schemas.ts` | zod schemas of query parameters and outputs (OpenAPI and MCP). |
| `src/blog.policy.ts` | Policies `blog_post` and `blog_category`; `isTeam`. |
| `src/sanitize.ts` | HTML and markdown sanitizing, block sanitizing, English block keys, `postToServe`. |
| `src/seo-utils.ts` | SEO metadata, Open Graph, Twitter Cards, JSON-LD, SEO validation and score, WhatsApp image checks, media transform URLs. |
| `src/geo-utils.ts` | BLUF validation, FAQ and Article schemas, `sanitizeHTML`, TOC extraction, `buildAPIPayload`. |
| `src/html-text.ts` | Tags out of HTML, safe plain text and headings, in one pass. |
| `src/workflow.ts` | The scheduler (`publishDue`, `blogSchedules`), `schedule-post`, edit locks (`lockHeldByOther`, `LOCK_SECONDS`), notes, review, contributors and `/mine`, `mark-translation-current`; `agentMaySetStatus`. |
| `src/sites.ts` | Which collection owns a post (`siteCondition`, `ownerCollectionSql`, `collectionsInstalled`) and save warnings (`blockWarnings`, `withWarnings`). |
| `src/editorial.ts` | Revisions (`recordRevision`, `REVISION_FIELDS`, `MAX_REVISIONS`), autosave, the pending version (`pendingFields`), preview links (`tokenHash`), authors and translations: their operations, added to the list by `routes.ts`. |
| `src/releases.ts` | The `blog:post` release kind: `publish`, `unpublish`, `apply-pending`. |
| `src/ai-assist.ts` | Writing help (`assistText`): the tasks, their instructions and the links check. |
| `src/glossary.ts` | The games' glossaries read from kon-games' column (`glossaryEntries`) and the terms given to the model (`glossaryTerms`, `glossaryRule`). |
| `src/ai-translate.ts` | AI translation's door to the model: `aiRun` (`ctx.agents.run`, no tools), `parseJsonAnswer`, the daily limit (`useQuota`), the segments of a post (`segmentsOf`: which fields and block types are translated), chunks and the links check. |
| `src/ai-translate.routes.ts` | Its operations (`/ai/settings`, `/ai/assist`, `/:id/ai-translations`, `/ai/translation-jobs`), the `blog_ai` policy, the plan (draft or autosave), the writes, and the queue handler `processAiTranslationItem` (registered in `onStartup`). |
| `src/ai-translate.schema.ts` | Its tables (migration 0017), re-exported by `schema.local.ts`. |
| `src/content-target.ts` | `blogContentTarget`: creates a post from another source (used by `promote-from-source`). |
| `src/content-utils.ts` | Slug, template, excerpt and reading-time helpers for content targets. |
| `src/schema.local.ts` | Drizzle tables, enum, relations and types. |
| `src/schema.ts` | Re-exports `schema.local.ts`. |
| `blog.simple.test.ts`, `blog.sandbox.test.ts` | Bun tests (run with `pnpm test:bun`). |
| `migrations/0000_initial.sql` … `0018_pending_versions.sql` | Schema chain; `history.json` lists renamed files and previous checksums. |
| `*_GUIDE.md`, `DATAEXPLORER_CONFIG.md` | Guides linked from the README. |
| `tsconfig.json` | Extends `../../tsconfig.kons.json`. |

## Rules that must hold

- **A write whose failure is answered with a 4xx runs in a savepoint** (`withSavepoint`): creating
  and updating posts (with their tags, games and categories, all in one savepoint) and categories.
  Without it the 409 or 400 leaves the request's transaction aborted and the host's COMMIT fails.
  Guard: `tests/unit/input-errors-in-the-request-transaction.test.ts`.
- **One visibility rule.** Every public read goes through `hiddenForThisVisitor` /
  `canViewUnpublished` and `alreadyPublic` (published and date reached). A new read route must use
  them (`drafts-not-public.test.ts`, `sec-blog-routes.test.ts`).
- **Hidden is 404, never 403**, and `?preview=true` alone is not a credential.
- **`GET /preview/:token` is the only read that skips the visibility rule**, because its token is
  the credential: random, stored hashed, expiring, one per post, and sensitive to create. Do not
  add a second way around `hiddenForThisVisitor`, and never log or store a token
  (`blog-editorial.test.ts`).
- **The history never fails a save.** `recordRevision` runs in its own savepoint (`attemptSql`) and
  logs a warning; a revision keeps only `REVISION_FIELDS`, so restoring cannot publish, unpublish,
  move a slug or change the author.
- **The AI never publishes and never writes a live row.** A missing language is a new `draft`; an
  existing translation gets the requester's autosave, and only when they have none (`409`
  otherwise). The model runs with `allowedTools: []`, only as the agent chosen in
  `blog_ai_settings`, after the daily quota is taken outside the request's transaction; a
  translated segment must keep its links, or nothing is written.
- **An autosave never changes the post** and belongs to one writer; its body schema is strict.
- **`create-translation` does not move the original's `updatedAt`** when it puts it in a group: an
  editor that has the original open must still be able to save.
- **Writes are authorized inside the kon** by `blog.policy.ts`; an ordinary account is not staff
  (`sec-blog-routes.test.ts`).
- **Sanitize on write and on read** (`sanitizeBody`, `sanitizeBlocks`, `postToServe`;
  `sec-blog-sanitize.test.ts`).
- **No raw source rows to the public**: `postToServe` strips `source.snapshot` / `rawData` for
  non-staff.
- **Promotion never reads secret tables** (`bannedTable`) and table promotion is admin only.
- **Mass assignment:** the author is validated against existing accounts; agents sign as their
  signer (`agentSignature`).
- **Literal routes before `/:id`** (`/slug/:slug`, `/seo/:slug`, `/categories`, `/posts/count`, `/source/:postId`,
  `/review-queue`, `/contributors`, `/mine` …); the SDK refuses a shadowed route at mount time.
- **The scheduler publishes only what a person scheduled** (`scheduled_by` set by a person's save or
  an approved `schedule-post`). Never let an agent's own write set `status: "scheduled"` or move a
  scheduled date, or scheduling becomes a way around the approval that publishing needs. Migration
  `0013` gave `scheduled_by` to the posts already scheduled (the owner wanted them published on
  their date); never give it to rows written after it.
- **Publishing does not wait for review** (the owner's decision, 2026-12-16): `review_state` is
  advice for the team; never make `publish-post`, `schedule-post` or the scheduler check it.
- **Every save honours the edit lock** (`update-post`, `update-my-draft`, `restore-revision`): a
  `409` with `error: "Locked"` and no `currentUpdatedAt`, nothing written.
- **A contributor works only on posts they sign**, only while they have a `blog_contributors` row,
  and never publishes, schedules, deletes or edits relations: `contribute` lets any signed-in person
  in, so the handler check (`mayWorkOn`, `writer`) is the real rule. An agent is never one.
- **kon-games' tables are asked for before they are read** (`collectionsInstalled`): kon-blog does
  not depend on kon-games, and a query against a missing table aborts the request's transaction.
- **Every write of `gameIds` stores their order** (`position`), and every read follows it: create,
  update, `promote-from-source` (`content-target.ts`) and `create-translation`.
- **A new text undoes an approval**: a save that writes a revision on an `approved` post sets
  `review_state` back to `none` (`recordRevision` returns whether it wrote one).
- **English block keys on write** (`oldBlockKeysError`; `english-block-keys.test.ts`).
- **The body is the blocks.** Text goes in `richtext` blocks; `sanitizeBlocks` states
  `format: "markdown"` on one that has none, on write and on read. Never write new text into
  `content`: the sites inject it as raw HTML after the blocks. The posts view writes blocks only
  (`admin-src/body-blocks.ts`) and sends an old `content` back untouched
  (`blog-body-in-blocks.test.ts`, `kon-blog-editor.test.ts`).
- **A migration that rewrites posts does not move `updated_at`** (pause
  `update_blog_posts_updated_at` inside the file, as `0012` does): a new date tells sitemaps
  every post changed and gives an editor with a post open a conflict on save.
- **Category tree has no cycles** (`wouldCreateCycle`).
- **kon-wordpress writes these tables** (`kons/kon-wordpress/wordpress.blog.ts` lists the columns:
  `blog_posts` through `scheduled_by`, `blog_categories`, `blog_posts_to_categories`). Renaming or
  dropping one of them breaks the import: change that file in the same change.

## Changing it

- **New migration:** next number in `migrations/` (`0019_...`); never edit an applied one. Renames
  and comment-only edits of applied files go in `migrations/history.json`.
- **New file at the root:** run `pnpm kon:sync` (the guides are in `package.json` `files`).
- **Behaviour change:** bump `version` in `package.json` and run `pnpm kon:sync`, which copies it to `kon.json`. This kon is `stable`: keep the REST shapes and
  operation ids, which are MCP tool names and fine scopes stored in agent keys.
- The tables of kon-games (`games`, `tags`) and kon-comments (`comments`) are reached with SQL that
  tolerates their absence; do not import those kons.
- Block key renames live in the core (`@kitsuden/shared` `block-keys.ts`), not here.

## Tests

```bash
pnpm vitest run tests/unit/sec-blog-routes.test.ts
pnpm vitest run tests/unit/sec-blog-sanitize.test.ts
pnpm vitest run tests/unit/drafts-not-public.test.ts
pnpm vitest run tests/unit/blog-publish-on-edit.test.ts
pnpm vitest run tests/unit/blog-docs-review-fixes.test.ts
pnpm vitest run tests/unit/input-errors-in-the-request-transaction.test.ts
pnpm vitest run tests/unit/blog-and-comments.test.ts
pnpm vitest run tests/unit/english-block-keys.test.ts
pnpm vitest run tests/unit/event-blog-newsletter.test.ts
pnpm vitest run tests/unit/blog-editorial.test.ts
pnpm vitest run tests/unit/blog-body-in-blocks.test.ts
pnpm test:bun
```


- `src/routes.ts`, `src/blog.policy.ts`: `sec-blog-routes`, `drafts-not-public`,
  `blog-publish-on-edit`, `blog-and-comments`, `event-blog-newsletter`.
- `src/editorial.ts`, `migrations/0011_*`: `blog-editorial`.
- `src/sites.ts`, `migrations/0014_*` (site filter, game order, calendar, warnings): `blog-editorial`; the panel's warning: `kon-blog-admin-view`.
- `src/workflow.ts`, `migrations/0013_*` (scheduler, locks, notes, review, contributors, translation state): `blog-editorial`; the panel's lock: `kon-blog-admin-view`.
- `src/ai-translate*.ts`, `migrations/0017_*` (AI translation): `blog-ai-translation`.
- `migrations/0012_*`, `admin-src/body-blocks.ts`: `blog-body-in-blocks`, `kon-blog-editor`,
  `kon-blog-admin-view`.
- `src/sanitize.ts`: `sec-blog-sanitize`, `english-block-keys`.
- `src/seo-utils.ts`, `src/content-utils.ts`: `pnpm test:bun` (`blog.simple.test.ts`).
- Migrations and `kon.json`: `english-block-keys` and `pnpm test:guards`.
