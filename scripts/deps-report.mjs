#!/usr/bin/env node
/**
 * Writes the body of the weekly dependency pull request (.github/workflows/deps.yml).
 *
 *   node scripts/deps-report.mjs <before.json> <after.json>
 *
 * Both files are `pnpm outdated -r --format json` output: the first taken before
 * `pnpm update -r`, the second after it. Prints Markdown with what moved inside the
 * declared ranges and what is left outside them (usually a major), with the kons that
 * depend on each package. Packages linked from the core (./.kitsuden) never appear:
 * pnpm does not report links, and they move with the core, not here.
 */
import { readFileSync } from "node:fs";

function load(path) {
  const text = path ? readFileSync(path, "utf8").trim() : "";
  if (!text) return {};
  const data = JSON.parse(text);
  // pnpm 9 prints an object keyed by package name; tolerate an array too.
  if (Array.isArray(data)) return Object.fromEntries(data.map((row) => [row.packageName ?? row.name, row]));
  return data;
}

const kons = (row) => {
  const names = (row.dependentPackages ?? []).map((dependent) => dependent.name.replace(/^@kitsuden\//, "")).sort();
  if (names.length === 0) return "(root)";
  return names.length > 6 ? `${names.length} packages` : names.join(", ");
};

const cell = (value) => String(value ?? "").replaceAll("|", "\\|");

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error("usage: node scripts/deps-report.mjs <before.json> <after.json>");
  process.exit(2);
}
const before = load(beforePath);
const after = load(afterPath);

const moved = Object.entries(before)
  .filter(([name, row]) => after[name]?.current !== row.current)
  .map(([name, row]) => [name, row.current, after[name]?.current ?? row.latest, kons(row)])
  .sort(([a], [b]) => a.localeCompare(b));

const left = Object.entries(after)
  .map(([name, row]) => [name, row.current, row.latest, row.isDeprecated ? "yes" : "", kons(row)])
  .sort(([a], [b]) => a.localeCompare(b));

const lines = [
  "Weekly update of the kons' npm dependencies **within the ranges their package.json files declare**",
  "(minor and patch). Opened by `.github/workflows/deps.yml`, which replaces Dependabot's npm updates:",
  "Dependabot cannot resolve this workspace, because hono, zod, drizzle, typescript and the",
  "`@kitsuden/*` packages are linked from a core checkout at `./.kitsuden` that only exists in CI.",
  "",
  "CI and Security were started on this branch by the same workflow; their checks are on the head commit.",
  "",
  "### Updated in this pull request",
  "",
];
if (moved.length === 0) {
  lines.push("Nothing reported by `pnpm outdated` moved; the lockfile changes are in transitive dependencies.");
} else {
  lines.push("| Package | From | To | Used by |", "| --- | --- | --- | --- |");
  for (const row of moved) lines.push(`| ${row.map(cell).join(" | ")} |`);
}
lines.push("", "### Left for a person (outside the declared ranges)", "");
if (left.length === 0) {
  lines.push("None: every dependency is on its latest version.");
} else {
  lines.push(
    "Each needs its range changed by hand and its changelog read; most are majors.",
    "",
    "| Package | Current | Latest | Deprecated | Used by |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const row of left) lines.push(`| ${row.map(cell).join(" | ")} |`);
}
console.log(lines.join("\n"));
