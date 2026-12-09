- **Changelog entries go in `changelog.d/`, one file per pull request.** Every pull request
  added its entry at the top of `## Unreleased` in `CHANGELOG.md`, so any two open pull requests
  conflicted there. A pull request now writes `changelog.d/<name>.md`; `pnpm changelog` prints
  the entries, `pnpm changelog --release [version]` moves them into `CHANGELOG.md` and deletes the
  files, and `pnpm changelog:check` (in CI) checks them and fails a pull request that adds an
  entry to `## Unreleased` directly (`scripts/changelog.mjs`).
