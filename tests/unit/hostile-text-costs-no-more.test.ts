/**
 * Text someone else wrote never stalls the process
 * ============================================================================
 *
 * The API runs on one thread: a regular expression that backtracks over a pasted text stops
 * every request, not only that one. A deck list with one line of 500 spaces (any signed-in
 * account may paste one) kept it busy for more than 20 seconds.
 *
 * Each case here is a text built to make the old expression quadratic or worse, at a size its
 * route accepts. The limit is generous on purpose: what is told apart is milliseconds from
 * many seconds, not a fast machine from a slow one.
 */

import { describe, expect, test } from "vitest";

import { withoutTags as agileText } from "../../kons/kon-agile/agile.text";
import { extractTOC, stripHtmlTags, suggestBLUF } from "../../kons/kon-blog/src/geo-utils";
import { stripHtml } from "../../kons/kon-blog/src/seo-utils";
import { parseDeckList } from "../../kons/kon-cardsim/cardsim.decklist";
import type { DeckSection } from "../../kons/kon-cardsim/cardsim.types";
import { planCapture } from "../../kons/kon-crm/crm.capture";
import { htmlHeadings, replaceHeadings, withoutTags as dmsText } from "../../kons/kon-dms/dms.html";
import { textFromHtml } from "../../kons/kon-ingest/extract";

const LIMIT_MS = 1500;

function quick(work: () => unknown): void {
  const start = performance.now();
  work();
  expect(performance.now() - start).toBeLessThan(LIMIT_MS);
}

const SECTIONS: DeckSection[] = [
  { id: "main", name: "Main deck", zone: "deck", minSize: 50, maxSize: 50 },
  { id: "side", name: "Side deck", zone: "side", minSize: 0, maxSize: 15 },
];

describe("a pasted deck list (100,000 characters, any signed-in account)", () => {
  const gap = " ".repeat(99_000);

  test.each([
    ["a bracket header", `[${gap}]a`],
    ["a bracket header with a name", `[a${gap}]b`],
    ["a hash header", `#${gap}]b`],
    ["a card line", `a${gap}b`],
    ["a card line with a quantity", `4${gap}b`],
  ])("%s with a long gap", (_, text) => quick(() => parseDeckList(text, SECTIONS)));
});

describe("an email in a public form", () => {
  test("many dots", () => {
    const email = `a@a${"a.".repeat(100_000)}@`;
    quick(() => planCapture({ email, firstName: "Ana" }));
  });

  test.each([
    ["ana@example.com", true],
    ["ana.lopez+web@mail.example.co.uk", true],
    ["ana@example", false],
    ["ana@example.", false],
    ["ana@@example.com", false],
    ["ana lopez@example.com", false],
    ["@example.com", false],
  ])("%s is valid: %s", (email, valid) => {
    const plan = planCapture({ email, firstName: "Ana" });
    expect(plan.action === "reject").toBe(!valid);
  });
});

describe("the HTML of a post", () => {
  const many = (s: string) => s.repeat(Math.floor(200_000 / s.length));

  test.each(["<", "<a", "<script", "<style>", "<h2", "<h2>", "<h2></h3>"])("%s over and over", (s) =>
    quick(() => {
      stripHtmlTags(many(s));
      stripHtml(many(s));
      suggestBLUF(many(s));
      extractTOC(many(s));
    })
  );

  test("a heading that never closes on its line", () =>
    quick(() => extractTOC(`${many("<h2>")}\n</h2>`)));

  test("the headings come out with their text", () => {
    expect(
      extractTOC('<h2 class="x">One <b>two</b></h2><p>no</p><H3>Three</H3><h1>no</h1><h4>a\nb</h4>')
    ).toEqual([
      { level: 2, text: "One two", id: "one-two" },
      { level: 3, text: "Three", id: "three" },
    ]);
  });
});

describe("the HTML of a document (two million characters) and of an issue", () => {
  const many = (s: string) => s.repeat(Math.floor(2_000_000 / s.length));

  test.each(["<", "<h1", "<h1>", "<h1></h2>"])("%s over and over", (s) =>
    quick(() => {
      agileText(many(s));
      dmsText(many(s));
      replaceHeadings(many(s), (h) => h.inner);
    })
  );

  test("the headings are found and replaced in place", () => {
    const html = '<p>x</p><h1 class="a">One <i>1</i></h1><H3>Two</H3><h2>not\nthis</h2>';
    expect([...htmlHeadings(html)].map((h) => [h.level, dmsText(h.inner)])).toEqual([
      [1, "One 1"],
      [3, "Two"],
    ]);
    expect(replaceHeadings(html, (h) => `[${h.level}]`)).toBe("<p>x</p>[1][3]<h2>not\nthis</h2>");
  });

  test("the text of an issue keeps what is not a tag", () => {
    expect(agileText("<p>a <b>b</b></p> 1 < 2")).toBe("a b 1 < 2");
    expect(agileText(null)).toBe("");
  });
});

describe("an HTML page to ingest (seven million characters)", () => {
  test.each(["<", "<a", "<script", "<style>", "<noscript></script>"])("%s over and over", (s) =>
    quick(() => textFromHtml(s.repeat(Math.floor(1_000_000 / s.length))))
  );

  test("the text comes out as before", () => {
    const html =
      "<h1>Title</h1><script>a<b</script><p>One<br>two &amp; <b>three</b></p><STYLE>p{}</Style><noscript>no</noscript>end 1 < 2";
    expect(textFromHtml(html)).toBe("Title\n\n One\ntwo & three \n\n end 1 < 2");
  });
});

describe("stripHtmlTags leaves no tag behind: the answers of a FAQ go through it", () => {
  test.each([
    ["<p>Hello <b>you</b></p>", "Hello you"],
    ["a < b and 3 > 2", "a < b and 3 > 2"],
    ["one<script>alert(1)</script >two", "one two"],
    ["one<style>p{}</style\n>two", "one two"],
    ["<SCRIPT src=x>alert(1)</SCRIPT foo>ok", "ok"],
    ["ok <script>alert(1)", "ok"],
    ["ok <img src=x onerror=alert(1) ", "ok"],
    ["ok <!-- a comment", "ok"],
    ["<<b>script>alert(1)", "< script>alert(1)"],
    ["<scr<script></script>ipt>x", "ipt>x"],
  ])("%s", (html, text) => {
    expect(stripHtmlTags(html)).toBe(text);
    expect(stripHtmlTags(html)).not.toMatch(/<[a-z/!?]/i);
  });
});
