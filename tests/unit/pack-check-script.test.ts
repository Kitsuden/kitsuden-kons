/**
 * scripts/pack-check.mjs: what npm would publish of a kon imports only what its package.json
 * declares. A folder with its own package.json (kon-koe-baileys' sidecar/) is a separate program
 * shipped as source: its imports answer to that package.json, not to the kon's.
 */
import { describe, expect, test } from "vitest";

import { checkFiles } from "../../scripts/pack-check.mjs";

const kon = { name: "@kitsuden/kon-x", peerDependencies: { "@kitsuden/kon-sdk": "^0.9.5-beta" } };

function check(files: Record<string, string>): string[] {
  return checkFiles("kon-x", kon, ["kon.json", "package.json", ...Object.keys(files)], (f: string) => files[f] ?? "{}");
}

describe("pack-check: separate programs inside a kon", () => {
  test("a nested program's imports are checked against its own package.json", () => {
    expect(
      check({
        "index.ts": `import { queue } from "@kitsuden/kon-sdk";`,
        "sidecar/package.json": JSON.stringify({ dependencies: { baileys: "7.2.2" } }),
        "sidecar/src/app.ts": `import makeWASocket from "baileys";\nimport { x } from "./util.js";`,
        "sidecar/src/util.ts": `export const x = 1;`,
      })
    ).toEqual([]);
  });

  test("an import neither package.json declares is still caught, in the program and in the kon", () => {
    expect(
      check({
        "index.ts": `import "baileys";`,
        "sidecar/package.json": JSON.stringify({ dependencies: {} }),
        "sidecar/src/app.ts": `import QR from "qrcode";`,
      })
    ).toEqual([
      `index.ts: imports "baileys", which package.json does not declare`,
      `sidecar/src/app.ts: imports "qrcode", which package.json does not declare`,
    ]);
  });
});
