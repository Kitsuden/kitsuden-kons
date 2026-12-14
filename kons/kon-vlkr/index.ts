/**
 * @kitsuden/kon-vlkr — Bridge to vlkr, the CPU-first document reader
 *
 * Forwards vlkr's contract under /api/vlkr/v1 (read, jobs, SSE events, corrections, recipes,
 * training, analytics, workers) and VLKR Studio under /api/vlkr/studio, adding the server's key,
 * and keeps a local `vlkr_documents` mirror that records who sent each job and links it to Kitsuden
 * records. Replaces kon-vekstudio and kon-ocr-training (their scopes and links carry over in the
 * initial migration).
 *
 * Connection: set in the admin panel (src/connection.ts): vlkr's address and key, the latter sealed
 *             with the installation's secrets key. VLKR_URL / VLKR_API_KEY remain as a fallback.
 * Results:    the kon follows its own jobs (delayed `vlkr:sync` jobs): no webhook needed. The webhook
 *             is an option; the kon makes its secret itself and sends it with each job.
 * Studio:     window.__vlkr_studio_config = { apiUrl: '/api/vlkr' }
 *
 * Results come back into the `vlkr:sync` job (src/sync.ts),
 * which emits `vlkr:document.*`, applies each document to its destinations (src/destinations.ts) and
 * answers the koe contact who sent it (src/intake.ts). Rule steps: src/automation.ts.
 *
 * Mount: /api/vlkr
 */

import { defineKonSdk, queue } from "@kitsuden/kon-sdk";
import type { KonContext, KonDefinition } from "@kitsuden/shared";
import type { Hono } from "hono";

import manifest from "./kon.json" with { type: "json" };
import { KON_ID } from "./src/operations";
import { vlkrActionHandlers } from "./src/automation";
import { vlkrEvents } from "./src/events";
import { connectionOf } from "./src/connection";
import { registerVlkrReader } from "./vlkr.bridge";
import { createVlkrRouter, proxyVlkr, vlkrOperations } from "./src/routes";
import { processSubmit, QUEUE_SUBMIT } from "./src/submit";
import { processSync, QUEUE_SYNC, resyncTick } from "./src/sync";

/** Version and tables come from kon.json, the one place they are written (tests/guards/kon-single-source). */
const konTables = manifest.tables.map((t: string | { name: string }) => (typeof t === "string" ? t : t.name));

export { vlkrDocuments, vlkrDestinations } from "./src/schema";
export type { VlkrDocument, NewVlkrDocument, VlkrDestination } from "./src/schema";
// For other kons' code: send a document without HTTP, and bring one up to date.
export { submitDocument, type SubmitDocumentInput } from "./src/submit";
// The resolved connection (address, key, job options), for other kons that call vlkr (kon-ingest).
export { connectionOf, type VlkrConnection } from "./src/connection";
export { syncJob } from "./src/sync";

/** Queue handlers; registered at startup and by the tests. */
export function registerVlkrQueues(ctx: KonContext): void {
  queue.handle(QUEUE_SYNC, (job) => processSync(ctx, job as never), { concurrency: 3 });
  queue.handle(QUEUE_SUBMIT, (job) => processSubmit(ctx, job as never), {
    concurrency: 2,
    // kon-koe may hand files over; rules reach it through core:enqueue.
    senders: ["kon-koe"],
    rules: {
      label: "Read a koe file with vlkr",
      description: "Job `koe-media`: sends a file a koe contact sent to vlkr (once per file). The step kon-vlkr:read-media does the same and also answers the contact.",
      payload: { mediaId: "koe media id", conversationId: "koe conversation id", contactId: "koe contact id (optional)", documentType: "vlkr recipe (optional)" },
    },
  });
}

/**
 * The `resync` schedule: documents a lost webhook left pending, and documents waiting for a
 * correction. Written with its own shape so the kon still type-checks against a core without
 * `schedules`.
 */
interface KonSchedule {
  id: string;
  cron: string;
  description: string;
  run(ctx: KonContext, tick: { scheduledAt: Date }): Promise<void>;
}
const schedules: KonSchedule[] = [
  { id: "resync", cron: "*/5 * * * *", description: "vlkr resync: documents still pending after 2 minutes, and documents waiting for a correction", run: resyncTick },
];

export function createKonVlkr(ctx: KonContext): Hono {
  return createVlkrRouter(ctx);
}

export const kon: KonDefinition = defineKonSdk({
  ...{ schedules },
  id: KON_ID,
  name: manifest.name,
  version: manifest.version,
  description:
    "Documents and OCR through vlkr: send documents, review and retrain in VLKR Studio, follow results live and link each job to Kitsuden records",
  icon: "ScanText",
  mountPath: "/api/vlkr",

  operations: (ctx: KonContext) => vlkrOperations(ctx),
  legacyRoutes: (ctx: KonContext) => proxyVlkr(ctx),

  events: vlkrEvents,
  actionHandlers: vlkrActionHandlers(),

  // vlkr retries a webhook 3 times; a generous limit.
  rateLimits: [
    { path: "/webhook", limit: 600, window: 60 },
    { path: "/connection/check", limit: 6, window: 60, failClosed: true },
  ],
  // Sealed with the installation's secrets key: a rotation re-encrypts them.
  secretColumns: [
    { table: "vlkr_settings", column: "api_secret" },
    { table: "vlkr_settings", column: "webhook_secret" },
  ],

  hooks: {
    onStartup: async (ctx) => {
      registerVlkrQueues(ctx);
      registerVlkrReader(ctx);
      const conn = await connectionOf(ctx);
      // Where each value comes from, never the values.
      ctx.logger.info("vlkr kon initialized", { url: conn.source.url, key: conn.source.key, webhook: conn.source.webhook, retention_days: conn.retentionDays });
      if (!(await ctx.db.tableExists("vlkr_documents"))) {
        ctx.logger.warn("Table 'vlkr_documents' not found. Run migrations!");
      }
    },
  },

  admin: {
    category: "content",
    // kon.json `admin.views` is the one list of admin views; the definition copies it.
    views: manifest.admin.views.map((view) =>
      view.type === "element"
        ? { id: view.id, type: "element" as const, title: view.title, element: view.element!, src: view.src! }
        : { id: view.id, type: "grid" as const, title: view.title, table: view.table! }
    ),
  },

  tables: konTables,

  dependencies: {
    kons: [],
    core: ["auth"],
  },
});

export { createVlkrRouter, proxyVlkr, vlkrOperations, safeSubpath } from "./src/routes";
export { registerVlkrPolicy, ownsOrOperates } from "./src/policy";
export { createKonVlkr as default };
