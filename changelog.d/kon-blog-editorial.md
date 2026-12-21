- **kon-blog 2.3.0: history, autosave, preview links, authors, translations and the editorial
  workflow.** What an editor needs around a post, as operations (REST and MCP), with migrations
  `0011` to `0014`:
  - **Revisions on the server.** Creating a post and every save that changes its text, blocks,
    SEO fields, template or images writes a revision (`list-revisions`, `get-revision`,
    `restore-revision`; the newest 50 are kept). Until now the only history was the local draft
    of the browser that wrote it. Restoring never changes status, date, slug or author.
  - **Autosave on the server** (`save-autosave`, `get-autosave`, `discard-autosave`): a writer's
    unsaved work, kept without changing the post, so a published post can be autosaved.
  - **Preview links** (`create-preview-link`, `preview-link-state`, `revoke-preview-link`, and the
    public `GET /api/blog/preview/:token`): a token that shows one unpublished post to whoever
    holds it. Stored as a SHA-256, expiring, one per post; sensitive for an agent.
  - **`list-authors`**: the accounts that have signed a post, for the author selector.
  - **`list-translations` and `create-translation`**: a draft in another language from a post,
    tied to its translation group, instead of pasting a uuid.
  - **The body is the blocks** (migration `0012`). The posts view wrote its text as Markdown into
    `content`, which the sites inject as raw HTML, while every post written since September 2026
    keeps its text in `richtext` blocks. The view now writes in those blocks, shows every other
    block (tier list, deck…) in its place, and leaves `content` alone. A `richtext` block with no
    `format` is stored and served as `markdown`. `0012` states that format on existing blocks,
    moves an old HTML `content` into a last `richtext` block with `format: "html"` without
    touching `updated_at`, and makes search read the text of the blocks. `blocksHtml` now draws
    `html` blocks through the kon's sanitizer instead of escaping them.
  - **Scheduled publishing that publishes** (migration `0013`). A `scheduled` post used to wait
    forever; the kon schedule `publish-scheduled` now publishes it within a minute of its date and
    emits `blog:post:published`. `schedule-post` (sensitive) is how an agent asks for it:
    `status: "scheduled"`, or moving a scheduled date, is now a `403` for an agent on
    `create-post` / `update-post`. Only posts scheduled by a person or an approved `schedule-post`
    are published. **Upgrading publishes what was already scheduled:** the migration hands every
    post that was `scheduled` to the scheduler, and one whose date has already passed goes public
    within a minute of the upgrade.
  - **Edit locks** (`acquire-lock`, `lock-state`, `release-lock`): who is editing a post, for two
    minutes at a time. A save by anyone else while it holds is a `409` naming them. The posts view
    takes, renews and lets go of it, and warns with a "Take over" button.
  - **Review** (`request-review`, `approve-review`, `request-changes`, `review-queue`) and the
    team's **notes** on a post (`list-notes`, `add-note`, `resolve-note`, `delete-note`). Review is
    advice: publishing does not require an approved review.
  - **Contributors** (`list-contributors`, `add-contributor`, `remove-contributor`): accounts that
    are not staff write drafts of their own under `/mine` (`list-my-posts`, `create-my-draft`,
    `get-my-post`, `update-my-draft`) and send them for review; they never publish.
  - **Which translations are out of date**: `list-translations` now gives `outdated`,
    `translatedFromId` and `missingLocales`; `mark-translation-current` clears it.
  - **One site's posts** (migration `0014`): `GET /api/blog?collection=<slug>` lists the posts a
    site shows, by the sites' own rule (the first game in a collection), and
    `withoutCollection=true` the hub's. `gameIds` now keep the order they were sent in.
  - **Planned dates and a calendar**: `plannedAt` on a draft (a plan, it never publishes) and
    `GET /api/blog/calendar?from&to` with the drafts, scheduled and published posts of a range.
  - **Save warnings**: a save with block types the shared renderer does not draw is kept and
    answered with `warnings`; the posts view shows them.
  - **The newsletter mails the body again**: `blog:post:published` carries the post drawn as HTML
    in `post.contentHtml` (the blocks through the shared renderer and this kon's sanitizer), from
    create, update, `publish-post` and the scheduler. Since 0012 the body is in `blocks` and
    `content` is empty, so kon-newsletter's automatic send went out with no body.
