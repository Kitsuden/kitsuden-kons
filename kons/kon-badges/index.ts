/**
 * @kitsuden/kon-badges — badges any kon can award
 * ============================================================================
 *
 * Mount: /api/badges. A catalog of badges and who earned them. A badge is earned by hand (an
 * administrator, or an agent with the `kon:badges:award-badge` scope such as a Discord bot) or by
 * a RULE: an event of another kon, with the payload values it must carry. kon-academy-lms shares
 * its module, course, quiz and certificate events; any kon that wants badges emits an event with
 * a `userId` and lists kon-badges in its kon.json `events.subscribers`.
 *
 * Version, tables and admin views come from kon.json, the one place they are written.
 */

import { defineKonSdk } from "@kitsuden/engine";
import type { KonContext, KonDefinition } from "@kitsuden/shared";

import manifest from "./kon.json" with { type: "json" };
import { badgesOperations, listenToRules } from "./badges.routes.js";

export * from "./badges.engine.js";
export * from "./badges.schema.js";
export { BADGES, isBadgesAdmin, registerBadgesPolicy } from "./badges.policy.js";
export { applyRules, BADGE_EVENTS, badgesOperations, createKonBadges, ERASURE_EVENTS, eraseFor, KON_ID, listenTo, listenToRules } from "./badges.routes.js";

type AdminDeclaration = NonNullable<KonDefinition["admin"]>;

export const kon: KonDefinition = defineKonSdk({
  id: manifest.id,
  name: manifest.name,
  version: manifest.version,
  description: manifest.description,
  icon: manifest.icon,
  mountPath: manifest.mount.path,
  operations: (ctx: KonContext) => badgesOperations(ctx),
  tables: manifest.tables.map((t) => t.name),
  admin: {
    category: manifest.admin.category as AdminDeclaration["category"],
    views: manifest.admin.views.map((v) => ({ ...v })) as AdminDeclaration["views"],
  },
  dependencies: { kons: [], core: ["auth"] },
  hooks: {
    onStartup: async (ctx) => {
      await listenToRules(ctx);
      ctx.logger.info("🏅 Badges ready — listening to the events their rules name");
    },
  },
});

export default kon;
