/**
 * @kitsuden/kon-koe
 * ============================================================================
 *
 * koe (声, "voice"): one inbox for WhatsApp Cloud API, Messenger, Instagram and web chat, built for
 * automation and AI agents first, and for teams that sell and collect over chat.
 *
 * ── HOW IT IS PUT TOGETHER ───────────────────────────────────────────────
 *
 *   in        Meta webhook → signature → stored + queued → koe.inbound.ts (one job per body); a channel
 *             another kon registers (koe.extensions.ts) hands its bodies to the same path
 *   who       koe.states.ts (the state machine: bot, queued, human, snoozed, resolved), applied by
 *             koe.conversations.ts with the row locked; assignment and SLAs there too
 *   out       koe.send.ts: the ONE way out (window, templates, consent, bot silence), then a delivery job
 *   window    koe.window.ts: 24 h, templates, human-agent tag, free entry — computed, never stored
 *   live      koe.realtime.ts (kon:koe:* channels, authorized per conversation) + koe.notify.ts (web push)
 *   media     koe.media.ts (download before URLs expire, voice notes, stickers, quick replies)
 *   bots      koe.bot.ts (flows without AI, or a kon-assistant bot through a queue; relay to people)
 *   rules     koe.automation.ts (events, rule steps, campaigns, sequences, sales and collections, sweep)
 *
 * Every queue handler is idempotent: the Postgres queue delivers at least once.
 */

import { defineKonSdk, queue } from "@kitsuden/kon-sdk";
import type { KonContext, KonDefinition } from "@kitsuden/shared";

import "./koe.policy.js";
import { aiOperations, processBotReply, processBotTurn } from "./koe.bot.js";
import {
  automationOperations,
  hostSchedulesKons,
  koeActionHandlers,
  koeReports,
  processAutomation,
  registerAutomationListeners,
  startSweep,
  sweepTick,
} from "./koe.automation.js";
import { dbOf, KON_ID, QUEUES, setKoeContext } from "./koe.common.js";
import { DOCUMENT_REPLIES, processDocumentReply } from "./koe.documents.js";
import { koeEvents } from "./koe.events.js";
import { channelDefinition, setChannelIngest } from "./koe.extensions.js";
import { setChannelState } from "./koe.channels.js";
import { processWebhook, receiveWebhook } from "./koe.inbound.js";
import { processMedia, mediaOperations } from "./koe.media.js";
import { processNotify } from "./koe.notify.js";
import { inboxOperations, markReadOnChannel } from "./koe.ops.inbox.js";
import { setupOperations } from "./koe.ops.setup.js";
import { webOperations } from "./koe.ops.web.js";
import { quickReplyOperations } from "./koe.quickreplies.js";
import { registerRealtime } from "./koe.realtime.js";
import { deliver } from "./koe.send.js";
import { registry } from "./operations.js";
import manifest from "./kon.json" with { type: "json" };

/** Version and tables come from kon.json, the one place they are written (tests/guards/kon-single-source). */
const konTables = manifest.tables.map((t: string | { name: string }) => (typeof t === "string" ? t : t.name));

export * from "./koe.schema.js";
export { transition, TRANSITIONS, botMaySpeak } from "./koe.states.js";
export { checkWindow, windowOf, POLICIES } from "./koe.window.js";
export { send } from "./koe.send.js";
// The public extension API (koe.extensions.ts): how the Enterprise edition, or anyone, plugs in.
export {
  registerKoeExtension,
  koeExtensions,
  registryId,
  registerKoeChannel,
  registeredChannels,
  channelDefinition,
  receiveChannelEvents,
  reportChannelState,
  KoeChannelError,
  type ChannelState,
  type KoeExtension,
  type KoeChannelDefinition,
  type SendCheck,
  type AccessEvent,
  type AccessKind,
} from "./koe.extensions.js";
export type * from "./channels/types.js";
export type { WindowPolicy } from "./koe.window.js";
export { applyMessage, applyEvent, receiveWebhook, processWebhook } from "./koe.inbound.js";
// A contact's stored file, for other kons (kon-vlkr): announced by `koe:media.ready`.
export { readMedia } from "./koe.media.js";
export { DOCUMENT_REPLIES, type DocumentReply } from "./koe.documents.js";

// How a registered channel's body gets in: stored once per kind and key, then the inbound job.
setChannelIngest(
  (ctx, kind, dedupeKey, payload) => receiveWebhook(dbOf(ctx), kind, `${kind}:${dedupeKey}`, payload),
  (ctx, kind, externalId, state) => setChannelState(ctx, dbOf(ctx), kind, externalId, state)
);

const MODULES = [inboxOperations, setupOperations, mediaOperations, quickReplyOperations, aiOperations, automationOperations, webOperations];

export function koeOperations(ctx: KonContext) {
  setKoeContext(ctx);
  const app = registry();
  for (const add of MODULES) add(app, ctx);
  return app.ops;
}

/** Queue handlers; registered at startup and by the tests. */
export function registerKoeQueues(ctx: KonContext): void {
  setKoeContext(ctx);
  queue.handle(QUEUES.inbound, (job) => processWebhook(ctx, job as never), { concurrency: 4 });
  queue.handle(
    QUEUES.outbound,
    async (job) => {
      if (job.name === "read") {
        const p = job.payload as { conversationId: string; externalId: string };
        return markReadOnChannel(ctx, dbOf(ctx), p.conversationId, p.externalId);
      }
      return deliver(ctx, job as never);
    },
    { concurrency: 8 }
  );
  queue.handle(QUEUES.media, (job) => processMedia(ctx, job as never), { concurrency: 2 });
  queue.handle(QUEUES.bot, (job) => processBotTurn(ctx, job as never), { concurrency: 4 });
  // Opened to kon-assistant, which answers here for channel bots (and to kon-chat, its name before 2.0).
  queue.handle(QUEUES.botReplies, (job) => processBotReply(ctx, job as never), { concurrency: 4, senders: ["kon-assistant", "kon-chat"] });
  queue.handle(QUEUES.notify, (job) => processNotify(ctx, job as never), { concurrency: 4 });
  queue.handle(QUEUES.automation, (job) => processAutomation(ctx, job as never), { concurrency: 2 });
  // A registered channel was deleted: its kon logs the session out. Gone with its kon, nothing to tell.
  queue.handle(
    QUEUES.disconnect,
    async (job) => {
      const { channel } = job.payload as { channel: { id: string; kind: string; externalId: string } };
      await channelDefinition(channel.kind)?.onDisconnect?.(ctx, channel);
    },
    { concurrency: 2 }
  );
  // kon-vlkr's answers about documents contacts sent (koe.documents.ts): only kon-vlkr may queue them.
  queue.handle(DOCUMENT_REPLIES, (job) => processDocumentReply(ctx, job as never), { concurrency: 2, senders: ["kon-vlkr"] });
}

/**
 * What runs because time passed (snoozes, windows, SLAs, inactivity, campaigns, sequences): a core
 * kon schedule, one run per minute across every replica, skipped while the kon is switched off.
 * A schedule and not a worker: nothing is held between passes and nothing stays connected.
 *
 * Neither do webhooks need a worker: Meta POSTs them to `/webhooks/*`, the route stores and queues
 * them in one transaction, and the queue handlers below run in whichever process runs the core's
 * queue (with KITSUDEN_WORKERS=only, the worker process).
 *
 * Written with its own shape so the kon still type-checks against a core without `schedules`.
 */
interface KonSchedule {
  id: string;
  cron: string;
  description: string;
  run(ctx: KonContext, tick: { scheduledAt: Date }): Promise<void>;
}
const schedules: KonSchedule[] = [
  { id: "sweep", cron: "* * * * *", description: "koe sweep: snoozes, windows, SLAs, inactivity, campaigns, sequences", run: sweepTick },
];

export const kon: KonDefinition = defineKonSdk({
  ...{ schedules },
  id: KON_ID,
  name: "koe",
  version: manifest.version,
  description: manifest.description,
  icon: "MessagesSquare",
  mountPath: manifest.mount.path,
  operations: (ctx: KonContext) => koeOperations(ctx),
  tables: konTables,

  // Meta retries webhooks for days: a generous limit, failing open. The web chat widget is anyone's.
  rateLimits: [
    { path: "/webhooks/*", limit: 1200, window: 60 },
    { path: "/public/webchat/*", limit: 60, window: 60, message: "Too many messages. Try again in a minute." },
  ],

  // Groups of tools for agents (`kon:koe/<group>`): a model picks better among ten than among a hundred.
  mcpToolsets: {
    inbox: [
      "list-conversations",
      "count-conversations",
      "get-conversation",
      "list-messages",
      "conversation-window",
      "send-message",
      "handoff-conversation",
      "add-note",
      "list-notes",
      "resolve-conversation",
      "get-contact",
      "list-templates",
      "list-quick-replies",
      "send-quick-reply",
      "copilot-draft-reply",
      "copilot-summarize-conversation",
      "copilot-translate",
    ],
    supervisor: ["list-conversations", "count-conversations", "assign-conversation", "transfer-conversation", "list-members", "list-teams", "conversation-history"],
  },

  events: koeEvents,
  actionHandlers: koeActionHandlers,
  reports: koeReports,
  secretColumns: [
    { table: "koe_channels", column: "access_token" },
    { table: "koe_channels", column: "app_secret" },
    { table: "koe_config", column: "private_secret", idColumn: "key" },
  ],

  admin: {
    category: "tools",
    views: [
      { id: "koe", type: "element", title: "koe", element: "koe-admin", src: "admin/koe-admin.js" },
      // Campaigns, follow-up sequences and bot flows: for supervisors and admins.
      { id: "koe-automation", type: "element", title: "koe automation", element: "koe-automation", src: "admin/koe-automation.js" },
    ],
  },

  dependencies: { kons: [], core: ["auth"] },

  hooks: {
    onStartup: async (ctx) => {
      registerRealtime(ctx);
      registerKoeQueues(ctx);
      // Every process listens (the event is emitted wherever a webhook is processed); the sweep itself
      // is the `koe:sweep` schedule, or this process's interval on a core that does not run schedules.
      registerAutomationListeners(ctx);
      if (!hostSchedulesKons(ctx)) startSweep(ctx);
      ctx.logger.info(ctx.secrets ? "✅ koe ready" : "⚠️ koe mounted without a secrets key: Meta channels cannot be connected (web chat works)");
    },
  },
});

export default kon;

/** The router the manifest names (`mount.router`). */
export function createKonKoe(ctx: KonContext) {
  return kon.createRouter(ctx);
}
