# AGENTS.md — kon-wordpress

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Keep it true when the kon changes.

## What it is

The move from WordPress to kon-blog. One operation, `import-site`, reads a WordPress export (WXR)
and writes kon-blog posts and categories. It owns no tables and is meant to be removed once the
site has moved; the posts it wrote are kon-blog's and stay.

## Calling it

- Always `import-site` with `dryRun: true` first, and show the person the report: the posts, who
  signs each one (`authors[].signsAs`), the slugs that changed, the images still on WordPress.
  Then the same body with `dryRun: false`.
- Map the WordPress logins to accounts with `authors`; the rest sign as `defaultAuthorId`, or as
  the caller when it is a person. An agent key is not an account: give `defaultAuthorId`.
- A `409` means kon-blog is missing or older than 2.3.0: say so, do not retry.
- It is sensitive: with approval on, a `202 KITSUDEN_E_APPROVAL_REQUIRED` means a person approves.
- Importing the same file again is safe: what is already here comes back as `exists`.

## Map of the code

| File | What it holds |
| --- | --- |
| `index.ts` | The kon: mount, rate limit, the operation, the policy. |
| `wordpress.wxr.ts` | `parseWxr`: reads the export without an XML library (CDATA masked first). |
| `wordpress.blocks.ts` | `wordpressToBlocks`, `htmlToMarkdown`: a Gutenberg or classic body as blocks. |
| `wordpress.import.ts` | `import-site`: the plan (`dryRun`), categories, posts in savepoints, the report. |
| `wordpress.blog.ts` | kon-blog's tables as this kon writes them, `blogReady`, kon-blog's slug rules repeated. |
| `wordpress.policy.ts` | `wordpress_import:run`: admin only. |

## Rules that must hold

- **No import from kon-blog.** A kon does not import another kon. `wordpress.blog.ts` declares
  only the columns this kon writes, and `blogReady` checks them before any write. When kon-blog
  renames or drops one of them, change that file in the same change.
- **No `blog:post:published`.** An import is not news; the newsletter would mail the archive.
- **Only blocks the shared renderer draws**, every `richtext` with its `format` stated, and no
  `javascript:`/`data:` link. kon-blog cleans HTML when it serves; do not rely on more than that.
- **The duplicate check** is `source.type = 'wordpress'`, `source.site` and `source.recordId`:
  keep those three keys.
- **Each post in its own savepoint** (`withSavepoint`): one bad post is a `fail` in the report,
  not the end of the import.
- No tables, no migrations: `schema: null`, `tables: []`.

## Changing it

- Version in `package.json`, then `pnpm kon:sync`; changelog in `changelog.d/<name>.md`.
- A new route goes in `authorization-matrix.kons.json` and in the README's HTTP table.
- A new WordPress block type: add it to `segmentUnits` in `wordpress.blocks.ts` and a case to the
  test; check `renderBlocks(...).unknownAll` stays empty.

## Tests

```bash
pnpm vitest run tests/unit/kon-wordpress-import.test.ts
```

It runs on PGlite with kon-blog's own migrations, so a kon-blog migration that breaks the import
fails here.
