#!/usr/bin/env node
/**
 * What a kon must say in kon.json to be published to a signed registry
 * ============================================================================
 *
 *   node scripts/registry-fields.mjs [kon-id ...]   write (default: every kon)
 *   node scripts/registry-fields.mjs --check        exit 1 if anything is out of step
 *
 * `kitsuden kon publish` refuses a manifest without `license`, `author`, a core range
 * (`kitsuden`) and `permissions` (the core's docs/kons/registry.md, "The manifest"). Nobody
 * should keep those by hand, because each already has a source:
 *
 *   · license, author               the root package.json, when neither kon.json nor the kon's
 *                                   package.json (which the registry also reads) has them
 *   · kitsuden                      ">=<this repository's minor>", when the kon gives none
 *   · permissions.scopes            the scope of every operation the kon declares
 *   · permissions.sensitive         the ids of its operations marked `sensitive`
 *   · permissions.hosts             KEPT when the manifest lists them. When it has none, the
 *                                   hosts of the URL literals in the kon's shipped sources, as a
 *                                   first fill a person reviews (a host built at runtime, or one
 *                                   an administrator configures, is not in the source).
 *
 * The operations come from the core's own OpenAPI build of the kons
 * (`apps/api/scripts/sdk-openapi.ts --kon=`, the build `api:lint` uses), not from reading the
 * sources: kons declare operations in several shapes.
 *
 * `--check` compares scopes and sensitive operations exactly, and only requires that `hosts` is
 * there: a reviewed list is the person's, not this script's, and `[]` is a reviewed list. CI does
 * not run it: tests/guards/kon-permissions.test.ts compares the same things there.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const konsDir = join(root, "kons");
const core = resolve(root, process.env.KITSUDEN_DIR ?? ".kitsuden");
const check = process.argv.includes("--check");
const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const windows = process.platform === "win32";
const quote = (a) => (windows && /\s/.test(a) ? `"${a}"` : a);

const kons = readdirSync(konsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(konsDir, e.name, "kon.json")))
  .map((e) => e.name)
  .filter((k) => only.length === 0 || only.includes(k))
  .sort();
if (kons.length === 0) {
  console.error(`registry-fields: no kon matches ${only.join(", ")}`);
  process.exit(2);
}

// ── the operations of every kon, from the core's OpenAPI build ──
function operationsByKon() {
  const spec = join(realpathSync.native(tmpdir()), `kitsuden-kons-registry-fields-${process.pid}.json`);
  try {
    const built = spawnSync(
      process.env.BUN_BINARY || "bun",
      [
        "--no-env-file",
        "scripts/sdk-openapi.ts",
        ...kons.map((k) => `--kon=${join(konsDir, k)}`),
        `--out=${spec}`,
      ].map(quote),
      { cwd: join(core, "apps/api"), stdio: "inherit", shell: windows }
    );
    if (built.status !== 0) {
      console.error(`registry-fields: building the kons' OpenAPI failed (exit ${built.status})`);
      process.exit(2);
    }
    const byKon = new Map();
    const paths = JSON.parse(readFileSync(spec, "utf8")).paths ?? {};
    for (const methods of Object.values(paths)) {
      for (const operation of Object.values(methods)) {
        const x = operation?.["x-kitsuden-operation"];
        if (!x?.kon) continue;
        const entry = byKon.get(x.kon) ?? { scopes: new Set(), sensitive: new Set() };
        if (typeof x.scope === "string" && x.scope) entry.scopes.add(x.scope);
        if (x.sensitive === true && typeof x.id === "string") entry.sensitive.add(x.id);
        byKon.set(x.kon, entry);
      }
    }
    return byKon;
  } finally {
    rmSync(spec, { force: true });
  }
}

// ── outbound hosts named in the shipped sources ──
const NOT_SOURCES = new Set(["node_modules", "dist", "tests", "test", "coverage", "admin", "admin-src", "migrations"]);
/** Hosts that appear in URLs a kon never calls: documentation, schemas, placeholders. */
const NOT_OUTBOUND = [
  /(^|\.)example\.(com|org|net)$/,
  /\.(example|invalid|test)$/,
  /^localhost$/,
  /^(www\.)?w3\.org$/,
  /^json-schema\.org$/,
  /^purl\.(org|imsglobal\.org)$/,
  /^(www\.)?sitemaps\.org$/,
  /^schema\.org$/,
  /^(www\.)?github\.com$/,
  /^raw\.githubusercontent\.com$/,
  /(^|\.)kitsuden\.(dev|com|org|io)$/,
];
function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (NOT_SOURCES.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.[cm]?ts$/.test(name) && !/\.(test|d)\.[cm]?ts$/.test(name)) out.push(path);
  }
  return out;
}
function hostsInSources(dir) {
  const hosts = new Set();
  for (const file of sourceFiles(dir)) {
    // Comments name hosts too (a link to a provider's documentation): only code counts.
    const code = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    for (const m of code.matchAll(/https?:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,})(?::\d+)?/gi)) {
      const host = m[1].toLowerCase();
      if (!NOT_OUTBOUND.some((re) => re.test(host))) hosts.add(host);
    }
  }
  return [...hosts].sort();
}

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
/** Writes JSON keeping 2-space indentation and the file's own line ending (as kon-sync does). */
function writeJson(path, raw, value) {
  let out = `${JSON.stringify(value, null, 2)}\n`;
  if (raw.includes("\r\n")) out = out.replace(/\n/g, "\r\n");
  if (out !== raw) writeFileSync(path, out);
}

const repo = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const coreRange = `>=${repo.version.split("-")[0].replace(/\.\d+$/, ".0")}`;

const operations = operationsByKon();
const problems = [];
const filledHosts = [];

for (const kon of kons) {
  const dir = join(konsDir, kon);
  const konPath = join(dir, "kon.json");
  const raw = readFileSync(konPath, "utf8");
  const manifest = JSON.parse(raw);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const found = operations.get(manifest.id) ?? { scopes: new Set(), sensitive: new Set() };
  const scopes = [...found.scopes].sort();
  const sensitive = [...found.sensitive].sort();
  const out = [];

  // The registry reads these from package.json too. A kon that names neither there nor in
  // kon.json is this repository's: the root package.json.
  for (const field of ["license", "author"]) {
    if ((manifest[field] ?? pkg[field]) !== undefined || repo[field] === undefined) continue;
    out.push(field);
    if (!check) manifest[field] = repo[field];
  }
  const range = manifest.kitsuden ?? manifest.compatibility?.kitsuden ?? pkg.kitsuden?.minVersion;
  if (!range) {
    out.push("kitsuden");
    if (!check) manifest.kitsuden = coreRange;
  }

  const declared = manifest.permissions ?? {};
  if (!same(declared.scopes ?? [], scopes)) out.push("permissions.scopes");
  if (!same(declared.sensitive ?? [], sensitive)) out.push("permissions.sensitive");
  if (!Array.isArray(declared.hosts)) out.push("permissions.hosts");
  // Written only when something is missing: a manifest in step is not reformatted.
  if (!check && out.length) {
    let hosts = declared.hosts;
    if (!Array.isArray(hosts)) {
      hosts = hostsInSources(dir);
      if (hosts.length) filledHosts.push(`${kon}: ${hosts.join(", ")}`);
    }
    manifest.permissions = { ...declared, scopes, hosts, sensitive };
    writeJson(konPath, raw, manifest);
  } else if (check && out.length) {
    problems.push(`${kon}: kon.json is out of step (${out.join(", ")})`);
  }
}

if (filledHosts.length) {
  console.log("registry-fields: outbound hosts filled from the sources; review each list:");
  for (const line of filledHosts) console.log(`  ${line}`);
}
if (problems.length) {
  console.error(problems.join("\n"));
  console.error(check ? "\nRun `pnpm registry:fields` and commit the result." : "");
  process.exit(1);
}
console.log(`registry-fields: ${kons.length} kons ${check ? "in step" : "written"}.`);
