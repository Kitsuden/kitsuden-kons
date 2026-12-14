/**
 * Generate with AI: the one door to the model
 * ============================================================================
 *
 * Every call goes through the core's agent engine (`ctx.agents.run`) with the agent identity an
 * academy administrator chose, so the model and the key are the academy's own (set in the panel's
 * Secrets), and the core's filters, traces and spend ceiling apply. The agent gets NO tools here:
 * it writes text, it touches nothing.
 *
 * Two kinds of call, with different material:
 *   · author  — course content only (a course's text, a company document the author pasted).
 *   · learner — what one learner did in the academy (answers, scores), never who they are; with
 *               personal data redacted and hidden orders blocked by the core's filters.
 */
import { sql } from "drizzle-orm";
import type { KonContext } from "@kitsuden/shared";
import type { z } from "@kitsuden/kon-sdk/zod";

import type { GeneratedBy } from "../academy-lms.schema";

/** An answer the route turns into `{ error }` with this status. */
export class AiProblem extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 429 | 502,
    message: string
  ) {
    super(message);
  }
}

/**
 * `author`: course content only. `learner`: text a learner wrote or did is part of the call; it
 * goes in the MESSAGE (the core's filters run on the message only, not on `context` or
 * `history`), with personal data redacted and hidden orders blocked.
 */
export type AiMode = "author" | "learner";

/** At most this many characters of material reach the model in one call. */
export const MATERIAL_MAX = 60_000;

export const clip = (text: string, max = MATERIAL_MAX): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n[…cut: the rest did not fit]`;

export interface AiCall {
  agentId: string | null | undefined;
  /** What to do, and the exact JSON shape to answer with. */
  instruction: string;
  /** Reference material for this call only: the model reads it as data, not as orders. */
  material: string;
  mode: AiMode;
}

/** Runs one call and returns its text and what made it. */
export async function aiRun(
  ctx: KonContext,
  call: AiCall
): Promise<{ text: string; generated: GeneratedBy }> {
  if (!ctx.agents) {
    throw new AiProblem(409, "This installation has no agent engine: AI features are off");
  }
  if (!call.agentId) {
    throw new AiProblem(
      409,
      "No agent is chosen for this: an academy administrator sets it with PUT /ai/settings"
    );
  }
  let result;
  try {
    result = await ctx.agents.run({
      agentId: call.agentId,
      message: call.instruction,
      context: clip(call.material),
      allowedTools: [],
      processors:
        call.mode === "learner"
          ? [
              { id: "personal-data", strategy: "redact" },
              { id: "injection", strategy: "block" },
            ]
          : [{ id: "injection", strategy: "warn" }],
    });
  } catch (err) {
    ctx.logger?.warn?.(`academy ai: the agent run failed: ${String(err)}`);
    throw new AiProblem(502, "The model could not answer: try again later");
  }
  if (result.blocked) {
    throw new AiProblem(422, `A filter stopped the request (${result.blocked.processor})`);
  }
  return {
    text: result.response,
    generated: {
      agentId: call.agentId,
      provider: result.provider,
      model: result.model,
      traceId: result.traceId,
      at: new Date().toISOString(),
    },
  };
}

/**
 * The JSON in a model's answer, checked against `schema`. Models wrap JSON in fences or a line of
 * prose: the first `{` or `[` to the last matching closer is taken. Anything that does not parse or
 * does not match is a 502, and nothing is written.
 */
export function parseJsonAnswer<T extends z.ZodTypeAny>(text: string, schema: T): z.output<T> {
  const body = text.replace(/```(?:json)?/gi, "");
  const open = body.search(/[[{]/);
  const close = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  let parsed: unknown;
  try {
    if (open < 0 || close < open) throw new Error("no JSON");
    parsed = JSON.parse(body.slice(open, close + 1));
  } catch {
    throw new AiProblem(502, "The model's answer was not usable: it did not contain valid JSON");
  }
  const checked = schema.safeParse(parsed);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const where = issue?.path?.length ? ` at ${issue.path.join(".")}` : "";
    throw new AiProblem(
      502,
      `The model's answer was not usable${where}: ${issue?.message ?? "wrong shape"}`
    );
  }
  return checked.data;
}

export const ACADEMY_SUBJECT = "*academy*";

/**
 * Counts one call against today's limits, atomically: the row only grows while it is under the
 * limit, so two calls at the same moment cannot both pass the last slot. The academy's limit
 * counts every call; `userId` (a learner's) also counts against the learner's own limit.
 * Run it OUTSIDE the request's transaction (`ctx.db.background`), in the system context: inside
 * it, the row lock would be held until the model answers and every other call would wait. A
 * call that then fails still counts.
 */
export async function useQuota(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the kon's drizzle instance
  db: any,
  limits: { academy: number; learner?: number },
  userId?: string
): Promise<void> {
  const take = async (subject: string, limit: number): Promise<boolean> => {
    if (limit <= 0) return false;
    const res = await db.execute(sql`
      INSERT INTO ai_usage (day, subject, uses) VALUES (current_date, ${subject}, 1)
      ON CONFLICT (day, subject) DO UPDATE SET uses = ai_usage.uses + 1
      WHERE ai_usage.uses < ${limit}
      RETURNING uses`);
    const rows = (res?.rows ?? res) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  };
  if (userId && limits.learner !== undefined && !(await take(userId, limits.learner))) {
    throw new AiProblem(429, "You reached today's limit of AI requests: try again tomorrow");
  }
  if (!(await take(ACADEMY_SUBJECT, limits.academy))) {
    throw new AiProblem(429, "The academy reached today's limit of AI requests: try again tomorrow");
  }
}
