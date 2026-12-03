/**
 * @kitsuden/kon-vlkr — Bridge to vlkr, the CPU-first document reader
 *
 * Forwards vlkr's contract under /api/vlkr/v1 (read, jobs, SSE events, corrections, recipes,
 * training, analytics, workers) and VLKR Studio under /api/vlkr/studio, adding the server's key,
 * and keeps a local `vlkr_documents` mirror that records who sent each job and links it to Kitsuden
 * records. Replaces kon-vekstudio and kon-ocr-training (their scopes and links carry over in the
 * initial migration).
 *
 * Upstream:  VLKR_URL (default http://vlkr:8015), VLKR_API_KEY (one of the vlkr server's keys)
 * Studio:    window.__vlkr_studio_config = { apiUrl: '/api/vlkr' }
 *
 * Mount: /api/vlkr
 */

import { defineKonSdk } from "@kitsuden/engine";
import type { KonContext, KonDefinition } from "@kitsuden/shared";
import type { Hono } from "hono";

import manifest from "./kon.json" with { type: "json" };
import { KON_ID } from "./src/operations";
import { createVlkrRouter, proxyVlkr, vlkrOperations } from "./src/routes";

/** Version and tables come from kon.json, the one place they are written (tests/guards/kon-single-source). */
const konTables = manifest.tables.map((t: string | { name: string }) => (typeof t === "string" ? t : t.name));

export { vlkrDocuments } from "./src/schema";
export type { VlkrDocument, NewVlkrDocument } from "./src/schema";

export function createKonVlkr(ctx: KonContext): Hono {
  return createVlkrRouter(ctx);
}

export const kon: KonDefinition = defineKonSdk({
  id: KON_ID,
  name: manifest.name,
  version: manifest.version,
  description:
    "Documents and OCR through vlkr: send documents, review and retrain in VLKR Studio, follow results live and link each job to Kitsuden records",
  icon: "ScanText",
  mountPath: "/api/vlkr",

  operations: (ctx: KonContext) => vlkrOperations(ctx),
  legacyRoutes: (ctx: KonContext) => proxyVlkr(ctx),

  hooks: {
    onStartup: async (ctx) => {
      ctx.logger.info("vlkr kon initialized", {
        vlkr: process.env.VLKR_URL ?? "http://vlkr:8015",
        key_present: Boolean(process.env.VLKR_API_KEY),
      });
      if (!(await ctx.db.tableExists("vlkr_documents"))) {
        ctx.logger.warn("Table 'vlkr_documents' not found. Run migrations!");
      }
    },
  },

  admin: {
    category: "content",
    // kon.json `admin.views` is the one list of admin views; the definition copies it.
    views: manifest.admin.views.map((v) => ({
      id: v.id,
      type: v.type as "grid",
      title: v.title,
      table: v.table,
    })),
  },

  tables: konTables,

  dependencies: {
    kons: [],
    core: ["auth"],
  },
});

export { createVlkrRouter, proxyVlkr, vlkrOperations, safeSubpath, vlkrBase } from "./src/routes";
export { registerVlkrPolicy, ownsOrOperates } from "./src/policy";
export { createKonVlkr as default };
