/**
 * kon-vlkr loading contract
 * ============================================================================
 *
 * What the loader needs and what breaks silently: `loadKons` looks for `mod.kon || mod.default`
 * with `createRouter`; the manifest and the code must agree on the id, the mount path and the
 * tables; the grid view must name a declared table; the migration must create that table.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { kon } from "../../kons/kon-vlkr";

const ROOT = join(__dirname, "..", "..");
const DIR = join(ROOT, "kons", "kon-vlkr");
const manifest = JSON.parse(readFileSync(join(DIR, "kon.json"), "utf8"));

describe("the kon can be loaded", () => {
  it("exports a definition with id, name and createRouter", () => {
    expect(kon.id).toBe("kon-vlkr");
    expect(kon.name).toBe("VLKR");
    expect(typeof kon.createRouter).toBe("function");
  });

  it("mounts where the manifest says", () => {
    expect(kon.mountPath).toBe("/api/vlkr");
    expect(manifest.mount?.path).toBe(kon.mountPath);
    expect(manifest.id).toBe(kon.id);
  });

  it("declares the same tables as the manifest, and every grid view names one", () => {
    const ofManifest = (manifest.tables ?? []).map((t: unknown) => (typeof t === "string" ? t : (t as { name: string }).name));
    expect(ofManifest).toEqual(kon.tables);
    const tables = new Set(kon.tables ?? []);
    const orphans = (kon.admin?.views ?? [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- admin view shape
      .filter((v: any) => v.type === "grid" && !tables.has(v.table));
    expect(orphans).toEqual([]);
  });

  it("ships the migration that creates its table", () => {
    const sql = readFileSync(join(DIR, "migrations", "0000_initial.sql"), "utf8");
    expect(existsSync(join(DIR, "migrations"))).toBe(true);
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS vlkr_documents");
  });
});

describe("the two kons it replaces are gone", () => {
  it("kon-vekstudio and kon-ocr-training are no longer in the repository", () => {
    expect(existsSync(join(ROOT, "kons", "kon-vekstudio"))).toBe(false);
    expect(existsSync(join(ROOT, "kons", "kon-ocr-training"))).toBe(false);
  });
});
