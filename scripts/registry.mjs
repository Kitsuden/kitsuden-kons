#!/usr/bin/env node
/**
 * The signed kon registry of this repository
 * ============================================================================
 *
 *   node scripts/registry.mjs --check                 every kon packs and validates (CI; no key)
 *   node scripts/registry.mjs --out <folder>          publish what the folder does not have yet
 *   node scripts/registry.mjs --out <folder> --resign  sign the index again (it expires in 30 days)
 *
 * A registry is a folder: `index.json`, its signature and `packages/` (the core's
 * docs/kons/registry.md). This publishes each kon of `kons/` whose `id@version` is not in the
 * folder's index yet, dependencies first, with the core's own `kitsuden kon publish` at
 * `.kitsuden`: the same packing, signing and manifest rules the installers verify with.
 * A published version is immutable, so a kon whose version did not change is left alone, and a
 * run with nothing new changes nothing.
 *
 * KEYS. Never in this repository, never on the command line:
 *
 *   KON_PUBLISHER_KEY_FILE        the publisher's secret key file (signs each package)
 *   KON_REGISTRY_KEY_FILE         the registry's secret key file (signs the index); default: the
 *                                 publisher's
 *   KITSUDEN_SIGNING_PASSPHRASE   their passphrase, read by the CLI from the environment
 *
 * `--check` makes its own throwaway key in memory and publishes nothing: it answers
 * "would every kon publish as it is?" on a pull request, where there are no secrets.
 *
 * The folder is the `registry` branch of this repository in CI
 * (.github/workflows/registry.yml); the API and the CLI read it by the name `official`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const konsDir = join(root, "kons");
const core = resolve(root, process.env.KITSUDEN_DIR ?? ".kitsuden");
const cli = join(core, "packages", "cli", "dist", "index.js");
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
};
const check = flag("--check");
const resign = flag("--resign");
const out = value("--out");

function fail(message) {
  console.error(`registry: ${message}`);
  process.exit(2);
}
if (!existsSync(cli)) {
  fail(
    `${cli} is not built. In the core checkout: pnpm --filter @kitsuden/cli build ` +
      `(link it first: node scripts/link-core.mjs)`
  );
}
if (!check && !out) fail("give --check, or --out <registry folder>");

/** Run the core's CLI; its output is ours. Never through a shell: paths are arguments. */
function kitsuden(cliArgs) {
  const r = spawnSync(process.execPath, [cli, ...cliArgs], {
    cwd: root,
    encoding: "utf8",
    env: process.env,
  });
  const text = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (text) console.log(text);
  return { ok: r.status === 0 };
}

// ── the kons, dependencies first ──
const manifests = new Map();
for (const e of readdirSync(konsDir, { withFileTypes: true })) {
  const path = join(konsDir, e.name, "kon.json");
  if (!e.isDirectory() || !existsSync(path)) continue;
  const m = JSON.parse(readFileSync(path, "utf8"));
  manifests.set(m.id, { dir: join(konsDir, e.name), manifest: m });
}
function inOrder() {
  const order = [];
  const seen = new Set();
  const visit = (id, trail) => {
    if (seen.has(id) || !manifests.has(id)) return; // a core kon, or one outside this repository
    if (trail.includes(id)) fail(`dependency cycle: ${[...trail, id].join(" → ")}`);
    const deps = manifests.get(id).manifest.dependencies?.kons;
    for (const dep of Array.isArray(deps) ? deps : []) visit(dep, [...trail, id]);
    seen.add(id);
    order.push(id);
  };
  for (const id of [...manifests.keys()].sort()) visit(id, []);
  return order;
}
const order = inOrder();

// ── --check: would every kon publish? ──
if (check) {
  // The CLI's own publish code, called in this process: starting the CLI once per kon took
  // minutes. The key is made here, kept in memory and never written.
  const load = (file) => import(pathToFileURL(join(core, "packages/cli/dist/registry", file)).href);
  const { publish } = await load("publish.js");
  const { generateKeys, readSecretKey } = await load("signature.js");
  const key = readSecretKey(generateKeys().secretKey);
  const tmp = mkdtempSync(join(tmpdir(), "kon-registry-check-"));
  const failed = [];
  try {
    for (const id of order) {
      try {
        publish({ dir: manifests.get(id).dir, registryDir: join(tmp, "registry"), key, dryRun: true });
      } catch (err) {
        failed.push(`${id}: ${err.message}`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failed.length) {
    console.error(failed.join("\n"));
    console.error(
      `\n${failed.length}/${order.length} kons cannot be published. ` +
        "`pnpm registry:fields` writes the fields a manifest must carry."
    );
    process.exit(1);
  }
  console.log(`registry: ${order.length}/${order.length} kons can be published as they are.`);
  process.exit(0);
}

// ── publish, or sign again ──
const registry = resolve(out);
const publisherKey = process.env.KON_PUBLISHER_KEY_FILE;
const registryKey = process.env.KON_REGISTRY_KEY_FILE || publisherKey;
if (!registryKey) fail("KON_REGISTRY_KEY_FILE (or KON_PUBLISHER_KEY_FILE) is not set");

if (resign) {
  const r = kitsuden(["kon", "resign", "--registry", registry, "--index-key", registryKey]);
  process.exit(r.ok ? 0 : 1);
}
if (!publisherKey) fail("KON_PUBLISHER_KEY_FILE is not set");

function published() {
  const path = join(registry, "index.json");
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")).kons ?? {};
}

const done = [];
for (const id of order) {
  const { dir, manifest } = manifests.get(id);
  if (published()[id]?.versions?.[manifest.version]) continue;
  console.log(`\n── ${id}@${manifest.version}`);
  const r = kitsuden([
    "kon",
    "publish",
    dir,
    "--registry",
    registry,
    "--key",
    publisherKey,
    "--index-key",
    registryKey,
  ]);
  if (!r.ok) {
    // What was published before this one stays: each publish signs a complete index.
    console.error(`\nregistry: ${id}@${manifest.version} failed; ${done.length} published before it.`);
    process.exit(1);
  }
  done.push(`${id}@${manifest.version}`);
}
console.log(
  done.length
    ? `\nregistry: published ${done.length}: ${done.join(", ")}`
    : "registry: nothing new to publish."
);
