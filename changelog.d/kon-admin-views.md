- **The kons ship their own admin screens** (needs a Kitsuden panel that loads element views; the
  core already drops its copies, Kitsuden/kitsuden#89). Each screen the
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
