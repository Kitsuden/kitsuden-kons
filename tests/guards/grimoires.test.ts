/**
 * What a grimoire promises is what it brings
 * ============================================================================
 *
 * A grimoire is a list of kons with a theme and a description saying what it is for. The
 * grimoires lived in the core (`packages/grimoires`) until 2027-01-01, where they made a
 * backend that says it is for any app name a shop, a tournament and a wiki. They live here
 * now, next to the kons they name, and this guard is the one the core used to run against a
 * sibling checkout of this repository.
 *
 * What went wrong before there was a guard, none of which gave an error anywhere:
 *
 *   · `grimoire-sharepoint` promised "document libraries" and brought ZERO kons.
 *   · `grimoire-corporate` promised "document management, employee directories" and brought
 *     only kon-crm.
 *   · a grimoire listed kon-broadcast TWICE: as mandatory and again as optional.
 *   · merging the four kon-broadcast-* into kon-broadcast left lists pointing at deleted folders.
 *   · a grimoire claimed kon-blog, which every installation already has switched on: the panel
 *     showed two cards for it, each with its own off button.
 *   · the loader read `kitsuden.json` (the THEME of the same folder) as the grimoire, so the
 *     grimoire's id was the theme's.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const GRIMOIRES = join(ROOT, "grimoires");
const KONS = join(ROOT, "kons");

/** The kons the core ships: they exist in every installation and are in no folder here. */
const CORE_KONS = new Set(["kon-datasets", "kon-media", "kon-blocks"]);

interface Grimoire {
  id?: string;
  type?: string;
  name?: string;
  version?: string;
  description?: string;
  kons?: string[];
  optional_kons?: string[];
  konConfig?: Record<string, unknown>;
  seed?: string | null;
  config?: { theme?: { css_entry?: string } };
}

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

const grimoires: Array<[string, Grimoire]> = readdirSync(GRIMOIRES, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => [e.name, read(join(GRIMOIRES, e.name, "grimoire.json")) as Grimoire]);

const konFile = (id: string) => join(KONS, id, "kon.json");
const konExists = (id: string) => CORE_KONS.has(id) || existsSync(konFile(id));
const named = (g: Grimoire) => [...(g.kons ?? []), ...(g.optional_kons ?? [])];

describe("the grimoires of this repository", () => {
  it("there are grimoires to review", () => {
    expect(grimoires.length).toBeGreaterThan(3);
  });

  it.each(grimoires)("%s: its manifest is a grimoire with the folder's id", (dir, g) => {
    // The loader finds a grimoire by the `id` in its JSON, not by the folder: renaming the
    // folder alone made it vanish without an error.
    expect(g.id).toBe(dir);
    expect(dir).toMatch(/^grimoire-[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(g.type).toBe("grimoire");
    expect(g.name, "a grimoire needs a name for its card").toBeTruthy();
    expect(g.description, "a grimoire needs a description for its card").toBeTruthy();
    expect(g.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it.each(grimoires)("%s: the theme next to it is a theme, with another id", (dir, g) => {
    const themeFile = join(GRIMOIRES, dir, "kitsuden.json");
    if (existsSync(themeFile)) {
      const theme = read(themeFile) as { id?: string; type?: string };
      expect(theme.type).toBe("theme");
      expect(theme.id).not.toBe(g.id);
    }
    const css = g.config?.theme?.css_entry;
    if (css) expect(existsSync(join(GRIMOIRES, dir, css)), `${css} is missing`).toBe(true);
    if (g.seed) expect(existsSync(join(GRIMOIRES, dir, g.seed)), `${g.seed} is missing`).toBe(true);
  });

  it.each(grimoires)("%s: uses each kon's full id, once", (_dir, g) => {
    expect(named(g).filter((k) => !k.startsWith("kon-"))).toEqual([]);
    // In both lists at once: the card counted it twice, and "optional" means nothing for a
    // kon that is mandatory.
    expect(new Set(named(g)).size).toBe(named(g).length);
  });

  it.each(grimoires)("%s: all the kons it names exist", (_dir, g) => {
    const ghosts = named(g).filter((k) => !konExists(k));
    expect(ghosts, `it names kons that are not in kons/: ${ghosts.join(", ")}`).toEqual([]);
  });

  it.each(grimoires)("%s: configures only kons it brings", (_dir, g) => {
    const strangers = Object.keys(g.konConfig ?? {}).filter((k) => !named(g).includes(k));
    expect(strangers).toEqual([]);
  });

  it.each(grimoires)("%s: claims no kon every installation already has", (_dir, g) => {
    // The core's own kons and the `essential` tier come switched on with every installation.
    // A grimoire is for what has to be switched on on purpose.
    const already = (g.kons ?? []).filter(
      (k) => CORE_KONS.has(k) || (existsSync(konFile(k)) && read(konFile(k)).tier === "essential")
    );
    expect(already).toEqual([]);
  });
});

describe("what the description promises", () => {
  /**
   * Word in the description → kon that fulfills it. Deliberately short: only what is
   * unambiguous, and only kons that have to be switched on on purpose.
   */
  const PROMISES: Array<{ pattern: RegExp; kon: string; what: string }> = [
    { pattern: /document (management|librar)/i, kon: "kon-dms", what: "document management" },
    { pattern: /employee director/i, kon: "kon-directory", what: "employee directory" },
  ];

  it.each(grimoires)("%s delivers what it says", (_dir, g) => {
    const unmet = PROMISES.filter(
      (p) => p.pattern.test(g.description ?? "") && !named(g).includes(p.kon)
    ).map((p) => `promises ${p.what} but does not include ${p.kon}`);
    expect(unmet).toEqual([]);
  });
});
