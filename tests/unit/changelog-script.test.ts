/**
 * scripts/changelog.mjs: a pull request writes its changelog entry in changelog.d/<name>.md, and a
 * release moves the files into CHANGELOG.md. What this pins:
 *
 *   1. A malformed fragment is named (file name, CRLF, empty, no list item, a heading).
 *   2. An entry added to `## Unreleased` since the base is caught; editing or removing one is not.
 *   3. A release puts the fragments (newest first) above what Unreleased held, under
 *      `## <version> — <date>`, and leaves an empty Unreleased above it.
 *   4. The repository's own changelog.d/ passes the check.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, test } from "vitest";

// @ts-expect-error: a plain .mjs script without types
import * as changelog from "../../scripts/changelog.mjs";

const ROOT = resolve(__dirname, "../..");

const BASE = [
  "# Changelog",
  "",
  "Intro.",
  "",
  "## Unreleased",
  "",
  "- **Old entry.** Text",
  "  that wraps.",
  "",
  "## 0.9.0-beta — first public release",
  "",
  "- **Released.**",
  "",
].join("\n");

describe("fragments", () => {
  test("a well formed fragment passes", () => {
    expect(changelog.fragmentProblem("kon-crm-brief.md", "- **kon-crm 1.3.1:** text\n")).toBeNull();
  });

  test.each([
    ["Kon_CRM.md", "- x\n", "lower case"],
    ["notes.txt", "- x\n", "lower case"],
    ["a.md", "- x\r\n", "LF"],
    ["a.md", "  \n", "empty"],
    ["a.md", "**kon-crm**: text\n", "list item"],
    ["a.md", "- x\n\n## 1.0.0\n", "headings"],
  ])("%s %j is refused (%s)", (name, text, why) => {
    expect(changelog.fragmentProblem(name, text)).toContain(why);
  });
});

describe("an entry added to CHANGELOG.md's Unreleased section", () => {
  test("is caught", () => {
    const after = BASE.replace("## Unreleased\n\n", "## Unreleased\n\n- **New entry.** Text\n\n");
    expect(changelog.addedUnreleasedEntries(BASE, after)).toEqual(["- **New entry.** Text"]);
  });

  test("an entry added under a released version is not this check's business", () => {
    const after = BASE.replace("- **Released.**", "- **Released.**\n- **Late note.**");
    expect(changelog.addedUnreleasedEntries(BASE, after)).toEqual([]);
  });

  test("removing an entry (a release) or rewording a wrapped line is allowed", () => {
    expect(changelog.addedUnreleasedEntries(BASE, BASE.replace("- **Old entry.** Text\n  that wraps.\n\n", ""))).toEqual(
      []
    );
    expect(changelog.addedUnreleasedEntries(BASE, BASE.replace("that wraps.", "that wraps, fixed."))).toEqual([]);
  });
});

describe("a release", () => {
  const fragments = [
    { name: "newer.md", text: "- **Newer.**\n", at: 2 },
    { name: "older.md", text: "- **Older.**\n  Two lines.\n", at: 1 },
  ];

  test("moves the fragments above what Unreleased held, under the version", () => {
    const out = changelog.release(BASE, fragments, "0.10.0", "2026-12-09");
    expect(out).toBe(
      [
        "# Changelog",
        "",
        "Intro.",
        "",
        "## Unreleased",
        "",
        "## 0.10.0 — 2026-12-09",
        "",
        "- **Newer.**",
        "",
        "- **Older.**",
        "  Two lines.",
        "",
        "- **Old entry.** Text",
        "  that wraps.",
        "",
        "## 0.9.0-beta — first public release",
        "",
        "- **Released.**",
        "",
      ].join("\n")
    );
    expect(changelog.unreleasedSection(out).join("").trim()).toBe("");
  });

  test("with nothing to release, it refuses", () => {
    const empty = BASE.replace("- **Old entry.** Text\n  that wraps.\n\n", "");
    expect(() => changelog.release(empty, [], "0.10.0", "2026-12-09")).toThrow(/nothing to release/);
  });
});

describe("this repository", () => {
  test("every file in changelog.d/ is well formed", () => {
    const problems = changelog
      .listFragments(ROOT)
      .map((f: { name: string; text: string }) => changelog.fragmentProblem(f.name, f.text))
      .filter(Boolean);
    expect(problems).toEqual([]);
  });

  test("CHANGELOG.md says where unreleased entries go", () => {
    expect(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8")).toContain("[changelog.d/](changelog.d/)");
  });
});
