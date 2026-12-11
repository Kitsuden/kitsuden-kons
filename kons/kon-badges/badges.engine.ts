/**
 * Badges — rules, pure
 * ============================================================================
 *
 * A rule says which event earns a badge: `{ event, match, subject }`.
 *
 *   · `event`    a kon event name (`academy-lms:module.completed`). The kon listens to it; the
 *                emitting kon must share it with kon-badges (`events.subscribers["kon-badges"]`
 *                in its kon.json), or it is never delivered.
 *   · `match`    payload values the event must carry, compared as text (`{ "courseId": "c1" }`).
 *                Empty: every such event.
 *   · `subject`  the payload key that tells awards apart (`moduleId`: one award per module).
 *                Without it, the badge is earned once.
 *
 * Every event must carry `userId` (text): who earns it.
 */
import { z } from "@kitsuden/engine/zod";

export const EVENT_NAME = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9._-]*$/;
const PAYLOAD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export const BadgeRuleSchema = z
  .object({
    event: z.string().max(120).regex(EVENT_NAME, "event: <namespace>:<name>, lowercase"),
    match: z
      .record(z.string().regex(PAYLOAD_KEY, "match keys: payload field names"), z.string().max(200))
      .refine((m) => Object.keys(m).length <= 10, "At most 10 conditions")
      .default({}),
    subject: z.string().regex(PAYLOAD_KEY, "subject: a payload field name").optional(),
  })
  .strict();

export type BadgeRule = z.output<typeof BadgeRuleSchema>;

/** What an event earns under a rule: who, and for which subject. `null` when it earns nothing. */
export function earnedBy(rule: BadgeRule, event: string, payload: unknown): { userId: string; subject: string } | null {
  if (rule.event !== event) return null;
  if (!payload || typeof payload !== "object") return null;
  const data = payload as Record<string, unknown>;
  const userId = data.userId;
  if (typeof userId !== "string" || userId === "" || userId.length > 200) return null;
  for (const [key, value] of Object.entries(rule.match ?? {})) {
    const got = data[key];
    if (got === undefined || got === null || typeof got === "object" || String(got) !== value) return null;
  }
  let subject = "";
  if (rule.subject) {
    const got = data[rule.subject];
    if (got === undefined || got === null || typeof got === "object") return null;
    subject = String(got).slice(0, 200);
  }
  return { userId, subject };
}
