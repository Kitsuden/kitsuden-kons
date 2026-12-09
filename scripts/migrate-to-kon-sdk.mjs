#!/usr/bin/env node
/**
 * One-off: moves every kon from the core's workspace packages to the published surface.
 *
 *   node scripts/migrate-to-kon-sdk.mjs            rewrite
 *   node scripts/migrate-to-kon-sdk.mjs --check    exit 1 if a kon still needs it (nothing written)
 *
 *   · source imports of `@kitsuden/engine` → `@kitsuden/kon-sdk`, `@kitsuden/engine/zod` →
 *     `@kitsuden/kon-sdk/zod` (tests keep the engine: they are not published, and they register
 *     the host with it);
 *   · package.json: `@kitsuden/kon-sdk` and, when imported, `@kitsuden/shared` as
 *     peerDependencies; a kon imported by package name (`@kitsuden/kon-esports`) as a dependency;
 *     the `kitsuden.host` note says what the server provides now.
 *
 * It also reports what a schema file reaches: the server loads `<kon>.schema.ts` while the
 * database starts, before it registers the kon-sdk host, so a schema file and every file it
 * imports may use `@kitsuden/kon-sdk/zod`, drizzle and `@kitsuden/shared`, never the main entry.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KONS = join(ROOT, "kons");
const check = process.argv.includes("--check");

const SDK_RANGE = "^0.9.5-beta";
// A test: anything under a tests/ (or __tests__/) folder, at any depth, or a *.test.ts / *.spec.ts file.
const TEST_DIR = /(^|[\\/])(tests?|__tests__)[\\/]/;
const TEST_FILE = /\.(test|spec)\.[mc]?[jt]s$/;
const TESTS = { test: (path) => TEST_DIR.test(path) || TEST_FILE.test(path) };
const SOURCE = /\.(m?ts|svelte)$/;
const SKIP = new Set(["node_modules", "dist", ".svelte-kit", "gateway"]);

const ENGINE = /(["'])@kitsuden\/engine(\/zod)?\1/g;
const IMPORTS = /^[ \t]*(?:import|export)\s+(?:type\s+)?[\w$*\s{},]*?\s*from\s*["']([^"']+)["']/gm;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
  return out;
}

function sortKeys(o) {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

/** The files a schema file reaches through relative imports, with what each imports. */
function reach(file, seen = new Map()) {
  if (seen.has(file) || !existsSync(file)) return seen;
  const code = readFileSync(file, "utf8");
  // `import type` is erased before the code runs: it loads nothing.
  const specs = [...code.matchAll(IMPORTS)]
    .filter((m) => !/^\s*(?:import|export)\s+type\s/.test(m[0]))
    .map((m) => m[1]);
  seen.set(file, specs);
  for (const spec of specs) {
    if (!spec.startsWith(".")) continue;
    const base = resolve(dirname(file), spec).replace(/\.js$/, "");
    for (const c of [`${base}.ts`, `${base}/index.ts`, resolve(dirname(file), spec)]) {
      if (existsSync(c) && statSync(c).isFile()) {
        reach(c, seen);
        break;
      }
    }
  }
  return seen;
}

const konDirs = readdirSync(KONS).filter((k) => existsSync(join(KONS, k, "kon.json")));
const konNames = new Map(
  konDirs.map((k) => [JSON.parse(readFileSync(join(KONS, k, "package.json"), "utf8")).name, k])
);

let pending = 0;
const schemaProblems = [];
for (const kon of konDirs) {
  const dir = join(KONS, kon);
  let rewritten = 0;
  let usesShared = false;
  const siblingPackages = new Set();
  for (const file of walk(dir)) {
    if (!SOURCE.test(file)) continue;
    const rel = relative(dir, file);
    const code = readFileSync(file, "utf8");
    if (/["']@kitsuden\/shared/.test(code) && !TESTS.test(rel)) usesShared = true;
    for (const m of code.matchAll(IMPORTS)) {
      const name = m[1].startsWith("@") ? m[1].split("/").slice(0, 2).join("/") : m[1];
      if (konNames.has(name) && konNames.get(name) !== kon && !TESTS.test(rel)) siblingPackages.add(name);
    }
    if (TESTS.test(rel)) continue;
    const next = code.replace(ENGINE, (_, q, zod) => `${q}@kitsuden/kon-sdk${zod ?? ""}${q}`);
    if (next !== code) {
      rewritten++;
      if (!check) writeFileSync(file, next);
    }
  }

  const pkgFile = join(dir, "package.json");
  const raw = readFileSync(pkgFile, "utf8");
  const pkg = JSON.parse(raw);
  pkg.peerDependencies = { ...(pkg.peerDependencies ?? {}), "@kitsuden/kon-sdk": SDK_RANGE };
  if (usesShared) pkg.peerDependencies["@kitsuden/shared"] = SDK_RANGE;
  pkg.peerDependencies = sortKeys(pkg.peerDependencies);
  for (const name of siblingPackages) {
    // `pnpm publish` turns workspace:^ into ^<that kon's version>.
    pkg.dependencies = sortKeys({ ...(pkg.dependencies ?? {}), [name]: "workspace:^" });
    if (pkg.devDependencies?.[name]) delete pkg.devDependencies[name];
  }
  if (pkg.kitsuden) {
    pkg.kitsuden.host =
      "Provided by the Kitsuden server: @kitsuden/kon-sdk (and @kitsuden/shared), hono, drizzle-orm, zod (compatibility = \"sdk\" in kon.json)";
  }
  const next = JSON.stringify(pkg, null, 2) + "\n";
  const pkgChanged = next !== raw;
  if (pkgChanged && !check) writeFileSync(pkgFile, next);
  if (rewritten || pkgChanged) {
    pending++;
    console.log(`${check ? "needs" : "migrated"} ${kon}: ${rewritten} files${pkgChanged ? ", package.json" : ""}`);
  }

  for (const schema of [join(dir, `${kon}.schema.ts`), join(dir, `${kon.replace(/^kon-/, "")}.schema.ts`), join(dir, "src", `${kon.replace(/^kon-/, "")}.schema.ts`)]) {
    for (const [file, specs] of reach(schema)) {
      for (const spec of specs) {
        if (/^@kitsuden\/(engine|kon-sdk)$/.test(spec)) {
          schemaProblems.push(`${posix.join(kon, relative(dir, file).replaceAll("\\", "/"))} (reached from the schema) imports "${spec}"`);
        }
      }
    }
  }
}

if (schemaProblems.length) {
  console.log(`\nSchema files must not reach the kon-sdk main entry:\n  ${schemaProblems.join("\n  ")}`);
}
console.log(`\n${pending} kon(s) ${check ? "still need the migration" : "migrated"}.`);
process.exit((check && pending) || schemaProblems.length ? 1 : 0);
