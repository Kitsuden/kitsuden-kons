/**
 * kon-dc: safe regular expressions (dc.regex.ts, RE2 through re2js) and where they are allowed:
 * autoresponder triggers, blueprint `message` triggers. Pure: no database.
 */

import { describe, expect, it } from "vitest";

import { BlueprintTrigger, INTENTS } from "../../kons/kon-dc/dc.contract";
import { blueprintIntents } from "../../kons/kon-dc/dc.modules";
import { MAX_INPUT, MAX_PATTERN, SafePattern, cachedPatterns, patternError, safeTest } from "../../kons/kon-dc/dc.regex";
import { autoresponderModule, matchesTrigger } from "../../kons/kon-dc/dc.utilities";

describe("kon-dc regex: the RE2 wrapper", () => {
  it("finds a pattern anywhere, ignoring case unless the pattern says (?-i)", () => {
    expect(safeTest("order\\s*#\\d{3,}", "my ORDER #12345 is late")).toBe(true);
    expect(safeTest("order\\s*#\\d{3,}", "order #12")).toBe(false);
    expect(safeTest("^hello$", "HELLO")).toBe(true);
    expect(safeTest("(?-i)hello", "HELLO")).toBe(false);
    expect(safeTest("hello", "HELLO", { ignoreCase: false })).toBe(false);
    expect(safeTest("\\bcat\\b", "a cat!")).toBe(true);
    expect(safeTest("\\bcat\\b", "concatenate")).toBe(false);
    expect(safeTest("ñandú", "¿Qué tal, Ñandú?")).toBe(true);
  });

  it("a catastrophic pattern on a long input returns quickly", () => {
    // A backtracking engine needs about 2^n steps here; RE2 a few passes.
    const long = `${"a".repeat(MAX_INPUT - 1)}!`;
    const started = performance.now();
    for (const p of ["(a+)+$", "(a|aa)+$", "(a*)*b", "(.*a){20}x", "(x+x+)+y"]) {
      expect(safeTest(p, long), p).toBe(false);
      // Longer than that is clipped first.
      safeTest(p, "a".repeat(100_000));
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("only the first MAX_INPUT characters are searched", () => {
    expect(safeTest("needle", `${"x".repeat(MAX_INPUT)}needle`)).toBe(false);
    expect(safeTest("needle", `${"x".repeat(MAX_INPUT - 6)}needle`)).toBe(true);
  });

  it("refuses what RE2 cannot do, too long or too large, with the reason; never throws at run time", () => {
    for (const p of ["(?=x)a", "(?<=a)b", "(\\w)\\1", "[", "(a", "x{1001}"]) {
      expect(patternError(p), p).toMatch(/^Not a valid RE2 pattern \(.+\)/);
      expect(safeTest(p, "anything"), p).toBe(false);
    }
    expect(patternError("a".repeat(MAX_PATTERN + 1))).toMatch(/longer than 200/);
    expect(patternError("a{500}")).toMatch(/too large once compiled/);
    expect(patternError("")).toMatch(/empty/);
    expect(patternError("[a-z]+@[a-z]+\\.(com|net)")).toBeNull();
  });

  it("SafePattern is a validation error in the settings, not an exception", () => {
    const bad = SafePattern.safeParse("(?=x)");
    expect(bad.success).toBe(false);
    expect(bad.error!.issues[0].message).toContain("Not a valid RE2 pattern");
    expect(SafePattern.safeParse("a".repeat(201)).success).toBe(false);
    expect(SafePattern.parse("^!\\w+")).toBe("^!\\w+");
  });

  it("keeps a bounded number of compiled patterns", () => {
    for (let i = 0; i < 400; i++) safeTest(`word${i}`, "text");
    expect(cachedPatterns()).toBeLessThanOrEqual(128);
    expect(safeTest("word399", "a WORD399 here")).toBe(true);
  });
});

describe("kon-dc regex: autoresponder triggers", () => {
  const parse = (rules: unknown[]) => autoresponderModule.config.safeParse({ rules });

  it("an old config still parses and keeps its kinds", () => {
    const r = parse([{ id: "hi", trigger: "good * morning", response: "Hi" }, { id: "x", trigger: "(a", match: "contains", reaction: "👍" }]);
    expect(r.success).toBe(true);
    expect((r.data as { rules: Array<{ match: string }> }).rules.map((x) => x.match)).toEqual(["word", "contains"]);
  });

  it("a regex rule is checked when saved", () => {
    expect(parse([{ id: "r", trigger: "^!\\w+", match: "regex", response: "ok" }]).success).toBe(true);
    const bad = parse([{ id: "r", trigger: "(?=x)", match: "regex", response: "ok" }]);
    expect(bad.success).toBe(false);
    const issue = bad.error!.issues[0];
    expect(issue.path).toEqual(["rules", 0, "trigger"]);
    expect(issue.message).toContain("Not a valid RE2 pattern");
  });

  it("matchesTrigger has a regex kind; the others are unchanged", () => {
    expect(matchesTrigger("Ticket TK-1234", "\\btk-\\d{4}\\b", "regex")).toBe(true);
    expect(matchesTrigger("Ticket TK-12345", "\\btk-\\d{4}\\b", "regex")).toBe(false);
    expect(matchesTrigger("a (a b", "(a", "contains")).toBe(true);
    expect(matchesTrigger("a (a b", "(a", "regex")).toBe(false);
    const started = performance.now();
    expect(matchesTrigger("a".repeat(100_000), "(a+)+$b", "regex")).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("kon-dc regex: blueprint triggers", () => {
  const steps = [{ do: "stop" }];

  it("an old trigger still parses; a regex parses on message and asks for Message Content", () => {
    expect(BlueprintTrigger.safeParse({ on: "message", match: { contains: "hi", startsWith: "!" }, steps }).success).toBe(true);
    const t = BlueprintTrigger.parse({ on: "message", match: { regex: "^!roll\\s+\\d+" }, steps });
    expect(t.match?.regex).toBe("^!roll\\s+\\d+");
    expect(blueprintIntents({ triggers: [t] } as never) & INTENTS.MESSAGE_CONTENT).toBe(INTENTS.MESSAGE_CONTENT);
    expect(blueprintIntents({ triggers: [BlueprintTrigger.parse({ on: "message", steps })] } as never) & INTENTS.MESSAGE_CONTENT).toBe(0);
  });

  it("a bad pattern, or a regex on another trigger, is refused", () => {
    const bad = BlueprintTrigger.safeParse({ on: "message", match: { regex: "(a+" }, steps });
    expect(bad.success).toBe(false);
    expect(bad.error!.issues.map((i) => i.message).join(" ")).toContain("Not a valid RE2 pattern");
    const elsewhere = BlueprintTrigger.safeParse({ on: "member_join", match: { regex: "a" }, steps });
    expect(elsewhere.success).toBe(false);
    expect(elsewhere.error!.issues[0].message).toBe("`contains`, `startsWith` and `regex` only apply to message");
  });
});
