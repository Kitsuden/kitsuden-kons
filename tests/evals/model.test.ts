/**
 * A kon's eval cases with a real model: costs money, so it only runs when the owner says so
 * ============================================================================
 *
 *   KON_EVAL_APPROVE=yes KON_EVAL_KONS=kon-crm pnpm exec vitest run tests/evals/model.test.ts
 *
 * KON_EVAL_KONS is required (comma-separated kon folders): no run spends on every kon by accident. Optional:
 * KON_EVAL_MODEL (default claude-opus-5-5), KON_EVAL_EFFORT (default high), KON_EVAL_REPEATS (default 1),
 * KON_EVAL_CASES (comma-separated ids). Credentials come from the environment the SDK reads (ANTHROPIC_API_KEY or
 * an `ant auth login` profile). Without KON_EVAL_APPROVE=yes every test here is skipped: the normal suite spends
 * nothing. The results, with each attempt's trace, go to `.results/` next to this file.
 *
 * A manual loop and not the SDK's tool runner: each tool result goes back exactly as the kon answered it, with
 * `is_error` on a 4xx/5xx, and every call is kept in the trace next to its result. That is what is measured.
 *
 * The system prompt is minimal on purpose: if the domain had to be explained there for the agent to get it right,
 * the tools and their descriptions would not be doing their job. A case file may replace it (`system`).
 *
 * A turn that a refusal sent to another model (`fallbacks`) is marked and not scored: another model solved it.
 */

import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { runAttempt, type AgentRun, type Attempt, type EvalEnv } from "../../.kitsuden/packages/cli/src/evals/suite";
import { createEnv } from "./harness/env";
import { suiteFiles } from "./harness/suites";

const APPROVED = process.env.KON_EVAL_APPROVE === "yes";
const MODEL = process.env.KON_EVAL_MODEL ?? "claude-opus-5-5";
const EFFORT = (process.env.KON_EVAL_EFFORT ?? "high") as "low" | "medium" | "high" | "xhigh" | "max";
const REPEATS = Math.max(1, Number(process.env.KON_EVAL_REPEATS) || 1);
const ONLY = (process.env.KON_EVAL_CASES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const KONS = (process.env.KON_EVAL_KONS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_TURNS = 15;

const SYSTEM = (kon: string, guide: boolean) =>
  `You are an assistant working in a business's ${kon} through the tools you are given. Do what the user asks. ` +
  (guide ? `Call ${kon}__get-agent-guide first. ` : "") +
  "When you are done, answer the user in a few sentences.";

interface Step {
  role: "assistant" | "tool_call" | "tool_result";
  name?: string;
  content: string;
}

async function runAgent(client: Anthropic, env: EvalEnv, system: string, prompt: string): Promise<AgentRun> {
  const tools = env.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) as Anthropic.Beta.BetaTool[];
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
  const trace: Step[] = [];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let answer = "";
  let stopReason: string | null = null;
  let scored = true;
  let turns = 0;

  while (turns < MAX_TURNS) {
    turns++;
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system,
      tools,
      messages,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: EFFORT },
      // Tools and system do not change between turns: the prefix is cached.
      cache_control: { type: "ephemeral" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    } as unknown as Anthropic.Beta.MessageCreateParamsNonStreaming);
    usage.input += response.usage.input_tokens;
    usage.output += response.usage.output_tokens;
    usage.cacheRead += response.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += response.usage.cache_creation_input_tokens ?? 0;
    stopReason = response.stop_reason;
    if (response.content.some((b) => (b as { type: string }).type === "fallback")) scored = false;

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (text) trace.push({ role: "assistant", content: text });
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "pause_turn") continue;
    if (response.stop_reason !== "tool_use") {
      answer = text;
      break;
    }

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      const input = (block.input ?? {}) as Record<string, unknown>;
      trace.push({ role: "tool_call", name: block.name, content: JSON.stringify(input) });
      const result = await env.call(block.name, input, "agent");
      const content = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
      trace.push({ role: "tool_result", name: block.name, content: `${result.status} ${content.slice(0, 4000)}` });
      results.push({ type: "tool_result", tool_use_id: block.id, content, is_error: result.isError });
    }
    // Every result of the turn in one message, so parallel calls stay parallel.
    messages.push({ role: "user", content: results });
  }
  return {
    answer,
    scored,
    note: stopReason ?? undefined,
    turns,
    // Everything that was read counts as input, cached or not.
    tokensIn: usage.input + usage.cacheRead + usage.cacheWrite,
    tokensOut: usage.output,
    // This harness knows no prices: the cost is unknown, never zero.
    costUsd: null,
    trace: { steps: trace, usage },
  };
}

describe.skipIf(!APPROVED)(`kon evals with ${MODEL} (${EFFORT})`, () => {
  it("names the kons to run", () => {
    expect(KONS.length, "set KON_EVAL_KONS=kon-crm (comma-separated kon folders)").toBeGreaterThan(0);
  });

  const files = KONS.length ? suiteFiles(KONS) : [];
  const attempts: Array<Attempt & { attempt: number }> = [];

  for (const { kon, suite } of files) {
    const cases = ONLY.length ? suite.cases.filter((c) => ONLY.includes(c.id)) : suite.cases;
    for (const c of cases) {
      for (let attempt = 1; attempt <= REPEATS; attempt++) {
        it(`${kon}/${suite.name} ${c.id} #${attempt}`, { timeout: 600_000 }, async () => {
          const client = new Anthropic({ maxRetries: 4 });
          const result = await runAttempt(
            createEnv,
            suite,
            c,
            {
              kind: "agent",
              name: MODEL,
              run: (env) =>
                runAgent(client, env, suite.system ?? SYSTEM(suite.kon, env.tools.some((t) => t.name === `${suite.kon}__get-agent-guide`)), c.prompt),
            },
            true
          );
          attempts.push({ ...result, attempt });
          // Recorded either way; the summary is the result, not this assertion.
          expect(["pass", "fail", "error"]).toContain(result.outcome);
        });
      }
    }
  }

  it("writes the results", () => {
    const scoredOnes = attempts.filter((a) => a.run?.scored !== false);
    const key = (a: Attempt) => `${a.suite}/${a.caseId}`;
    const summary = {
      model: MODEL,
      effort: EFFORT,
      repeats: REPEATS,
      kons: KONS,
      passed: scoredOnes.filter((a) => a.outcome === "pass").length,
      scored: scoredOnes.length,
      unscored: attempts.length - scoredOnes.length,
      byCase: Object.fromEntries(
        [...new Set(attempts.map(key))].map((k) => [
          k,
          scoredOnes.filter((a) => key(a) === k).map((a) => (a.outcome === "pass" ? "pass" : `${a.outcome}: ${a.failures.join("; ")}`)),
        ])
      ),
      tokensIn: attempts.reduce((n, a) => n + (a.run?.tokensIn ?? 0), 0),
      tokensOut: attempts.reduce((n, a) => n + (a.run?.tokensOut ?? 0), 0),
    };
    const dir = resolve(__dirname, ".results");
    mkdirSync(dir, { recursive: true });
    const file = resolve(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${MODEL}.json`);
    writeFileSync(file, JSON.stringify({ summary, attempts }, null, 2));
    console.log(JSON.stringify(summary, null, 2), `\nResults: ${file}`);
  });
});
