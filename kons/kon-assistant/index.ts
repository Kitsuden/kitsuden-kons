/**
 * @kitsuden/kon-assistant (kon-chat until 2.0.0)
 * ============================================================================
 *
 * The conversational face of the core's agents: team assistants, public website bots with an embeddable widget,
 * and channel bots answering koe's customers. Renamed from kon-chat because "chat" read as people writing to each
 * other, which is kon-koe's job. Its tables keep their `chat_*` names; the core still serves it at `/api/chat`
 * for one version (kon.json `mount.formerPaths`), and drains kon-chat's `chat-channel-turns` queue.
 *
 * Chatbots in minutes, over the agents the core already runs. A bot is a channel to one agent identity: the
 * agent brings the model, the prompt and the permissions; the bot adds who may talk to it, what it knows and
 * which tools it may touch.
 *
 * ── TWO KINDS OF QUESTION, TWO WAYS TO ANSWER ──────────────────────────────
 *
 *   - "What does the contract say?", "how do refunds work?": text an admin gave the bot. It is cut into chunks
 *     and searched before answering (chat.knowledge.ts).
 *   - "What stage is the Acme deal in?", "how many open deals do we have?": live data. It is never copied into
 *     the bot; a team bot reads it with tools (`kon:crm/assistant`), with its agent's access, at the moment of
 *     asking, so the answer is exact and nobody reads more than they may.
 *
 * ── PUBLIC BOTS NEVER HAVE TOOLS ───────────────────────────────────────────
 *
 * A visitor on a website is anyone. A public bot answers from its knowledge and nothing else: whatever is
 * taught to it, a stranger can read.
 *
 * ── CHANNEL BOTS ANSWER FOR ANOTHER KON ────────────────────────────────────
 *
 * koe owns WhatsApp, Messenger, Instagram and web chat conversations; a `channel` bot answers them. The two
 * kons never import each other: koe queues a turn on `assistant:channel-turns` and hears the answer on the queue
 * it names (chat.channel.ts). The bot keeps its knowledge, limits and budget here; koe keeps the conversation.
 */

import { asSystem, defineKonSdk, operationsRouter, queue, type AnyOperation, type QueueJob } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";

import "./chat.policy.js";
import { ASSISTANT_CHANNEL_QUEUE, LEGACY_CHANNEL_QUEUE, processChannelTurn } from "./chat.channel.js";
import { MOVE_BATCH, moveToCoreKnowledge } from "./chat.knowledge.js";
import { chatOperations } from "./chat.operations.js";
import { appendResumed, RESUMED_QUEUE } from "./chat.service.js";
import { KON_ID } from "./operations.js";
import manifest from "./kon.json" with { type: "json" };

/** Version and tables come from kon.json, the one place they are written (tests/guards/kon-single-source). */
const konTables = manifest.tables.map((t: string | { name: string }) => (typeof t === "string" ? t : t.name));

export * from "./chat.schema.js";
export { chunkText, moveToCoreKnowledge, passageSize, reindexBot, search, type KnowledgeAi } from "./chat.knowledge.js";
export {
  ASSISTANT_CHANNEL_QUEUE,
  CHAT_CHANNEL_QUEUE,
  CHANNEL_RULES,
  LEGACY_CHANNEL_QUEUE,
  handoffOf,
  processChannelTurn,
  type ChannelReply,
} from "./chat.channel.js";
export { appendResumed, RESUMED_QUEUE, STRANGER_FILTERS, SUMMARIZE_PAST } from "./chat.service.js";

export function createKonAssistant(ctx: KonContext): Hono {
  return operationsRouter(KON_ID, chatOperations(ctx) as AnyOperation[], ctx);
}

/** The queue that moves documents into the core's knowledge, a batch per job. */
export const KNOWLEDGE_MOVE_QUEUE = "knowledge-move";

/** Handles one of this kon's queues: through `ctx.queue` (named in the kon's namespace) when the host has it. */
function handle(ctx: KonContext, name: string, fn: (job: QueueJob<unknown>) => Promise<void>, concurrency: number): void {
  if (ctx.queue) ctx.queue.handle(name, fn, { concurrency });
  else queue.handle(name, fn, { concurrency });
}

async function addJob(ctx: KonContext, name: string, options: { dedupeKey?: string } = {}): Promise<void> {
  const reason = "assistant: move documents into the core's knowledge";
  if (ctx.queue) await ctx.queue.add(name, "move", {}, { reason, ...options });
  else await queue.dispatch(name, "move", {}, { reason, ...options });
}

/** One batch of the move into `ctx.knowledge`; queues the next while documents remain. */
export async function processKnowledgeMove(ctx: KonContext): Promise<void> {
  const knowledge = ctx.knowledge;
  if (!knowledge) return;
  const { more } = await asSystem(() => moveToCoreKnowledge(ctx.db.instance, knowledge, MOVE_BATCH));
  if (more) await addJob(ctx, KNOWLEDGE_MOVE_QUEUE);
}

/**
 * The kon's queue handlers; registered at startup and by the tests.
 *
 *   assistant:channel-turns   a channel turn from another kon (koe); any kon may queue one (`senders`).
 *   chat-channel-turns        kon-chat's name for it: drained for one version. A core older than the rename
 *                             gives that name to kon-chat, and refuses it here: logged, not fatal.
 *   resumed                   a team bot's run continued after a person decided (chat.service.ts).
 *   knowledge-move            documents from before 2.0 into the core's knowledge.
 */
export function registerAssistantQueues(ctx: KonContext): void {
  const turn = (job: QueueJob<unknown>) => processChannelTurn(ctx, job);
  queue.handle(ASSISTANT_CHANNEL_QUEUE, turn, { concurrency: 4, senders: ["*"] });
  try {
    queue.handle(LEGACY_CHANNEL_QUEUE, turn, { concurrency: 4, senders: ["*"] });
  } catch (err) {
    ctx.logger.warn(`Assistant: kon-chat's queue "${LEGACY_CHANNEL_QUEUE}" is not drained here (${(err as Error).message})`);
  }
  handle(ctx, RESUMED_QUEUE, (job) => appendResumed(ctx, job), 2);
  handle(ctx, KNOWLEDGE_MOVE_QUEUE, () => processKnowledgeMove(ctx), 1);
}

/** At startup, on a host with the core's knowledge: one job to move what is not there yet (no-op otherwise). */
export async function startKnowledgeMove(ctx: KonContext): Promise<boolean> {
  if (!ctx.knowledge) return false;
  try {
    const r = await asSystem(() => ctx.db.instance.execute(sql`SELECT 1 FROM chat_documents WHERE knowledge_indexed_at IS NULL LIMIT 1`));
    const rows = Array.isArray(r) ? r : ((r as { rows?: unknown[] })?.rows ?? []);
    if (rows.length === 0) return false;
    await addJob(ctx, KNOWLEDGE_MOVE_QUEUE, { dedupeKey: "assistant-knowledge-move" });
    return true;
  } catch (err) {
    ctx.logger.warn(`Assistant: could not queue the move into the core's knowledge (${(err as Error).message})`);
    return false;
  }
}

export const kon = defineKonSdk({
  id: KON_ID,
  name: "Assistant",
  version: manifest.version,
  description: "The conversational face of the core's agents: team assistants with tools, public website bots with what you teach them, channel bots for koe",
  icon: "MessageCircle",
  mountPath: "/api/assistant",
  operations: (ctx: KonContext) => chatOperations(ctx),

  tables: konTables,

  // Visitors with no account: a wide limit per connection, and the kon's own per-visitor and per-bot ones.
  rateLimits: [{ path: "/public/bots/*", limit: 30, window: 60, message: "Too many messages. Try again in a minute." }],

  admin: {
    category: "tools",
    views: [
      {
        id: "chatbots",
        type: "element",
        title: "Assistants",
        element: "assistant-admin",
        src: "admin/assistant-admin.js",
      },
    ],
  },

  dependencies: { kons: [], core: ["auth"] },

  hooks: {
    onStartup: async (ctx) => {
      registerAssistantQueues(ctx);
      await startKnowledgeMove(ctx);
      ctx.logger.info(ctx.agents ? "✅ Assistant ready" : "⚠️ Assistant mounted, but this host has no agent engine: bots cannot answer");
    },
  },
});

export default kon;
