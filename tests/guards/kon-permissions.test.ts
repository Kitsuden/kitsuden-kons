/**
 * Every kon can be published, and its declared permissions are its real operations
 * ============================================================================
 *
 * A signed registry refuses a kon.json without `author`, `license`, `kitsuden` and
 * `permissions` (the core's `kitsuden kon publish`, packages/cli/src/registry/manifest.ts).
 * `permissions` is what the person installing a kon from the panel reads and consents to:
 *
 *   scopes     the fine scope of each operation, `kon:<short>:<operation id>`
 *   sensitive  the ids of the operations the core treats as sensitive (`sensitive: true`,
 *              or a DELETE that does not say `sensitive: false`)
 *   hosts      the outside hosts the server code calls
 *
 * It is a consent record, not a runtime limit, so nothing fails when it goes stale: a new
 * operation simply goes unlisted and the next install asks for less than the kon does. This
 * compares scopes and sensitive with the operations the engine really receives. Hosts cannot be
 * derived from the code (a URL the operator configures is not in it): keep them by hand.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { inertCtx, operationsOf, type AnyOperation } from "@kitsuden/engine";
import { isSensitive, operationFineScope, type KonDefinition } from "@kitsuden/shared";
import { beforeAll, describe, expect, it } from "vitest";

const KONS = join(__dirname, "..", "..", "kons");

const konFolders = readdirSync(KONS, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(KONS, e.name, "kon.json")))
  .map((e) => e.name);

function read(kon: string, file: string): Record<string, any> {
  const path = join(KONS, kon, file);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function isDefinition(v: unknown): v is KonDefinition {
  const d = v as { operations?: unknown } | null;
  return !!d && typeof d === "object" && !!d.operations;
}

/** The kon's definition, found the way the loader does: `kon`, `default`, or any export shaped like one. */
function definitionOf(mod: Record<string, unknown>): KonDefinition | null {
  for (const v of [mod.kon, mod.default, ...Object.values(mod)]) if (isDefinition(v)) return v;
  return null;
}

const operations = new Map<string, AnyOperation[]>();
const loadFailures: string[] = [];

beforeAll(async () => {
  // One at a time: `@kitsuden/engine` is in an import cycle and concurrent imports can see it half-loaded.
  for (const kon of konFolders) {
    try {
      const def = definitionOf(await import(join(KONS, kon, "index.ts")));
      operations.set(kon, def ? operationsOf(def, inertCtx()) : []);
    } catch (err) {
      loadFailures.push(`${kon}: ${String(err)}`);
    }
  }
}, 300_000);

describe("kon.json is publishable", () => {
  it("every kon loads", () => {
    expect(loadFailures).toEqual([]);
  });

  for (const kon of konFolders) {
    it(`${kon} declares what a registry requires`, () => {
      const m = read(kon, "kon.json");
      const pkg = read(kon, "package.json");
      const missing = [
        !(m.author ?? pkg.author) && "author",
        !(m.license ?? pkg.license) && "license",
        !(m.kitsuden ?? m.compatibility?.kitsuden ?? pkg.kitsuden?.minVersion) && "kitsuden",
        !m.permissions && "permissions",
      ].filter(Boolean);
      expect(missing, `${kon}/kon.json lacks ${missing.join(", ")}`).toEqual([]);
    });

    it(`${kon} permissions list its operations`, () => {
      const m = read(kon, "kon.json");
      const ops = operations.get(kon) ?? [];
      const declared: string[] = m.permissions?.scopes ?? [];
      const own = `kon:${m.id.replace(/^kon-/, "")}:`;
      const scopes = ops.map((op) => operationFineScope(m.id, op.id));
      const sensitive = ops.filter((op) => isSensitive(op)).map((op) => op.id);

      expect(
        scopes.filter((s) => !declared.includes(s)),
        `${kon}: operations missing from permissions.scopes`
      ).toEqual([]);
      expect(
        declared.filter((s) => s.startsWith(own) && !scopes.includes(s)),
        `${kon}: permissions.scopes names operations the kon no longer has`
      ).toEqual([]);
      expect([...(m.permissions?.sensitive ?? [])].sort(), `${kon}: permissions.sensitive`).toEqual(
        [...sensitive].sort()
      );
    });
  }
});
