#!/usr/bin/env node
/**
 * Writes catalog.json and catalog/<id>.json: every kon of this repository in files a machine
 * can read.
 *
 *   node scripts/catalog.mjs           rewrite them
 *   node scripts/catalog.mjs --check   exit 1 if any is out of date (CI)
 *
 * ── WHO READS IT ────────────────────────────────────────────────────────────
 *
 * Agents, before they build a kon: the Kitsuden skill and the "Building something new" section
 * of a Kitsuden API's llms.txt tell them to look here first, and `kitsuden kon search` reads it
 * when no registry is configured. The README table is for people; this is the same list with
 * what an agent needs to decide "install, extend or build": the full description, keywords,
 * features, the tables it owns and what it depends on; catalog/<id>.json adds one line per
 * operation.
 *
 * ── WHERE THE OPERATIONS COME FROM ──────────────────────────────────────────
 *
 * The operations are declared in code (`defineOperation`, or a kon's own route helpers around
 * it), not in kon.json, and each kon writes them its own way. So they are read from the
 * OpenAPI the core builds out of those declarations, which needs the core linked at
 * `.kitsuden` (or KITSUDEN_DIR) and Bun, as `pnpm api:lint` does: no server, no database.
 *
 * The output is deterministic (sorted, no dates) so `--check` compares bytes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { CATEGORIES } from "./categories.mjs";

const root = resolve(import.meta.dirname, "..");
const catalogPath = join(root, "catalog.json");
const detailsDir = join(root, "catalog");
const CORE = resolve(root, process.env.KITSUDEN_DIR ?? ".kitsuden");
const REPOSITORY = "https://github.com/Kitsuden/kitsuden-kons";
const windows = process.platform === "win32";
const quote = (a) => (windows && /\s/.test(a) ? `"${a}"` : a);

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

function manifest(dir) {
  const kon = join(dir, "kon.json");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const m = existsSync(kon)
    ? JSON.parse(readFileSync(kon, "utf8"))
    : { id: pkg.kitsuden?.id ?? pkg.name, ...pkg.kitsuden };
  return { ...m, package: pkg.name, version: pkg.version ?? m.version, description: m.description ?? pkg.description ?? "" };
}

/**
 * Every kon's operations, from the OpenAPI the core builds out of their declarations with no
 * server and no database (`apps/api/scripts/sdk-openapi.ts --kon=<dir>`, the same build
 * `scripts/api-contract.mjs` lints). Each operation is tagged with its kon's id.
 */
function allOperations(dirs) {
  const script = join(CORE, "apps/api/scripts/sdk-openapi.ts");
  if (!existsSync(script)) {
    console.error(
      `[catalog] no Kitsuden core at ${CORE} (scripts/sdk-openapi.ts is missing): link it with \`node scripts/link-core.mjs\` or set KITSUDEN_DIR.`
    );
    process.exit(2);
  }
  const spec = join(realpathSync.native(tmpdir()), `kitsuden-kons-catalog-${process.pid}.json`);
  try {
    const built = spawnSync(
      process.env.BUN_BINARY || "bun",
      ["--no-env-file", "scripts/sdk-openapi.ts", ...dirs.map((d) => `--kon=${d}`), `--out=${spec}`].map(quote),
      { cwd: join(CORE, "apps/api"), stdio: ["ignore", "ignore", "inherit"], shell: windows }
    );
    if (built.status !== 0) {
      console.error(`[catalog] building the kons' OpenAPI failed (exit ${built.status})`);
      process.exit(2);
    }
    const byKon = new Map();
    const paths = JSON.parse(readFileSync(spec, "utf8")).paths ?? {};
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(item)) {
        const kon = op?.tags?.[0];
        if (!kon || !op.operationId) continue;
        const list = byKon.get(kon) ?? [];
        list.push({
          id: op.operationId.slice(op.operationId.indexOf(".") + 1),
          method: method.toUpperCase(),
          path,
          summary: oneLine(op.summary),
        });
        byKon.set(kon, list);
      }
    }
    for (const list of byKon.values()) list.sort((a, b) => a.id.localeCompare(b.id));
    return byKon;
  } finally {
    rmSync(spec, { force: true });
  }
}

const folders = readdirSync(join(root, "kons"), { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(root, "kons", e.name, "package.json")))
  .map((e) => e.name)
  .sort();
const operationsByKon = allOperations(folders.map((f) => join(root, "kons", f)));

const kons = folders
  .map((folder) => {
    const dir = join(root, "kons", folder);
    const m = manifest(dir);
    const operations = operationsByKon.get(m.id) ?? [];
    const entry = {
      id: m.id,
      name: m.name ?? m.id,
      description: oneLine(m.description),
      category: m.category ?? null,
      maturity: m.maturity ?? null,
      version: m.version ?? null,
      kitsuden: m.kitsuden ?? null,
      mount: m.mount?.path ?? null,
      keywords: list(m.keywords),
      features: list(m.features),
      tables: (m.tables ?? []).map((t) => (typeof t === "string" ? t : t.name)).filter(Boolean),
      requires: list(m.dependencies?.kons),
      optional: list(m.optionalDependencies?.kons),
      formerIds: list(m.formerIds),
      operations: operations.length,
      details: `catalog/${m.id}.json`,
      source: `${REPOSITORY}/tree/main/kons/${folder}`,
    };
    for (const k of ["keywords", "features", "tables", "requires", "optional", "formerIds"]) {
      if (entry[k].length === 0) delete entry[k];
    }
    return { entry, details: { id: m.id, version: m.version ?? null, package: m.package, operations } };
  })
  .sort((a, b) => a.entry.id.localeCompare(b.entry.id));

const unknown = kons.filter((k) => !CATEGORIES.some(([c]) => c === k.entry.category));
if (unknown.length > 0) {
  console.error(`Kons without a known category: ${unknown.map((k) => k.entry.id).join(", ")}`);
  process.exit(1);
}

/**
 * Two levels, so an agent reads little: catalog.json is the index (a few lines per kon, enough
 * to say "this one might do it"), and catalog/<id>.json holds that kon's operations, one line
 * each, read only for the kons the index pointed at. Every operation in one file was 270 KB.
 */
const GENERATED = "Generated by scripts/catalog.mjs from each kon's kon.json and operations: do not edit by hand.";
const files = new Map();
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
files.set(
  catalogPath,
  json({
    $comment: GENERATED,
    spec: 1,
    repository: REPOSITORY,
    install: "kitsuden kon add <id>   (in a Kitsuden project: docs/kons/installing.md in Kitsuden)",
    categories: Object.fromEntries(CATEGORIES),
    kons: kons.map((k) => k.entry),
  })
);
for (const { details } of kons) files.set(join(detailsDir, `${details.id}.json`), json({ $comment: GENERATED, ...details }));

const read = (p) => (existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n/g, "\n") : null);
const stale = existsSync(detailsDir)
  ? readdirSync(detailsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => join(detailsDir, f))
      .filter((p) => !files.has(p))
  : [];

if (process.argv.includes("--check")) {
  const wrong = [...files].filter(([p, text]) => read(p) !== text).map(([p]) => relative(root, p));
  const extra = stale.map((p) => relative(root, p));
  if (wrong.length > 0 || extra.length > 0) {
    for (const p of wrong) console.error(`out of date: ${p}`);
    for (const p of extra) console.error(`no such kon any more: ${p}`);
    console.error("The kon catalog is out of date: run `pnpm catalog`.");
    process.exit(1);
  }
  console.log(`catalog.json and catalog/ are up to date (${kons.length} kons).`);
} else {
  mkdirSync(detailsDir, { recursive: true });
  for (const p of stale) rmSync(p);
  for (const [p, text] of files) if (read(p) !== text) writeFileSync(p, text);
  const ops = kons.reduce((n, k) => n + k.details.operations.length, 0);
  const index = files.get(catalogPath).length;
  console.log(`catalog.json: ${kons.length} kons (${Math.round(index / 1024)} KB); catalog/: ${ops} operations.`);
}
