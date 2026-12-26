- **One kon-schema.json: this repository's copy is the core's.** `schemas/kon-schema.json` had
  drifted from `packages/schemas/kon-schema.json`: it required `category` and fixed its five
  values, which the core does not. `pnpm kon:sync` now copies the core's schema over it, and
  `pnpm kon:sync:check` (CI) fails when they differ. The five categories, still required here, are
  in `scripts/categories.mjs`, shared by `maturity.mjs` and the guards.
- **The agent eval harness runs from this repository.** `extras/from-core/apps/api/evals/agents-mcp`
  imported the kons from `packages/kons/` and the core from `../../src`, paths of the core
  repository it came from. It now imports them from `kons/` and from the core linked at
  `.kitsuden`, and `--agent nulo` is accepted as its usage says (the code expected `nullable`).
