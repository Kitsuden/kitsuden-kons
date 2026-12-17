# kon-wordpress

Bring a WordPress site into Kitsuden. The file WordPress writes in Tools → Export (WXR) becomes
kon-blog posts: the body as blocks, with categories, authors, dates, status and the SEO title and
description. It is a kon of its own so that a site that never came from WordPress does not carry
it: install it for the move, and remove it when the old site is closed.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| experimental | content | 0.1.0 | `/api/wordpress` | kon-blog 2.3.0 or later |

Built with the kon SDK: each route is an operation declared once, and the router, the OpenAPI and
the MCP tool come from it. Notes for AI agents: [AGENTS.md](AGENTS.md).

## Install

Inside a Kitsuden project with kon-blog installed: `kitsuden kon add wordpress`, then restart the
API. It creates no tables: the posts it imports are kon-blog's, and stay when this kon is removed.

## What it adds

- **One import operation.** `POST /api/wordpress/import` takes the export as text in `xml` (up to
  64 MB) and creates a kon-blog post for each WordPress post in it.
- **A dry run first.** With `dryRun: true` nothing is written and the answer is the same report:
  what would be created, what is already here, what is skipped and why.
- **The body as blocks.** Gutenberg and classic-editor bodies alike: Markdown `richtext` where
  the HTML allows it, galleries as `image-gallery`, YouTube and Vimeo as `embed`, separators as
  `divider`, and HTML `richtext` for what Markdown cannot say (tables, iframes, styled text).
  kon-blog cleans that HTML every time it serves the post.
- **What comes across**: title, slug (a taken one gets a suffix, and the report says so), excerpt,
  status and date (a `future` post goes to kon-blog's scheduler; one whose date has passed is
  published), author (`authors` maps WordPress logins to accounts; the rest sign as
  `defaultAuthorId` or as the person importing), categories (created when missing, parents
  first), the Yoast or Rank Math title and description, whether comments are open.
- **Importing twice is safe.** Each post keeps `source.type = "wordpress"`, the site's address and
  its WordPress id: the same file imported again marks what is already here as `exists`.
- **The report**: `counts`, each post's `action` (`create`, `exists`, `skip`, `fail`) with its slug
  and notes, the authors and who signs for them, the categories, the tags left out, the image
  hosts and cover images, and the old paths to redirect to the new slugs.

## Limits

- Pages, tags (kon-blog's tags are kon-games' games), comments and menus are not imported; the
  report counts them.
- Images keep their WordPress address. Copy them, and the cover images the report lists, before
  closing the old site: kon-blog wants a media library item as a cover, so the cover's address
  is kept in `source.snapshot.featuredImageUrl` only.
- Password-protected and private posts come in as drafts.
- Shortcodes other than `[caption]` and `[embed]` stay as text, and the post's notes name them.
- An imported post does not emit `blog:post:published`: an import is not news, and a newsletter
  listening for it would mail a whole archive.
- One request takes up to 64 MB and 20,000 items. A bigger site is exported by date range in
  WordPress and imported in parts.
- It writes kon-blog's tables directly (a kon does not import another kon). With kon-blog missing
  or older than 2.3.0 it answers `409` and writes nothing.

## HTTP API

| Route | Who | What it does |
| --- | --- | --- |
| `POST /api/wordpress/import` | admin | Imports a WordPress export. Body `xml` (the WXR file as text, up to 64 MB), optional `dryRun` (default false), `authors` (`{ "<wp login>": "<account id>" }`), `defaultAuthorId`, `locale` (default the export's language), `statuses` (default `publish`, `future`, `draft`, `pending`, `private`). Answers the report. `400` for a file that is not a WordPress export or an author that is not an account; `409` without kon-blog 2.3.0; `413` over 64 MB. |

## Who can do what

| Resource | Action | Who |
| --- | --- | --- |
| `wordpress_import` | `run` | A human admin, or an agent whose key grants it (then a person approves, when approval is on). |

## Configuration

None. The import runs with the caller's account; the authors are the accounts the request names.

## Agents and MCP

| Operation | MCP tool | Fine scope | Sensitive | Needs approval |
| --- | --- | --- | --- | --- |
| `import-site` | `wordpress__import-site` | `kon:wordpress:import-site` | yes | yes |

With human approval on, `import-site` waits for a person: a `202` answers with the proposal.

## Tests

| File | What it covers |
| --- | --- |
| `tests/unit/kon-wordpress-import.test.ts` | The WXR reader, the body converter (Gutenberg, classic, Markdown escaping, blocks the renderer draws) and `POST /api/wordpress/import` on real SQL with kon-blog's migrations: dry run, import, re-import, slugs, statuses, authors, 401/403/400/409. |

```bash
pnpm vitest run tests/unit/kon-wordpress-import.test.ts
```

## License

MIT
