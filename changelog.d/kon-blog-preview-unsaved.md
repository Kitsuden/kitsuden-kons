- **kon-blog 2.5.0: a preview link can show unsaved work.** Migration `0016`.
  `POST /api/blog/:id/preview-link` takes `unsaved: true`; `GET /api/blog/preview/:token` then
  shows the link maker's own autosave (never another writer's) over the saved post, sanitized
  again, with `unsaved: true` and `unsavedAt`. Status, slug, access, author and ids stay the saved
  post's; with no autosave the answer is the saved post as before. The `201` echoes `unsaved`. An
  editor can preview the site's real page without saving, which on a published post means going
  live.
