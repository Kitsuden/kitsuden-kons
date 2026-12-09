/**
 * @kitsuden/kon-office — Office
 *
 * Mount: /api/office. An optional view of the core's agents: each one drawn at a desk, with
 * what it is doing now, what waits for approval and how its last runs went.
 *
 *   core ──agents:activity (ids, statuses)──▶ browser (the viewer's own session)
 *                                              │
 *                                              ├──▶ /api/v1/agents, /api/v1/traces (admins)
 *                                              ├──▶ /api/approvals/proposals (admins, editors)
 *                                              └──▶ /api/agile/... queued work (if kon-agile)
 *   this kon ──▶ /api/office/desks: where each agent sits and how it is drawn, nothing else
 *
 * Oversight, not a work screen: the view only watches. Everything it shows is what the person
 * looking may already read over REST. Version and tables come from kon.json.
 */

import { defineKonSdk } from "@kitsuden/kon-sdk";
import type { KonContext, KonDefinition } from "@kitsuden/shared";

import manifest from "./kon.json" with { type: "json" };
import { createOfficeRouter, officeOperations } from "./office.routes";

export * from "./office.schema";
export { registerOfficePolicy, isStaff } from "./office.policy";
export { createOfficeRouter, officeOperations };

export const kon: KonDefinition = defineKonSdk({
  id: manifest.id,
  name: manifest.name,
  version: manifest.version,
  description: manifest.description,
  icon: manifest.icon,
  mountPath: manifest.mount.path,
  operations: (ctx: KonContext) => officeOperations(ctx),
  tables: manifest.tables.map((t) => t.name),
  admin: {
    category: "tools",
    views: manifest.admin.views.map((view) => ({
      id: view.id,
      type: "element" as const,
      title: view.title,
      element: view.element,
      src: view.src,
    })),
  },
  dependencies: { kons: [], core: ["auth"] },
});

export default kon;
