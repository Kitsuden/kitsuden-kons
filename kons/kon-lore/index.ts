/**
 * @kitsuden/kon-lore — worldbuilding data
 * ============================================================================
 *
 * Mount: /api/lore. The router, the OpenAPI and the MCP tools come from the operations in
 * lore.routes.ts. Version, tables and admin views come from kon.json, the one place they are
 * written.
 *
 * What kon-wiki and kon-maps leave to a worldbuilder, as structured data an agent or a frontend
 * can query:
 *
 *   · typed ENTITIES (character, place, faction, item, event), each with its own fields, and
 *     optionally linked to a kon-wiki page and a kon-maps marker;
 *   · typed RELATIONS between them ("child of" / "parent of"), read from either end, and the
 *     graph around an entity up to N hops;
 *   · a TIMELINE on the world's own calendar: months of any length, eras, events with a start,
 *     an optional end and the entities involved.
 *
 * kon-wiki and kon-maps are optional: without them, entities simply have no page or marker.
 * The admin view is for configuration and oversight; daily writing belongs to a frontend or an
 * agent through MCP.
 */

import { defineKonSdk } from "@kitsuden/kon-sdk";
import type { KonContext, KonDefinition } from "@kitsuden/shared";

import manifest from "./kon.json" with { type: "json" };
import { createKonLore, KON_ID, loreOperations } from "./lore.routes.js";

export * from "./lore.engine.js";
export * from "./lore.schema.js";
export { isAdmin, isStaff, LORE, LORE_WORLD, registerLorePolicy } from "./lore.policy.js";
export { createKonLore, KON_ID, loreOperations };

type AdminDeclaration = NonNullable<KonDefinition["admin"]>;

export const kon: KonDefinition = defineKonSdk({
  id: manifest.id,
  name: manifest.name,
  version: manifest.version,
  description: manifest.description,
  icon: manifest.icon,
  mountPath: manifest.mount.path,
  operations: (ctx: KonContext) => loreOperations(ctx),
  tables: manifest.tables.map((t) => t.name),
  // kon.json `admin` is the one list of admin views; the definition copies it.
  admin: {
    category: manifest.admin.category as AdminDeclaration["category"],
    views: manifest.admin.views.map((v) => ({ ...v })) as AdminDeclaration["views"],
  },
  dependencies: { kons: [], core: ["auth"] },
  hooks: {
    onStartup: async (ctx) => {
      ctx.logger.info("📜 Lore ready — entities, relations and a timeline per world");
    },
  },
});

export default kon;
