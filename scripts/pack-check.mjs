#!/usr/bin/env node
/**
 * Checks that a kon works as an npm package on its own: what `npm pack` would publish imports
 * only its own files, its declared dependencies, Node/Bun builtins and `@kitsuden/kon-sdk`.
 *
 *   node scripts/pack-check.mjs kon-wiki [kon-blog …]
 *   node scripts/pack-check.mjs --all          every kon; exits 1 if any fails
 *   node scripts/pack-check.mjs --all --json   one line per kon, for scripts
 *
 * Kons are published as TypeScript source (Bun runs it), so the source IS the package. Inside this
 * repository a kon can reach things that will not be there after `npm install`:
 *
 *   · `@kitsuden/engine`: the core's workspace package, never published. A kon uses
 *     `@kitsuden/kon-sdk` (and `@kitsuden/kon-sdk/zod`), which reads the server's engine at run
 *     time. `@kitsuden/shared` (types and pure helpers) IS published: a kon declares it, like
 *     kon-sdk, as a peerDependency, so it shares the server's copy.
 *   · `../kon-other/…`: a sibling kon's files. Depend on that kon's package instead.
 *   · a relative file that `files` in package.json leaves out of the tarball.
 *   · a bare import of a package the kon does not declare (hoisted here by pnpm, absent there).
 *
 * A folder of the package with its own package.json (kon-koe-baileys' sidecar/) is a separate
 * program shipped as source, like kon-dc's Go gateway: its bare imports are checked against
 * that package.json, which is what `npm install` reads when someone builds it.
 *
 * The list of files is npm's own (`npm pack --dry-run --json --ignore-scripts`), so `files`,
 * `.npmignore` and npm's defaults are applied exactly as at publish time.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, normalize, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KONS = join(ROOT, "kons");

/** Packages the server provides: a kon declares them as peerDependencies, never dependencies. */
const HOST = new Set(["@kitsuden/kon-sdk", "@kitsuden/shared"]);
/** The core's workspace packages: present in this repository, absent from npm. */
const CORE_ONLY = /^@kitsuden\/(engine|testing|api)(\/|$)/;

const SOURCE = /\.(m?[jt]s|svelte)$/;
// A test: anything under a tests/ (or __tests__/) folder, at any depth, or a *.test.ts / *.spec.ts file.
const TEST_DIR = /(^|\/)(tests?|__tests__)\//;
const TEST_FILE = /\.(test|spec)\.[mc]?[jt]s$/;
const TESTS = { test: (path) => TEST_DIR.test(path) || TEST_FILE.test(path) };

/** Every module specifier in a source file: import/export … from, import(), require(), import "x". */
export function specifiers(code) {
  const found = new Set();
  const patterns = [
    // A statement at the start of a line; its clause holds only names, `*`, braces and commas.
    /^[ \t]*(?:import|export)\s+(?:type\s+)?[\w$*\s{},]*?\s*from\s*["']([^"']+)["']/gm,
    /^[ \t]*import\s*["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  // Comments can quote imports (this file does): drop them first.
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  for (const re of patterns) for (const m of stripped.matchAll(re)) found.add(m[1]);
  return [...found];
}

/** The package a bare specifier names: `@a/b/c` → `@a/b`, `a/b` → `a`. */
export function packageOf(spec) {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** Candidate files for a relative import, TypeScript style (`./x.js` may be `./x.ts`). */
function candidates(path) {
  const base = path.replace(/\.(m?js)$/, "");
  return [
    path,
    `${base}.ts`,
    `${base}.mts`,
    `${path}.ts`,
    `${path}.js`,
    `${path}.json`,
    `${path}/index.ts`,
    `${path}/index.js`,
  ];
}

export function checkFiles(kon, pkg, files, read) {
  const problems = [];
  const packed = new Set(files);
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  // Separate programs inside the package: "sidecar/package.json" → "sidecar/".
  const programs = files
    .filter((f) => f !== "package.json" && posix.basename(f) === "package.json")
    .map((f) => posix.dirname(f) + "/")
    .sort((a, b) => b.length - a.length);
  const programDeps = new Map();
  function declaredFor(file) {
    const root = programs.find((p) => file.startsWith(p));
    if (!root) return declared;
    if (!programDeps.has(root)) {
      const own = JSON.parse(read(root + "package.json"));
      programDeps.set(root, new Set([...Object.keys(own.dependencies ?? {}), ...Object.keys(own.optionalDependencies ?? {})]));
    }
    return programDeps.get(root);
  }
  for (const file of files) {
    if (!SOURCE.test(file) || TESTS.test(file)) continue;
    const fileDeclared = declaredFor(file);
    for (const spec of specifiers(read(file))) {
      if (spec.startsWith(".")) {
        const target = posix.normalize(posix.join(posix.dirname(file), spec));
        if (target.startsWith("..")) {
          problems.push(`${file}: imports "${spec}", outside the kon (depend on that package instead)`);
        } else if (!candidates(target).some((c) => packed.has(c))) {
          problems.push(`${file}: imports "${spec}", which is not in the package (see "files")`);
        }
        continue;
      }
      if (spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") continue;
      if (builtinModules.includes(spec) || builtinModules.includes(packageOf(spec))) continue;
      if (CORE_ONLY.test(spec)) {
        problems.push(
          `${file}: imports "${spec}", which is not published for kons: use @kitsuden/kon-sdk`
        );
        continue;
      }
      const name = packageOf(spec);
      if (name === pkg.name) continue;
      if (HOST.has(name)) {
        if (!(name in (pkg.peerDependencies ?? {})))
          problems.push(`${file}: imports "${spec}": declare ${name} as a peerDependency`);
        continue;
      }
      if (!fileDeclared.has(name)) {
        problems.push(`${file}: imports "${spec}", which package.json does not declare`);
      }
    }
  }
  if (pkg.private) problems.push(`package.json: "private": true`);
  if (!packed.has("kon.json")) problems.push(`kon.json is not in the package`);
  return problems;
}

function packedFiles(dir) {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: dir,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out)[0].files.map((f) => f.path.replaceAll("\\", "/"));
}

export function checkKon(kon) {
  const dir = join(KONS, kon);
  if (!existsSync(join(dir, "package.json"))) return [`kons/${kon}: no package.json`];
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const files = packedFiles(dir);
  return checkFiles(kon, pkg, files, (f) => readFileSync(join(dir, normalize(f)), "utf8"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const kons = args.includes("--all")
    ? readdirSync(KONS).filter((k) => existsSync(join(KONS, k, "kon.json")))
    : args.filter((a) => !a.startsWith("--"));
  if (!kons.length) {
    console.error("usage: node scripts/pack-check.mjs <kon-id>… | --all [--json]");
    process.exit(2);
  }
  let failed = 0;
  for (const kon of kons) {
    const problems = checkKon(kon);
    if (problems.length) failed++;
    if (json) console.log(JSON.stringify({ kon, ok: !problems.length, problems }));
    else if (!problems.length) console.log(`✓ ${kon}`);
    else console.log(`✗ ${kon}\n${problems.map((p) => `    ${p}`).join("\n")}`);
  }
  if (!json) console.log(`\n${kons.length - failed}/${kons.length} kons can be published as they are.`);
  process.exit(failed ? 1 : 0);
}
