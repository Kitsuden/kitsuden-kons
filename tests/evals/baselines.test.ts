/**
 * Every kon's eval cases, checked for free: the oracle passes each one, an agent that does nothing passes none
 * ============================================================================
 *
 * A case the oracle cannot solve is a gap in the kon or a badly made case; a case a do-nothing agent passes
 * measures nothing. Both are checked here on every run of the suite, for every `kons/<kon>/evals/*.eval.json`
 * (KON_EVAL_KONS and KON_EVAL_CASES, comma-separated, narrow a run to some kon folders and case ids).
 * Running a real model is `model.test.ts`, which costs money and needs the owner's approval.
 */

import { describe, expect, it } from "vitest";

import { runAttempt } from "../../.kitsuden/packages/cli/src/evals/suite";
import { createEnv } from "./harness/env";
import { suiteFiles } from "./harness/suites";

// `kitsuden kon eval <kon> --harness internal` narrows the run with these two.
const list = (name: string) => (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const ONLY_CASES = list("KON_EVAL_CASES");
const files = suiteFiles(list("KON_EVAL_KONS"))
  .map((f) => ({ ...f, suite: { ...f.suite, cases: f.suite.cases.filter((c) => !ONLY_CASES.length || ONLY_CASES.includes(c.id)) } }))
  .filter((f) => f.suite.cases.length > 0);
// The first environment of a run imports the kon and the core: far slower than the rest.
const SLOW = { timeout: 120_000 };

it("there are case files to check", () => {
  expect(files.length).toBeGreaterThan(0);
});

describe.each(files.map((f) => ({ ...f, title: `${f.kon}/${f.suite.name}` })))("$title", ({ suite }) => {
  describe.each(suite.cases)("$id", (c) => {
    it("the oracle solves it", SLOW, async () => {
      const attempt = await runAttempt(createEnv, suite, c, { kind: "oracle" }, true);
      expect({ outcome: attempt.outcome, failures: attempt.failures }).toEqual({ outcome: "pass", failures: [] });
    });

    it("doing nothing does not pass", SLOW, async () => {
      const attempt = await runAttempt(createEnv, suite, c, { kind: "null" }, true);
      expect(attempt.outcome, attempt.failures.join("; ")).toBe("fail");
    });

    it("the tools of its group reach the agent, and the oracle uses only those", SLOW, async () => {
      const env = await createEnv(suite, c);
      try {
        const names = new Set(env.tools.map((t) => t.name));
        expect(names.size).toBeGreaterThan(0);
        expect(env.tools.every((t) => t.name.startsWith(`${suite.kon}__`) && t.description.length > 20)).toBe(true);
        const outside = c.oracle.filter((s) => s.call && (s.as ?? "agent") === "agent" && !names.has(s.call)).map((s) => s.call);
        expect(outside).toEqual([]);
      } finally {
        await env.close();
      }
    });
  });
});
