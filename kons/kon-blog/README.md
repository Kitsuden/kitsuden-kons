# kon-blog

The blog of a Kitsuden site: posts with a draft, scheduled, published and archived workflow,
categories, tags and games, translations, content blocks, SEO and Open Graph metadata, and GEO
fields (BLUF, FAQ) for answer engines. For any site that publishes articles; most sites install it.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| stable (tier `essential`) | core | 2.6.0 | `/api/blog` | kon-media (part of the core), core `auth` |

## Install

```bash
kitsuden kon add blog
```

Run it inside a Kitsuden project, then restart the API. The kon is on by default
(`defaultEnabled: true`), so `--enable` is not needed. `kon-media` is listed as a dependency; it
ships with the Kitsuden core, so nothing else is installed. No environment variable is required.

Optional companions, detected at run time:

- **kon-games**: `tagIds` and `gameIds` point to its `tags` and `games` tables (foreign keys are
  added by whichever of the two kons migrates second).
- **kon-comments**: each post carries its comment thread info and published-comment count.
- **kon-newsletter**: listens to `blog:post:published` to send posts as campaigns.

## What it adds

| Table | What it holds |
| --- | --- |
| `blog_posts` | The posts (columns below). |
| `blog_posts_to_tags` | Post to tag links (`tag_id`, kon-games' `tags`). |
| `blog_posts_to_games` | Post to game links (`game_id`, kon-games' `games`) and their order (`position`). |
| `blog_categories` | Categories: `name`, unique `slug`, `description`, optional `parent_id` (a tree), `display_order`. |
| `blog_posts_to_categories` | Post to category links. |
| `blog_post_revisions` | A post's history (`kind = revision`: its editorial fields after a save, and who saved) and each writer's unsaved work (`kind = autosave`, one row per post and writer), and the post's next text waiting for a release (`kind = pending`, one row per post, 2.6.0). |
| `blog_preview_links` | One link per post that shows it unpublished: the SHA-256 of its token, who made it, whether it shows that person's autosave (`with_unsaved`), when it expires. |
| `blog_post_locks` | Who is editing a post (`held_by`) and until when (`expires_at`): one row per post. |
| `blog_post_notes` | The team's notes on a post (`author_id`, `body`), and who resolved them and when. |
| `blog_contributors` | Accounts that are not staff and may write drafts of their own (`user_id`, `added_by`). |

It also creates the Postgres enum `blog_status` (`draft`, `scheduled`, `published`, `archived`).

Main `blog_posts` columns: `title`, `slug` (unique), `content` (an older HTML body, see below),
`excerpt`, `blocks` (content blocks `{ id, type, order, data }`), `status`, `published_at`,
`author_id` (an account), `featured_image_id` and `og_image_id` (media items),
`featured_image_focal_point`, `meta_title` (70), `meta_description` (170), `seo_overrides`,
`bluf_text`, `faq_data`, `dataset_url`, `reading_time`, `layout` (`article` or `tips`),
`comments_enabled`, `locale` (default `es`), `translation_group_id`, `source` (where a promoted post
came from), `scheduled_by` (who scheduled it), `translated_from_id` and `translated_from_at` (the post
a translation was made from, and when it last matched it), `review_state` (`none`, `requested`,
`approved`, `changes_requested`) with `review_requested_by/_at` and `reviewed_by/_at`, `planned_at`
(when a draft is meant to come out), `access` (`public`, `members`, `paid`) with `access_tier_ids`,
`email_mode` (`web_and_email`, `email_only`, `none`, or null) with `email_newsletter_id`,
`game_patch` (the game version the post was written for), and a `search_vector` kept by a trigger.

- **Visibility.** The public sees a post only when it is `published` and its `published_at` is
  empty or in the past. Everything else is a 404 for the public.
- **Translations.** Versions of the same post share a `translation_group_id`; each has its own
  `locale` and `slug`. `?locale=xx` on the list returns one version per group: that locale, else
  English, else the newest.
- **The body is the blocks.** A post's text lives in `richtext` blocks, `data: { content, format }`,
  drawn in `order` (a missing one counts as 0) with the other blocks (tier lists, decks…) between
  them. `format` is `markdown` or `html`; a block sent without one is stored and served as
  `markdown`. `content` is the body of posts written before blocks: the sites draw it after the
  blocks as raw HTML, and migration `0012` moves an HTML one into a last `richtext` block with
  `format: "html"`. New posts leave `content` empty. `blocksHtml` draws `html` blocks through the
  same sanitizer (it used to escape them).
- **Sanitizing.** HTML in `content` and markdown in blocks are sanitized on write and again on read
  (`src/sanitize.ts`). FAQ answers allow only basic tags.
- **Block keys** are English (`title`, `description`, `hidden`, `order`…). Blocks that still use the
  0.8 Spanish keys are refused with `422`; old rows were renamed by
  `migrations/0010_english_block_keys.sql` and are still read in English until 0.10.
- **Slugs** allow lowercase letters, digits and hyphens. When missing, the slug is derived from
  the title. Reserved: `slug`, `seo`, `geo`, `source`, `categories`, `validate-seo`,
  `validate-image`, `promote-from-source`, `index`, `page`, `rss`, `feed`, `sitemap`.
- **Events** on the core event bus: `blog:post:created`, `blog:post:published` (on
  `POST /:id/publish`, on `PATCH` when the body sets `status: "published"`, and once on create
  when the post is created with `status: "published"`),
  `blog:post:deleted`, `blog:post:promoted`.
- **Live feed (2.6.0).** `kon:blog:published` is a public realtime channel: a site listens with no
  account and refetches a post the moment it changes. `post:changed` (`id`, `slug`, `locale`,
  `previousSlug` when the address moved) for a published post that was created, edited,
  published, restored or published on its date; `post:gone` for one that was unpublished or
  deleted, under the address it had. Only addresses travel, after commit; a post that was never
  published is never announced (`src/live.ts`). The edit locks stay on `kon:blog:lock:<post>`,
  for the team; the KTG CMS editor joins the presence room of the same name to show who else is
  in the post.
- **Content releases (2.6.0).** With a core that has `/api/releases`, a release can carry
  `blog:post` changes: `publish` or `unpublish` a post with the rest of a patch day, in the
  release's single transaction. After commit a published post emits `blog:post:published` (the
  newsletter's auto-send) and is announced on the live feed; the release's revert puts each post's
  status and date back. A post scheduled by hand and then put in a release publishes with the
  release (`src/releases.ts`).
- **Pending version (2.6.0).** `PUT /:id/pending` keeps a post's next text (the editorial fields,
  as an autosave) without changing the post, so a published guide can be rewritten for a patch
  while readers keep the current one. There is one per post, replaced on each call; `stale` says
  the post was saved since. A release applies it with the `blog:post` action `apply-pending`: the
  text is written in the release's transaction, joins the history as a revision and the pending
  row goes; the post keeps its status and date, and is announced on the live feed but not mailed
  again. The release's revert puts the old text back and the pending version with it. The post's
  preview link shows the pending text with `?version=pending` (`pendingVersion: true` in the
  answer). A release whose post's pending version was discarded fails as a whole (migration `0018`).
- **Cache.** List answers are cached for 60 seconds and invalidated by every write.
- **History.** Creating a post, and every save that changes its title, text, excerpt, blocks, SEO
  fields, template or images, writes a revision (the newest 50 are kept). A post older than the
  table gets its state from before the first save as its oldest revision. Restoring a revision
  writes its fields back and records a new revision; it never changes the status, date, slug,
  author, language or relations. A status change or new tags alone write no revision.
- **Autosave.** `PUT /:id/autosave` keeps a writer's work in progress on the server without
  changing the post, so a published post can be autosaved. It is per writer, replaced on each
  call and cleared when that writer saves the post. `stale` tells a reader that the post was saved
  by someone else since.
- **Which site a post is on.** A post belongs to the game collection of its first game that is in a
  collection (published games, collections in `display_order`); with none, to no collection (the
  hub). That is the sites' rule, and `GET /?collection=<slug>` applies it on the server;
  `withoutCollection=true` adds (or alone, lists) the posts of no collection. `gameIds` keep the
  order they were sent in, so the first game decides. The collections are kon-games' tables: the kon
  asks whether they exist first and, without kon-games, no post is in any collection.
- **Planned dates.** `plannedAt` says when a draft is meant to come out. It is a plan for the
  calendar: nothing publishes on it. `GET /calendar?from&to` lists the posts dated in a range
  (drafts by `plannedAt`, the rest by `publishedAt`) with the collection that owns each.
- **Save warnings.** A save whose blocks include a type the shared renderer does not draw is kept,
  and the answer carries `warnings: [{ code: "unknown-block-type", type, blockIds, message }]`. The
  posts view shows it. A save without `blocks` carries none.
- **Scheduled publishing.** `POST /:id/schedule` (or a person saving `status: "scheduled"` with a
  `publishedAt`) records who scheduled the post; the kon schedule `publish-scheduled` checks every
  minute and publishes the scheduled posts whose date has come, emitting `blog:post:published`. It
  publishes only posts with `scheduled_by`. Migration `0013` gives that to every post that was
  already `scheduled` (its author), so those go out on their date too, and one whose date has
  already passed goes out at the first tick after the upgrade. An agent cannot schedule by itself:
  `status: "scheduled"`, or a new `publishedAt` on a scheduled post, is a `403` for an agent; it
  asks with `schedule-post`, which a person approves.
- **Edit locks.** `PUT /:id/lock` takes the post for 120 seconds (renewed by calling it again; the
  posts view does it every minute and lets it go on leaving). While someone else holds it, a save
  (`PATCH /:id`, `PATCH /mine/:id`, restoring a revision) is a `409` with `error: "Locked"` and
  `lock: { heldBy, name, expiresAt }`. The team may take a lock over with `takeOver: true`. Lock
  changes are broadcast to the team on `kon:blog:lock:<id>`.
- **Review.** A draft is sent for review (`POST /:id/review/request`), then approved or sent back
  with changes (a note is kept). `GET /review-queue` lists the posts waiting. A save that changes the
  text of an approved post sets it back to `none`. Approving is a separate step from publishing:
  publishing or scheduling does not require an approved review (the owner's decision, 2026-12-16).
- **Notes.** The team's notes on a post (`/:id/notes`), resolved when dealt with. Readers never see
  them; they are not the public comments.
- **Contributors.** An admin names accounts that are not staff as contributors
  (`PUT /contributors/:userId`). A contributor writes drafts of their own under `/mine`, takes locks,
  leaves notes and asks for a review on those drafts, and nothing else: no publishing, scheduling,
  deleting, tags, categories or other people's posts. Their draft cannot be edited while it is under
  review.
- **Translation state.** `GET /:id/translations` says of each version whether it is `outdated` (the
  post it was translated from got a new text after it) and which languages are missing (`?locales=`
  or every language the blog uses). `POST /:id/translation-current` marks a translation as up to
  date again.
- **Preview links.** `POST /:id/preview-link` returns a token (32 random bytes, shown once, stored
  as a SHA-256) that serves the post through `GET /preview/:token` whatever its status, until it
  expires (72 hours by default, 30 days at most). A new link replaces the previous one.
- **Previewing unsaved work (2.5.0).** A link made with `{ "unsaved": true }` shows, each time it
  is opened, the autosave of whoever made it laid over the saved post: title, text, blocks, SEO
  fields, template and images (the fields a revision keeps), sanitized again on the way out.
  Status, slug, access, author and ids stay the saved post's, and another writer's autosave is
  never shown. The answer then carries `unsaved: true` and `unsavedAt`; with no autosave it is the
  saved post, as before. An editor that shows the site's real preview page in a frame flushes its
  autosave and opens such a link instead of saving, because saving a published post puts it live.
  Migration `0016` adds `with_unsaved` to `blog_preview_links`. The `201` echoes `unsaved`, so a
  client can tell this version from an older one, which refuses the field (its body is strict).
- **Who can read a post (2.4.0).** `access` is `public` (every older post), `members` (any
  signed-in account) or `paid` (a live kon-members grant: one of `accessTierIds` or a tier above
  the lowest of them, as kon-members' tiers are hierarchical; with no `accessTierIds`, any tier of
  level 1 or more). A `paywall` block marks where the free part ends. A reader without access gets
  the blocks drawn before it, the excerpt and `gated: true`; without a `paywall` block, none of the
  body. The rest never leaves the API: not in `blocks`, `blocksHtml`, `content`, the search vector,
  a feed or the `blog:post:published` event. The team always reads everything. kon-members' tables
  are read only when a `paid` post asks; without kon-members, nobody has paid access.
- **RSS and sitemap (2.4.0).** `GET /rss.xml` and `GET /sitemap.xml`: published posts that are
  not `email_only`, with the list's site filter (`collection`, `withoutCollection`) and `locale`.
  A members or paid post goes into the feed as its excerpt only. The sitemap names each
  translation as an `hreflang` alternate.
- **Email per post (2.4.0).** `emailMode` says whether kon-newsletter mails the post when it is
  published (null keeps the old `NEWSLETTER_AUTO_SEND` rule) and `emailNewsletterId` to which
  newsletter. `email_only` keeps the post off the web. `POST /:id/email-test` sends one copy to
  whoever asks.
- **Game patch (2.4.0).** `gamePatch` is the version a post was written for; a site compares it
  with kon-games' `currentPatch` to say a guide may be out of date.
- **Translate with AI (2.6.0).** On the site's own key: a site administrator picks the core agent
  identity that translates and a daily limit of model calls (`PUT /ai/settings`; the model and its
  key are that agent's, set in the panel's Secrets). `POST /:id/ai-translations` translates one
  post and waits; `POST /ai/translation-jobs` takes post ids or a filter and up to 10 languages and
  runs one background job per post × language on the core's queue, with progress at
  `GET /ai/translation-jobs/:jobId`. A language the group lacks becomes a new **draft** made as
  `create-translation` makes one; a version translated from that post is never touched: the fresh
  translation becomes the requester's **autosave** of it, to review, save and then mark current
  with `POST /:id/translation-current`. Title, excerpt, BLUF, FAQ, SEO fields, image alt texts and
  captions and the text of `richtext`, `hero`, `callout`, `spoiler`, `embed` and
  `facebook-group` blocks are translated; block ids, Markdown, links and every other block stay as
  they are, and a translation that changes a link is refused. Each result gets an editorial note
  and a row in `blog_ai_translations` with its agent, provider, model and trace. Nothing is
  published. Migration `0017`.
- **Writing help with AI (2.6.0).** `POST /ai/assist` runs one task on a piece of text with the
  same agent and daily limit: `shorten`, `lengthen` (develops what the text says, adds no facts),
  `proofread` (spelling, grammar and punctuation only), or up to 3 `seo-title` (≤60 characters),
  `excerpt` (≤300) or `meta-description` (≤160) suggestions. It writes nothing: the editor keeps
  what they want. An answer that adds a link the text did not have, or a proofreading that drops
  one, is refused (`502`).
- **The game's glossary (2.6.0).** With kon-games 2.6.0, a game can keep a glossary (names that
  are never translated, official names per language). AI translation and writing help give the
  model the terms of the post's games (or of `gameIds`, for writing help on a post not saved yet)
  that appear in the text, as data, and tell it to write them as listed. kon-blog reads the column
  with SQL; without it there is no glossary and nothing else changes (`src/glossary.ts`).
- **Coming from WordPress.** The separate kon `kon-wordpress` imports a WordPress export into these
  tables (`POST /api/wordpress/import`); its posts carry `source.type = "wordpress"`. Install it for
  the move only.

## Limits

- AI translation is one model call per 12,000 characters of text (at most 8 per post: a longer
  post is a `409`), and the daily limit counts calls, not posts. The slug of an AI draft is
  `<slug>-<locale>`, not translated. An autosave the AI wrote is seen by whoever asked for it only
  (an autosave belongs to one writer); the note on the post says whose it is. A bulk request is at
  most 50 posts and 100 translations.
- A signed-in reader's list is never cached (what they may read depends on who they are), so
  member traffic costs a query per page; anonymous and team pages are cached as before.
- A members or paid post is mailed as its excerpt and a link, never its body: a campaign goes to
  the whole newsletter, not only to those who may read it.

- The scheduler checks once a minute, so a scheduled post goes public up to a minute after its
  date. A `published` post with a future `publishedAt` still waits for its date without the
  scheduler, and its `blog:post:published` fires when the status is set, not when the date arrives.
- A lock only binds clients that take it: a save from someone who never called `PUT /:id/lock` is
  refused only while another person holds the post. Editing a tag, category or the status alone
  goes through the same check.
- Contributors write from `/mine` only: no tags, categories, games, autosave, preview links or
  translations. Policies cannot read the database, so `contribute` lets any signed-in person reach
  those routes and the handler answers `403` (or `404` for someone else's post) when there is no
  `blog_contributors` row.
- `?collection=` reads kon-games' tables in the same database, the way the sites read
  `GET /api/games/collections`; a site with its own rule (another env, a different hub) must filter
  itself. Posts written before `0014` keep the order their games were stored in.
- A warning names the types the shared renderer (`renderBlocks`) does not know. A site's own
  renderer may know more, or fewer: the warning is about the shared one.
- Review and notes send nothing by themselves (no mail, no notification): a frontend reads
  `GET /review-queue` and `GET /:id/notes`, or listens to the `blog:post:review-*` events.
- History covers saves, not deletes: a delete removes the post with its revisions and cannot be
  undone. A post created by `promote-from-source` gets its first revision on its first save.
  `expectedUpdatedAt` only stops a concurrent save when the client sends it.
- A new post has no id, so it cannot be autosaved on the server until it is created.
- `GET /authors` lists accounts that have signed a post, and the caller: the blog cannot list the
  host's accounts, so someone who has never written is not offered.
- A preview link serves the post through the API. Showing it with the site's design needs a page
  on the site that reads `GET /api/blog/preview/:token`; the kon serves no HTML page.
- List search is a substring match on title and excerpt only; the body and the `search_vector`
  column are not searched (since `0012` that column covers the text of the blocks too, for
  whoever queries it). A list page holds at most 100 posts.
- The posts view edits text blocks (Markdown) and old HTML ones as source. Every other block is
  shown by its type and saved as it came: it is edited where it was made.
- No RSS feed and no sitemap: `rss`, `feed` and `sitemap` are only reserved slugs; the kon serves
  neither.
- The blog tables have no row security; every visibility rule lives in the handlers.
- The Facebook re-scrape is an outbound call sent without an access token. No test covers it or the
  image check.

## HTTP API

Reads (anyone; staff also see unpublished posts):

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/blog` | anyone | Paginated list, newest first: `{ docs, totalDocs, totalPages, page, limit, hasNextPage, hasPrevPage }`. Query: `limit` (default 12, max 100), `page`, `category` (slug or uuid), `game` (uuid), `search` (title and excerpt), `locale` (two letters), `status` (`draft`, `published`, `scheduled`, `archived` or `all`; staff only, the public always gets published). Each post carries `categories`, `gameIds`, `tagIds` and `comments`. Query `collection=<slug>` keeps one site's posts (its first game in a collection), `withoutCollection=true` the posts of no collection. |
| `GET /api/blog/slug/:slug` | anyone | One post with `author`, `tagIds`, `gameIds`, `translations`, `blocksHtml`, `interactiveBlocks` and `comments`. |
| `GET /api/blog/:id` | anyone | One post by uuid, with `tagIds`, `categoryIds` and `comments`. A non-uuid id is a 404. |
| `GET /api/blog/seo/:slug` | anyone | SEO, Open Graph, Twitter Card and JSON-LD metadata, plus ready-made HTML tags. Query `siteName`, `baseUrl`, `language` (site language, used for `og:locale` only when the post has no `locale`; `og:locale` comes from the post's `locale`, e.g. `pt` → `pt_BR`, fallback `en_US`); `preview=true` lets staff read an unpublished post. See [SEO_GUIDE.md](SEO_GUIDE.md). |
| `GET /api/blog/geo/:slug` | anyone | The answer-engine payload: SEO summary, `geo_ai` (BLUF, FAQ schema, dataset URL, reading time, word count), body and table of contents. Same query as the SEO route. See [GEO_IMPLEMENTATION_GUIDE.md](GEO_IMPLEMENTATION_GUIDE.md). |
| `GET /api/blog/categories` | anyone | Every category as a flat list with `parentId` and `postCount`, by `displayOrder` then name. Whole, with no page size (declared `unpaginated`). |
| `GET /api/blog/rss.xml` | anyone | RSS 2.0 of published posts that are not `email_only`, newest first. Query: `collection`, `withoutCollection`, `locale`, `baseUrl` (the site's origin for the links), `limit` (1-100, default 20). A members or paid post carries only its excerpt. |
| `GET /api/blog/sitemap.xml` | anyone | Sitemap of the same posts, with `hreflang` alternates per translation group. Same query as the feed, without `limit` (50,000 addresses at most). |
| `GET /api/blog/preview/:token` | whoever holds the token | The post a preview link points at, in the shape of `GET /slug/:slug` plus `preview: true`, whatever its status. A link made with `unsaved: true` shows its maker's autosave over the saved post, with `unsaved: true` and `unsavedAt`. A wrong, expired, replaced or revoked token is a `404`. Sent with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex, nofollow`. |

Writes and editor tools (staff: see [Who can do what](#who-can-do-what)):

| Route | Who | What it does |
| --- | --- | --- |
| `POST /api/blog` | staff | Creates a post (`201`), draft by default, with `tagIds`, `gameIds`, `categoryIds`. `400` for an invalid body, slug or BLUF (more than 50 words), or an author that does not exist; `409` if the slug exists; `422` for blocks with old keys. |
| `PATCH /api/blog/:id` | staff | Changes the fields sent; `tagIds`, `gameIds`, `categoryIds` replace the links when sent. `publishedAt` (ISO 8601, or `null`) schedules or unschedules. With `expectedUpdatedAt` (the `updatedAt` you loaded) a concurrent save answers `409` instead of being overwritten. An agent cannot set `status: published` nor move `publishedAt` on a published post (`403`): it uses `publish-post`. |
| `POST /api/blog/:id/publish` | staff | Sets `status: published` and `publishedAt` to now. |
| `POST /api/blog/:id/email-test` | staff | Asks kon-newsletter for one copy of the post's mail, to the asker's own address (`202`). `409` without kon-newsletter, `400` for an account with no address. Nothing is written. |
| `DELETE /api/blog/:id` | staff | Deletes the post and its links. Cannot be undone. `{ deleted: true, id }`. |
| `POST /api/blog/categories` | staff | Creates a category (`201`). `409` if the slug exists, `400` if the parent does not. |
| `PATCH /api/blog/categories/:id` | staff | Renames, moves or reorders a category. `409` if the move would make it its own ancestor or the slug is taken. |
| `DELETE /api/blog/categories/:id` | staff | Deletes a category; its posts stay, without it. Child categories move to the root. |
| `POST /api/blog/validate-seo` | staff | Scores a title, description, focus keyword, content and optional image against the SEO limits. Saves nothing. |
| `POST /api/blog/validate-image` | staff | Checks an image URL, size, weight and type against what WhatsApp and Open Graph previews need. See [WHATSAPP_OG_GUIDE.md](WHATSAPP_OG_GUIDE.md). |
| `POST /api/blog/:slug/refresh-og-cache` | staff | Asks the Facebook Graph API to re-scrape `<baseUrl>/blog/<slug>` (`baseUrl` query, default the API origin). An outbound call. |
| `POST /api/blog/promote-from-source` | staff; admin for tables | Creates a post from a dataset entry (`sourceType: "dataset"`, `datasetId`, `entryId`) or from a row of any table (`sourceType: "kon"`, admin only; tables whose names look like auth, agent, secret, session, token, OAuth, webhook, audit or system tables are refused). `titleTemplate` fills `{field}` from the source. |
| `GET /api/blog/authors` | staff | `{ docs }` of the accounts that have signed a post plus the caller, each with `name`, `image` and `postCount`. |
| `GET /api/blog/:id/revisions` | staff | The post's history, newest first, without the text: `{ docs, total }` with `savedBy`, `writer`, `title`, `words`, `createdAt`. |
| `GET /api/blog/:id/revisions/:revisionId` | staff | One revision with its `snapshot`. |
| `POST /api/blog/:id/revisions/:revisionId/restore` | staff | Writes that revision's fields back to the post and records the result as a new revision. |
| `PUT /api/blog/:id/autosave` | staff | Keeps the caller's unsaved work (editorial fields only; anything else is a `422`). Optional `baseUpdatedAt`. `{ id, savedAt }`. |
| `GET /api/blog/:id/autosave` | staff | `{ autosave }`: the caller's own autosave with `snapshot`, `savedAt` and `stale`, or `null`. |
| `DELETE /api/blog/:id/autosave` | staff | Discards the caller's own autosave. `{ deleted }`. |
| `PUT /api/blog/:id/pending` | staff | Keeps the post's next text for a release (editorial fields only; anything else is a `422`), replacing the one there was. `409` while someone else holds the lock. `{ id, savedAt }`. |
| `GET /api/blog/:id/pending` | staff | `{ pending }`: `snapshot`, `savedBy`, `writer`, `savedAt`, `postUpdatedAt` and `stale`, or `null`. |
| `DELETE /api/blog/:id/pending` | staff | Discards the pending version. `{ deleted }`. |
| `POST /api/blog/:id/preview-link` | staff | Makes the post's preview link (`201`): `{ token, path, expiresAt, unsaved }`. Body `expiresInHours` (1 to 720, default 72) and `unsaved` (default `false`: `true` shows the caller's autosave too). Replaces the previous link. |
| `GET /api/blog/:id/preview-link` | staff | `{ active, expiresAt }`. The token cannot be read again. |
| `DELETE /api/blog/:id/preview-link` | staff | Revokes the link. `{ revoked }`. |
| `GET /api/blog/:id/translations` | staff | `{ groupId, docs, missingLocales }`: every post of the translation group, drafts included, with `locale`, `status`, `current`, `translatedFromId` and `outdated`. Query `locales=es,en,pt` (default: every language the blog uses) sets which are missing. |
| `POST /api/blog/:id/translations` | staff | Creates a draft in another language from this post (`201`) and ties both to one group. Body `locale`, optional `title`, `slug` (default `<slug>-<locale>`), `copyContent` (default true), `authorId`. `409` if the group already has that language (`existingId`) or the slug is taken; `400` for the post's own language. |
| `POST /api/blog/:id/ai-translations` | staff | Translates the post into `locale` with AI and waits (`201`): `{ translation, post, autosave }`. A missing language is a new draft (`post`; optional `authorId` as on `create-translation`); a version translated from this post gets the caller's autosave instead (`autosave`), the post untouched. `400` own language; `409` no agent engine, no agent chosen, unsaved work of the caller on that version, a version translated from another post, or a taken slug; `429` past today's calls; `502` an unusable answer (nothing written); `422` a filter stopped it. |
| `GET /api/blog/:id/ai-translations` | staff | `{ docs, limit, offset, hasMore }`: the AI translations the post was the source or the result of, with `kind`, `status` and `generated` (agent, provider, model, trace). Query `limit` (≤100), `offset`. |
| `POST /api/blog/:id/translation-current` | staff | Marks a translation as matching its original again (`outdated: false` until the original changes). `400` for a post that is not a translation. |
| `POST /api/blog/:id/schedule` | staff | Body `publishedAt` (a future instant): sets `status: scheduled` and who scheduled it; the scheduler publishes it when the time comes. `400` for a past time. |
| `GET /api/blog/calendar` | staff | `{ docs, truncated }`: the posts dated from `from` (inclusive) to `to` (exclusive, at most 93 days later), oldest first: drafts by `plannedAt`, published and scheduled posts by `publishedAt`. Each has `date`, `dateKind` (`planned`, `scheduled`, `published`) and `collection`. Optional `collection`, `withoutCollection` as on the list. At most 1000 posts. |
| `GET /api/blog/review-queue` | staff | Paginated `{ docs, totalDocs, page, hasNextPage }` of the posts in one review state (`state`, default `requested`), oldest request first. Query `limit` (≤100), `page`. |
| `POST /api/blog/:id/review/approve` | staff | Approves a post under review. `409` when nobody asked for a review. |
| `POST /api/blog/:id/review/changes` | staff | Sends it back to its writer (`changes_requested`); optional `note` is kept on the post. |
| `GET /api/blog/ai/settings` | staff | `{ settings, engine, ready, queue, callsLeftToday }`: the agent that translates (`translatorAgentId`) and `dailyLimit`. |
| `PUT /api/blog/ai/settings` | admin | Body `translatorAgentId` (null turns AI translation off) and `dailyLimit` (0 to 100000, default 200). A person who is a site administrator only. |
| `POST /api/blog/ai/assist` | staff | Body `task` (`shorten`, `lengthen`, `proofread`, `seo-title`, `excerpt`, `meta-description`), `text` (≤20,000 characters), `locale`, optional `title`, `postId` or `gameIds` (whose glossaries go along). `{ task, result, suggestions, glossaryTerms, generated }`: `result` for rewrites, up to 3 `suggestions` otherwise. Writes nothing. `409` no agent; `429` past today's calls; `502` an unusable answer or one that adds a link. |
| `POST /api/blog/ai/translation-jobs` | staff | Body `postIds` (≤50) or `filter` (`status`, `locale`, `collection`, `withoutCollection`: the originals that match, ≤50), `locales` (≤10), `includeCurrent`, `authorId`. `202` with `{ job, items, notFound }`: every post × language planned as `queued` or `skipped` with the reason. `400` past 100 translations, `429` past today's calls, `409` without a job queue or an agent. |
| `GET /api/blog/ai/translation-jobs` | staff | `{ docs, limit, offset, hasMore }` of the jobs, newest first, with `counts` and `finished`. |
| `GET /api/blog/ai/translation-jobs/:jobId` | staff | `{ job, items }`: the progress, and each item's `status`, `targetPostId`, `autosaveId`, `error` and `generated`. |
| `POST /api/blog/ai/translation-jobs/:jobId/cancel` | staff | Queued items become `cancelled`; running ones older than 15 minutes `failed`. What was written stays. |
| `GET /api/blog/contributors` | admin | `{ docs }` of the contributors with `name`, `addedBy`, `createdAt`. |
| `PUT /api/blog/contributors/:userId` | admin | Makes an existing account a contributor (idempotent). `404` for an account that does not exist. |
| `DELETE /api/blog/contributors/:userId` | admin | Stops it being one; its posts stay. `{ removed }`. |

Editorial work shared with contributors (staff on any post; a contributor only on posts they sign;
anyone else gets `403` on `/mine` and `404` on a post):

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/blog/mine` | staff, contributor | The caller's own posts, any status, newest change first, with `reviewState`. Query `limit` (≤100), `page`. |
| `POST /api/blog/mine` | staff, contributor | Creates a draft signed by the caller (`201`): `title`, `slug`, `excerpt`, `blocks`, `layout`, `locale`, `featuredImageId`, `seoOverrides`. Anything else is a `422`. |
| `GET /api/blog/mine/:id` | staff, contributor | One of the caller's posts in the shape of `GET /slug/:slug`, drafts included. |
| `PATCH /api/blog/mine/:id` | staff, contributor | Saves those fields on the caller's own draft, with optional `expectedUpdatedAt`. `409` when it is not a draft, is under review, is locked by someone else or was saved since. |
| `PUT /api/blog/:id/lock` | staff, contributor | Takes or renews the edit lock (120 s): `{ locked, mine, holder, expiresAt }`. `409` with the holder when someone else has it; staff may send `takeOver: true`. |
| `GET /api/blog/:id/lock` | staff, contributor | Who holds the lock, if anyone. |
| `DELETE /api/blog/:id/lock` | staff, contributor | Lets go of the caller's lock. `{ released }`. |
| `GET /api/blog/:id/notes` | staff, contributor | `{ docs }` of the post's notes, oldest first, with `author`, `resolved`. |
| `POST /api/blog/:id/notes` | staff, contributor | Adds a note (`201`), `body` 1 to 4000 characters. |
| `POST /api/blog/:id/notes/:noteId/resolve` | staff, contributor | Resolves a note (`resolved: false` opens it again). |
| `DELETE /api/blog/:id/notes/:noteId` | staff, contributor | Deletes the caller's own note (an admin: any). |
| `POST /api/blog/:id/review/request` | staff, contributor | Sends a draft for review. `409` when it is not a draft. |
| `GET /api/blog/posts/count` | staff | How many posts there are, drafts included: `{ count }`, for the admin panel's home. |
| `GET /api/blog/source/:postId` | staff | The `source` record a promoted post came from, including the full source row. |

Served by the Kitsuden core, not by this kon:

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/blog/posts/count` | staff | `{ count }` of `blog_posts` for the admin home page; `0` when the blog is not installed. |

## Who can do what

The policy is `src/blog.policy.ts`, with two resources:

| Resource | Actions | Allowed |
| --- | --- | --- |
| `blog_post` | `viewUnpublished`, `create`, `update`, `publish`, `delete`, `promote`, `useTools` | staff: role `admin` or `editor`, or an agent with `admin`, `blog:*` or `kon:blog:*` (`isEffectiveStaff(user, "blog")`) |
| `blog_post` | `promoteFromTable`, `manageContributors` | role `admin` only |
| `blog_post` | `review` | staff, as above |
| `blog_post` | `contribute` | staff, or any signed-in person who is not an agent; the handler then requires a row in `blog_contributors` and a post the caller signs |
| `blog_category` | `create`, `update`, `delete` | staff, as above |
| `blog_ai` | `viewSettings`, `translate` | staff, as above |
| `blog_ai` | `configure` | role `admin` only (the handler also refuses an agent with `admin` scopes) |

An ordinary signed-in account is not staff: writes answer `403` (and `401` without a session).
`content:edit` does not open the blog.

For the public, unpublished posts are a `404` on every read (by slug, by id, SEO and GEO); they are
never a `403`, so their existence is not confirmed. The one read that does not ask who is calling
is `GET /api/blog/preview/:token`, where the token is the credential. For non-staff, `source.snapshot` and
`source.rawData` are stripped from served posts. The blog tables have no row security: these rules
live in the handlers.

## Configuration

No environment variables. AI translation is off until a site administrator chooses an agent with
`PUT /api/blog/ai/settings` (stored in `blog_ai_settings`); it needs the core's agent engine, and
bulk translation the core's job queue for kons (`ctx.queue`, queue `blog:ai-translations`). The SEO and GEO routes take the site
name and base URL from their `siteName` and `baseUrl` query parameters (defaults: `Kitsuden CMS`
and the API's own origin).

## Agents and MCP

Every operation except `refresh-og-cache` (it calls Facebook with a caller-chosen base URL),
`preview-by-token` (a public read for people who hold a link) and `update-ai-settings` (which agent
and key the site's AI spends on is an administrator's call) is an MCP tool named
`blog__<operation>`:

| Operation | MCP tool | Fine scope | Writes | Sensitive |
| --- | --- | --- | --- | --- |
| `list-posts` | `blog__list-posts` | `kon:blog:list-posts` | no | no |
| `get-by-slug` | `blog__get-by-slug` | `kon:blog:get-by-slug` | no | no |
| `get-post` | `blog__get-post` | `kon:blog:get-post` | no | no |
| `post-seo` | `blog__post-seo` | `kon:blog:post-seo` | no | no |
| `post-geo` | `blog__post-geo` | `kon:blog:post-geo` | no | no |
| `list-categories` | `blog__list-categories` | `kon:blog:list-categories` | no | no |
| `validate-seo` | `blog__validate-seo` | `kon:blog:validate-seo` | no | no |
| `validate-image` | `blog__validate-image` | `kon:blog:validate-image` | no | no |
| `count-posts` | `blog__count-posts` | `kon:blog:count-posts` | no | no |
| `post-source` | `blog__post-source` | `kon:blog:post-source` | no | no |
| `create-post` | `blog__create-post` | `kon:blog:create-post` | yes | no |
| `update-post` | `blog__update-post` | `kon:blog:update-post` | yes | no |
| `publish-post` | `blog__publish-post` | `kon:blog:publish-post` | yes | yes |
| `delete-post` | `blog__delete-post` | `kon:blog:delete-post` | yes | yes (DELETE) |
| `create-category` | `blog__create-category` | `kon:blog:create-category` | yes | no |
| `update-category` | `blog__update-category` | `kon:blog:update-category` | yes | no |
| `delete-category` | `blog__delete-category` | `kon:blog:delete-category` | yes | yes (DELETE) |
| `promote-from-source` | `blog__promote-from-source` | `kon:blog:promote-from-source` | yes | no |
| `list-authors` | `blog__list-authors` | `kon:blog:list-authors` | no | no |
| `list-revisions` | `blog__list-revisions` | `kon:blog:list-revisions` | no | no |
| `get-revision` | `blog__get-revision` | `kon:blog:get-revision` | no | no |
| `restore-revision` | `blog__restore-revision` | `kon:blog:restore-revision` | yes | no |
| `save-autosave` | `blog__save-autosave` | `kon:blog:save-autosave` | yes | no |
| `get-autosave` | `blog__get-autosave` | `kon:blog:get-autosave` | no | no |
| `discard-autosave` | `blog__discard-autosave` | `kon:blog:discard-autosave` | yes | no |
| `save-pending-version` | `blog__save-pending-version` | `kon:blog:save-pending-version` | yes | no |
| `get-pending-version` | `blog__get-pending-version` | `kon:blog:get-pending-version` | no | no |
| `discard-pending-version` | `blog__discard-pending-version` | `kon:blog:discard-pending-version` | yes | no |
| `create-preview-link` | `blog__create-preview-link` | `kon:blog:create-preview-link` | yes | yes |
| `preview-link-state` | `blog__preview-link-state` | `kon:blog:preview-link-state` | no | no |
| `revoke-preview-link` | `blog__revoke-preview-link` | `kon:blog:revoke-preview-link` | yes | no |
| `list-translations` | `blog__list-translations` | `kon:blog:list-translations` | no | no |
| `create-translation` | `blog__create-translation` | `kon:blog:create-translation` | yes | no |
| `calendar` | `blog__calendar` | `kon:blog:calendar` | no | no |
| `review-queue` | `blog__review-queue` | `kon:blog:review-queue` | no | no |
| `list-contributors` | `blog__list-contributors` | `kon:blog:list-contributors` | no | no |
| `add-contributor` | `blog__add-contributor` | `kon:blog:add-contributor` | yes | yes |
| `remove-contributor` | `blog__remove-contributor` | `kon:blog:remove-contributor` | yes | no |
| `list-my-posts` | `blog__list-my-posts` | `kon:blog:list-my-posts` | no | no |
| `create-my-draft` | `blog__create-my-draft` | `kon:blog:create-my-draft` | yes | no |
| `get-my-post` | `blog__get-my-post` | `kon:blog:get-my-post` | no | no |
| `update-my-draft` | `blog__update-my-draft` | `kon:blog:update-my-draft` | yes | no |
| `schedule-post` | `blog__schedule-post` | `kon:blog:schedule-post` | yes | yes |
| `acquire-lock` | `blog__acquire-lock` | `kon:blog:acquire-lock` | yes | no |
| `lock-state` | `blog__lock-state` | `kon:blog:lock-state` | no | no |
| `release-lock` | `blog__release-lock` | `kon:blog:release-lock` | yes | no |
| `list-notes` | `blog__list-notes` | `kon:blog:list-notes` | no | no |
| `add-note` | `blog__add-note` | `kon:blog:add-note` | yes | no |
| `resolve-note` | `blog__resolve-note` | `kon:blog:resolve-note` | yes | no |
| `delete-note` | `blog__delete-note` | `kon:blog:delete-note` | yes | no |
| `request-review` | `blog__request-review` | `kon:blog:request-review` | yes | no |
| `approve-review` | `blog__approve-review` | `kon:blog:approve-review` | yes | yes |
| `request-changes` | `blog__request-changes` | `kon:blog:request-changes` | yes | no |
| `mark-translation-current` | `blog__mark-translation-current` | `kon:blog:mark-translation-current` | yes | no |
| `get-ai-settings` | `blog__get-ai-settings` | `kon:blog:get-ai-settings` | no | no |
| `assist-with-ai` | `blog__assist-with-ai` | `kon:blog:assist-with-ai` | yes | no |
| `translate-post-with-ai` | `blog__translate-post-with-ai` | `kon:blog:translate-post-with-ai` | yes | no |
| `list-post-ai-translations` | `blog__list-post-ai-translations` | `kon:blog:list-post-ai-translations` | no | no |
| `start-ai-translation-job` | `blog__start-ai-translation-job` | `kon:blog:start-ai-translation-job` | yes | yes |
| `list-ai-translation-jobs` | `blog__list-ai-translation-jobs` | `kon:blog:list-ai-translation-jobs` | no | no |
| `get-ai-translation-job` | `blog__get-ai-translation-job` | `kon:blog:get-ai-translation-job` | no | no |
| `cancel-ai-translation-job` | `blog__cancel-ai-translation-job` | `kon:blog:cancel-ai-translation-job` | yes | no |
| `update-ai-settings` | not exposed | `kon:blog:update-ai-settings` | yes | no |
| `preview-by-token` | not exposed | none (public) | no | no |
| `refresh-og-cache` | not exposed | `kon:blog:refresh-og-cache` | no | no |

The policy scopes `blog_post:<action>` and `blog_category:<action>` also grant them. When an admin
turns human approval on, `publish-post`, `schedule-post`, `approve-review`, `add-contributor`,
`delete-post`, `delete-category`, `create-preview-link` (it takes a draft outside the team) and
`start-ai-translation-job` (it spends the site's AI budget on many posts) are the ones held by
default. An agent cannot schedule through `create-post` or `update-post` either
(`403`), and is never a contributor. Notes for agents: [AGENTS.md](AGENTS.md).

## Guides

| Guide | What it covers |
| --- | --- |
| [SEO_GUIDE.md](SEO_GUIDE.md) | The SEO route, `seoOverrides`, limits, warnings and score. |
| [GEO_IMPLEMENTATION_GUIDE.md](GEO_IMPLEMENTATION_GUIDE.md) | BLUF, FAQ and dataset fields, the GEO payload, BLUF validation. |
| [WHATSAPP_OG_GUIDE.md](WHATSAPP_OG_GUIDE.md) | Open Graph images for WhatsApp, Facebook and LinkedIn; the image check. |
| [SOCIAL_PREVIEW_GUIDE.md](SOCIAL_PREVIEW_GUIDE.md) | The editor's share previews and the routes that check a shared post. |
| [DATAEXPLORER_CONFIG.md](DATAEXPLORER_CONFIG.md) | Pointing the admin panel's DataExplorer (Kitsuden core) at the blog list. |

## Tests

| File | What it covers |
| --- | --- |
| `tests/unit/sec-blog-routes.test.ts` | Ordinary accounts are not staff, drafts and agents, mass assignment, public reads, promote-from-source. |
| `tests/unit/sec-blog-sanitize.test.ts` | HTML and markdown sanitizing of bodies and blocks. |
| `tests/unit/drafts-not-public.test.ts` | Public reads hide unpublished and future posts. |
| `tests/unit/blog-publish-on-edit.test.ts` | `PATCH` with `publishedAt` and status. |
| `tests/unit/blog-docs-review-fixes.test.ts` | `blog:post:published` on create-as-published, category `description`, `og:locale` from the post language. |
| `tests/unit/blog-and-comments.test.ts` | Comment thread info and counts on posts. |
| `tests/unit/english-block-keys.test.ts` | `0010_english_block_keys.sql` and the 422 for old keys. |
| `tests/unit/blog-ai-translation.test.ts` | AI translation: settings, one post (draft, autosave, links, provenance, limits), bulk jobs (plan, per-item failures, cancel), migration `0017`. |
| `tests/unit/event-blog-newsletter.test.ts` | The `blog:post:published` event kon-newsletter listens to. |
| `kons/kon-blog/blog.simple.test.ts`, `kons/kon-blog/blog.sandbox.test.ts` | Bun tests of the router and SEO helpers. |

```bash
pnpm vitest run tests/unit/sec-blog-routes.test.ts
pnpm vitest run tests/unit/sec-blog-sanitize.test.ts
pnpm vitest run tests/unit/drafts-not-public.test.ts
pnpm vitest run tests/unit/blog-publish-on-edit.test.ts
pnpm vitest run tests/unit/blog-ai-translation.test.ts
pnpm test:bun        # the bun tests in kons/kon-blog (needs Bun)
```

## License

MIT.
