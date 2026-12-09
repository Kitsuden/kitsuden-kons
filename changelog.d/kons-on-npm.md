- **Every kon is its own npm package.** The 35 kons import `@kitsuden/kon-sdk` (and
  `@kitsuden/kon-sdk/zod` in schema files) instead of the core's unpublished `@kitsuden/engine`, and
  declare `@kitsuden/kon-sdk` and `@kitsuden/shared` as peer dependencies. A kon that needs another
  depends on it with `workspace:^`, which `pnpm publish` turns into a version range; one it can do
  without is an optional peer (kon-broadcast → kon-esports). `bunx kitsuden install wiki` installs
  `@kitsuden/kon-wiki` from npm in a project made with `npm create kitsuden`.
- **`scripts/pack-check.mjs`** checks each kon the way npm would publish it: only its own files,
  every import declared, the host packages as peers, nothing from a sibling's folder. CI runs it
  on every kon, and `scripts/migrate-to-kon-sdk.mjs --check` keeps `@kitsuden/engine` out.
- **`.github/workflows/publish.yml`** publishes one kon per tag `kon-<id>@<version>` (or by hand,
  with a dry run): the whole CI, the pack check, then `pnpm publish --provenance`, a prerelease
  under the `beta` dist-tag. It needs the `release` environment with `NPM_TOKEN`.
- The root version is 0.9.5-beta, in step with Kitsuden.
