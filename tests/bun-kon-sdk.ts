/**
 * Preload of `pnpm test:bun` (scripts/bun-tests.mjs): `@kitsuden/kon-sdk` is the engine of the
 * Kitsuden checkout linked at ./.kitsuden, as in vitest.config.ts.
 *
 * A kon imports @kitsuden/kon-sdk, whose values a running server registers. Registering a host
 * here would import the engine (and the core's `db`) before the tests' `mock.module` calls; a
 * virtual module defers that to the first import of a kon, as `@kitsuden/engine` did.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const engine = join(import.meta.dir, "..", ".kitsuden", "packages", "engine");
const reexport = (file: string) => () => ({
  contents: `export * from ${JSON.stringify(pathToFileURL(join(engine, file)).href)};`,
  loader: "ts" as const,
});

Bun.plugin({
  name: "kitsuden-kons-kon-sdk",
  setup(build) {
    build.module("@kitsuden/kon-sdk", reexport("index.ts"));
    build.module("@kitsuden/kon-sdk/zod", reexport("zod.ts"));
  },
});
