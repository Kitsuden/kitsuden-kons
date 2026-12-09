#!/usr/bin/env node
/**
 * The changelog of the repository, written one file per pull request
 * ============================================================================
 *
 * Every pull request used to add its entry at the top of `## Unreleased` in CHANGELOG.md, so any
 * two open pull requests conflicted there, whatever they changed. Now a pull request writes its
 * entry in a file of its own, `changelog.d/<name>.md`, and a release moves the files into
 * CHANGELOG.md:
 *
 *   node scripts/changelog.mjs                      print the entries not released yet
 *   node scripts/changelog.mjs --check              exit 1 if a file in changelog.d/ is malformed (CI)
 *   node scripts/changelog.mjs --check --base <ref> also exit 1 if CHANGELOG.md gained an entry in
 *                                                   `## Unreleased` since <ref> (CI, pull requests)
 *   node scripts/changelog.mjs --release [version]  move changelog.d/ into CHANGELOG.md under
 *                                                   `## <version> — <date>` (version: the root
 *                                                   package.json's) and delete the files
 *
 * The newest entry goes first, as in CHANGELOG.md: a file's age is the commit that added it
 * (`git log`), and a file not committed yet is the newest.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const FRAGMENTS_DIR = "changelog.d";
const NAME = /^[a-z0-9][a-z0-9-]*\.md$/;
const UNRELEASED = "## Unreleased";
const countEntries = (n) => `${n} ${n === 1 ? "entry" : "entries"}`;

/** Why a fragment cannot go into the changelog as written, or `null`. */
export function fragmentProblem(name, text) {
  if (!NAME.test(name)) return `${name}: name it in lower case with dashes, ending in .md`;
  if (text.includes("\r")) return `${name}: use LF line endings`;
  const body = text.trim();
  if (!body) return `${name}: is empty`;
  if (!body.startsWith("- ")) return `${name}: start with a list item ("- **What changed.** …")`;
  if (/^#/m.test(body)) return `${name}: no headings; the release adds the version heading`;
  return null;
}

/** The fragment files of a repository, newest first. */
export function listFragments(root) {
  const dir = join(root, FRAGMENTS_DIR);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((n) => n !== "README.md" && !n.startsWith("."));
  const addedAt = (name) => {
    try {
      const out = execFileSync(
        "git",
        ["log", "--diff-filter=A", "--format=%ct", "--", `${FRAGMENTS_DIR}/${name}`],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      const times = out.split("\n").filter(Boolean).map(Number);
      return times.length ? Math.min(...times) : Infinity;
    } catch {
      return Infinity;
    }
  };
  return names
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8"), at: addedAt(name) }))
    .sort((a, b) => b.at - a.at || a.name.localeCompare(b.name));
}

/** The entries of the fragments, as they go into CHANGELOG.md. */
export function assemble(fragments) {
  return fragments.map((f) => f.text.trim()).join("\n\n");
}

/** The lines of `## Unreleased` in a CHANGELOG.md text (without the heading). */
export function unreleasedSection(changelog) {
  const lines = changelog.split("\n");
  const start = lines.indexOf(UNRELEASED);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The entries (`- ` lines) in `## Unreleased` now that were not there in `before`. */
export function addedUnreleasedEntries(before, after) {
  const had = new Set(unreleasedSection(before).filter((l) => l.startsWith("- ")));
  return unreleasedSection(after).filter((l) => l.startsWith("- ") && !had.has(l));
}

/**
 * CHANGELOG.md with the fragments released as `## <version> — <date>`: the fragments first,
 * then what `## Unreleased` already held (older), and an empty `## Unreleased` above.
 */
export function release(changelog, fragments, version, date) {
  const lines = changelog.split("\n");
  const start = lines.indexOf(UNRELEASED);
  if (start < 0) throw new Error(`CHANGELOG.md has no "${UNRELEASED}" heading`);
  const held = unreleasedSection(changelog);
  const after = lines.slice(start + 1 + held.length);
  const entries = [assemble(fragments), held.join("\n").trim()].filter(Boolean).join("\n\n");
  if (!entries) throw new Error("nothing to release: changelog.d/ and Unreleased are empty");
  return [
    ...lines.slice(0, start),
    UNRELEASED,
    "",
    `## ${version} — ${date}`,
    "",
    entries,
    "",
    ...after,
  ].join("\n");
}

function main(argv) {
  const root = resolve(import.meta.dirname, "..");
  const changelogPath = join(root, "CHANGELOG.md");
  const fragments = listFragments(root);

  if (argv.includes("--check")) {
    const problems = fragments.map((f) => fragmentProblem(f.name, f.text)).filter(Boolean);
    const baseAt = argv.indexOf("--base");
    if (baseAt >= 0) {
      const base = argv[baseAt + 1];
      if (!base) throw new Error("--base needs a git ref");
      const before = execFileSync("git", ["show", `${base}:CHANGELOG.md`], {
        cwd: root,
        encoding: "utf8",
      });
      const added = addedUnreleasedEntries(before, readFileSync(changelogPath, "utf8"));
      for (const line of added) {
        problems.push(
          `CHANGELOG.md: a new entry in "${UNRELEASED}" (${line.slice(0, 60)}…). ` +
            `Write it in ${FRAGMENTS_DIR}/<name>.md instead, so pull requests do not conflict.`
        );
      }
    }
    if (problems.length) {
      for (const p of problems) console.error(`changelog: ${p}`);
      process.exit(1);
    }
    console.log(`changelog: ${countEntries(fragments.length)} in ${FRAGMENTS_DIR}/, all well formed.`);
    return;
  }

  const releaseAt = argv.indexOf("--release");
  if (releaseAt >= 0) {
    const problems = fragments.map((f) => fragmentProblem(f.name, f.text)).filter(Boolean);
    if (problems.length) {
      for (const p of problems) console.error(`changelog: ${p}`);
      process.exit(1);
    }
    const given = argv[releaseAt + 1];
    const version =
      given && !given.startsWith("--")
        ? given
        : JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
    const date = new Date().toISOString().slice(0, 10);
    const next = release(readFileSync(changelogPath, "utf8"), fragments, version, date);
    writeFileSync(changelogPath, next);
    for (const f of fragments) rmSync(join(root, FRAGMENTS_DIR, f.name));
    console.log(`changelog: ${countEntries(fragments.length)} released as ${version} (${date}).`);
    return;
  }

  console.log(fragments.length ? assemble(fragments) : `(no entries in ${FRAGMENTS_DIR}/)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`changelog: ${error.message}`);
    process.exit(1);
  }
}
