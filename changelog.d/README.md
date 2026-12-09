# Changelog entries not released yet

One file per pull request, instead of an edit to `CHANGELOG.md`: two pull requests that both
edit the top of `## Unreleased` conflict there, and two files never do.

- **Name:** what the pull request does, in lower case with dashes: `kon-crm-deal-brief.md`,
  `tallao-from-npm.md`. One file per pull request; several entries in it if it ships several
  things.
- **Content:** the entry as it will read in `CHANGELOG.md`, a list item with no heading:

  ```markdown
  - **kon-crm 1.3.1: the deal brief counts open tasks.** `get-deal-brief` …
  ```

- **Check:** `pnpm changelog:check` (CI runs it, and fails a pull request that adds an entry to
  `## Unreleased` in `CHANGELOG.md` instead).
- **Preview:** `pnpm changelog` prints the entries, newest first.
- **Release:** `pnpm changelog --release [version]` moves them into `CHANGELOG.md` under
  `## <version> — <date>` (the root `package.json` version by default) and deletes the files.
