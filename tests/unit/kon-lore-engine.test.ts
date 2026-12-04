/**
 * kon-lore: the rules without a database
 * ============================================================================
 *
 * Typed fields per entity type, the in-world calendar (eras on one absolute year line, months
 * of any length, dates checked and described) and the graph walk.
 */
import { describe, expect, it } from "vitest";

import {
  calendarIssues,
  compareDates,
  DateError,
  describeDate,
  dropWikiDuplicates,
  FIELD_SCHEMAS,
  fitsCalendar,
  mergeFields,
  readCalendar,
  resolveDate,
  slugOf,
  walkGraph,
  type Calendar,
} from "../../kons/kon-lore/lore.engine";

const calendar: Calendar = readCalendar({
  months: [
    { name: "Thaw", days: 30 },
    { name: "Frostfall", days: 28 },
    { name: "Deepwinter", days: 31 },
  ],
  weekdays: ["Moonday", "Tideday"],
  eras: [
    { slug: "second-age", name: "Second Age", abbreviation: "SA", startYear: 1, endYear: 1000 },
    { slug: "third-age", name: "Third Age", abbreviation: "TA", startYear: 1001, endYear: null },
  ],
});

describe("typed fields", () => {
  it("each type takes its own fields and refuses others", () => {
    expect(FIELD_SCHEMAS.character.safeParse({ species: "Human", status: "alive", aliases: ["The Salt Queen"] }).success).toBe(true);
    expect(FIELD_SCHEMAS.character.safeParse({ population: 3 }).success).toBe(false);
    expect(FIELD_SCHEMAS.place.safeParse({ population: 12000, kind: "town" }).success).toBe(true);
    expect(FIELD_SCHEMAS.place.safeParse({ population: -1 }).success).toBe(false);
    expect(FIELD_SCHEMAS.faction.safeParse({ status: "alive" }).success).toBe(false);
    expect(FIELD_SCHEMAS.item.safeParse({ status: "lost", material: "bronze" }).success).toBe(true);
    expect(FIELD_SCHEMAS.event.safeParse({ kind: "battle", outcome: "a rout" }).success).toBe(true);
  });

  it("custom fields take short keys and plain values", () => {
    expect(FIELD_SCHEMAS.item.safeParse({ custom: { weight_kg: 3, cursed: true, owner_note: "x" } }).success).toBe(true);
    expect(FIELD_SCHEMAS.item.safeParse({ custom: { "Bad Key": 1 } }).success).toBe(false);
    expect(FIELD_SCHEMAS.item.safeParse({ custom: { nested: { a: 1 } } }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, i]));
    expect(FIELD_SCHEMAS.item.safeParse({ custom: many }).success).toBe(false);
  });

  it("a change merges: null removes, absent keeps, custom merges one level down", () => {
    const stored = { species: "Human", gender: "female", custom: { height: 170, eyes: "grey" } };
    expect(mergeFields(stored, { gender: null, occupation: "Queen", custom: { eyes: null, hair: "black" } })).toEqual({
      species: "Human",
      occupation: "Queen",
      custom: { height: 170, hair: "black" },
    });
    expect(mergeFields({ custom: { a: 1 } }, { custom: { a: null } })).toEqual({});
  });

  it("slugs follow kon-wiki's page rule, so names pair with wiki pages", () => {
    expect(slugOf("Queen Ysolde")).toBe("queen-ysolde");
    expect(slugOf("Baldur's Gate")).toBe("baldurs-gate");
    expect(slugOf("Pokémon  Cards!")).toBe("pokemon-cards");
  });
});

describe("the calendar", () => {
  it("refuses overlapping eras, an open era before another, inverted eras and repeated names", () => {
    expect(calendarIssues(calendar)).toEqual([]);
    const overlap = calendarIssues({
      ...calendar,
      eras: [
        { slug: "a", name: "A", abbreviation: null, startYear: 1, endYear: 100 },
        { slug: "b", name: "B", abbreviation: null, startYear: 100, endYear: 200 },
      ],
    });
    expect(overlap.join()).toMatch(/overlap/);
    const open = calendarIssues({
      ...calendar,
      eras: [
        { slug: "a", name: "A", abbreviation: null, startYear: 1, endYear: null },
        { slug: "b", name: "B", abbreviation: null, startYear: 500, endYear: null },
      ],
    });
    expect(open.join()).toMatch(/overlap/);
    expect(
      calendarIssues({ ...calendar, eras: [{ slug: "a", name: "A", abbreviation: null, startYear: 10, endYear: 5 }] }).join()
    ).toMatch(/before it starts/);
    expect(calendarIssues({ ...calendar, months: [{ name: "Thaw", days: 1 }, { name: "thaw", days: 2 }] }).join()).toMatch(/Two months/);
  });

  it("a date inside an era becomes an absolute year; months by number or name", () => {
    expect(resolveDate(calendar, { era: "third-age", year: 12, month: "frostfall", day: 4 })).toEqual({ year: 1012, month: 2, day: 4 });
    expect(resolveDate(calendar, { year: 1012, month: 2 })).toEqual({ year: 1012, month: 2, day: null });
    expect(resolveDate(calendar, { era: "second-age", year: 1000 })).toEqual({ year: 1000, month: null, day: null });
  });

  it("refuses dates the calendar does not have", () => {
    const bad = (input: Parameters<typeof resolveDate>[1]) => () => resolveDate(calendar, input);
    expect(bad({ era: "fourth-age", year: 1 })).toThrow(DateError);
    expect(bad({ era: "second-age", year: 1001 })).toThrow(/lasts 1000 years/);
    expect(bad({ era: "second-age", year: 0 })).toThrow(/starts at 1/);
    expect(bad({ year: 1, month: 4 })).toThrow(/3 months/);
    expect(bad({ year: 1, month: "Midsummer" })).toThrow(/no month/);
    expect(bad({ year: 1, month: 2, day: 29 })).toThrow(/Frostfall has 28 days/);
    expect(bad({ year: 1, day: 3 })).toThrow(/needs its month/);
  });

  it("describes a date with its era, the year inside it and the month's name", () => {
    const d = describeDate(calendar, { year: 1012, month: 2, day: 4 });
    expect(d.era?.slug).toBe("third-age");
    expect(d.eraYear).toBe(12);
    expect(d.monthName).toBe("Frostfall");
    expect(d.label).toBe("4 Frostfall, 12 TA");
    expect(describeDate(calendar, { year: -40, month: null, day: null }).label).toBe("year -40");
    expect(describeDate(calendar, { year: 500, month: 3, day: null }).label).toBe("Deepwinter, 500 SA");
  });

  it("sorts dates by year, month and day, a date without a month first in its year", () => {
    const dates = [
      { year: 5, month: 2, day: 1 },
      { year: 5, month: null, day: null },
      { year: 4, month: 3, day: 9 },
      { year: 5, month: 1, day: 30 },
    ];
    expect([...dates].sort(compareDates)).toEqual([dates[2], dates[1], dates[3], dates[0]]);
  });

  it("knows which stored dates a new calendar can no longer hold", () => {
    const short = { ...calendar, months: [{ name: "Only", days: 10 }] };
    expect(fitsCalendar(short, { month: null, day: null })).toBe(true);
    expect(fitsCalendar(short, { month: 1, day: 10 })).toBe(true);
    expect(fitsCalendar(short, { month: 1, day: 11 })).toBe(false);
    expect(fitsCalendar(short, { month: 2, day: null })).toBe(false);
  });

  it("an empty stored calendar reads as the default", () => {
    const c = readCalendar(null);
    expect(c.months).toHaveLength(12);
    expect(c.eras).toEqual([]);
  });
});

describe("the graph walk", () => {
  // a - b - c - d, and a - e
  const all = [
    { id: "1", from: "a", to: "b" },
    { id: "2", from: "c", to: "b" },
    { id: "3", from: "c", to: "d" },
    { id: "4", from: "e", to: "a" },
  ];
  const edgesOf = async (ids: string[]) => all.filter((e) => ids.includes(e.from) || ids.includes(e.to));

  it("follows edges both ways, hop by hop", async () => {
    const one = await walkGraph("a", 1, edgesOf);
    expect([...one.depths.entries()].sort()).toEqual([
      ["a", 0],
      ["b", 1],
      ["e", 1],
    ]);
    expect(one.edges.map((e) => e.id).sort()).toEqual(["1", "4"]);
    const three = await walkGraph("a", 3, edgesOf);
    expect(three.depths.get("d")).toBe(3);
    expect(three.edges).toHaveLength(4);
    expect(three.truncated).toBe(false);
  });

  it("stops at the node cap, says so, and returns no edge to a node it left out", async () => {
    const walk = await walkGraph("a", 4, edgesOf, 3);
    expect(walk.depths.size).toBe(3);
    expect(walk.truncated).toBe(true);
    for (const e of walk.edges) {
      expect(walk.depths.has(e.from) && walk.depths.has(e.to)).toBe(true);
    }
  });
});

describe("dropWikiDuplicates", () => {
  const e = (id: string, from: string, to: string, label: string, source: "lore" | "wiki", symmetric = false) => ({
    id,
    from,
    to,
    label,
    inverseLabel: symmetric ? label : `${label} (inverse)`,
    symmetric,
    source,
  });

  it("drops a wiki edge that repeats a lore one, keeps the rest", () => {
    const kept = dropWikiDuplicates([
      e("l1", "a", "b", "child of", "lore"),
      e("w1", "a", "b", "Child Of ", "wiki"),
      e("w2", "b", "a", "child of", "wiki"),
      e("w3", "a", "b", "mentors", "wiki"),
    ]);
    expect(kept.map((x) => x.id)).toEqual(["l1", "w2", "w3"]);
  });

  it("matches either direction when the relation is symmetric", () => {
    expect(dropWikiDuplicates([e("l1", "a", "b", "ally of", "lore", true), e("w1", "b", "a", "ally of", "wiki")]).map((x) => x.id)).toEqual(["l1"]);
    expect(dropWikiDuplicates([e("l1", "a", "b", "ally of", "lore"), e("w1", "b", "a", "ally of", "wiki", true)]).map((x) => x.id)).toEqual(["l1"]);
  });
});
