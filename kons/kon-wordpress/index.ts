/**
 * @kitsuden/kon-wordpress — bring a WordPress site into Kitsuden
 *
 * Mount: /api/wordpress. One operation today: `import-site` reads the file WordPress exports
 * (WXR) and writes its posts into kon-blog. It is a kon of its own so that a site that never came
 * from WordPress does not carry it: install it for the move, remove it afterwards.
 *
 * It writes kon-blog's tables (wordpress.blog.ts says why and which columns) and owns none.
 * Version comes from kon.json, the one place it is written.
 */

import { defineKonSdk, operationsRouter } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import type { Hono } from "hono";

import manifest from "./kon.json" with { type: "json" };
import { wordpressOperations } from "./wordpress.import";
import "./wordpress.policy";

export { registerWordpressPolicy } from "./wordpress.policy";
export { wordpressOperations, WXR_MAX_BYTES } from "./wordpress.import";
export { parseWxr, WxrError } from "./wordpress.wxr";
export { htmlToMarkdown, wordpressToBlocks } from "./wordpress.blocks";

export function createWordpressRouter(ctx: KonContext): Hono {
  return operationsRouter(manifest.id, wordpressOperations(ctx), ctx);
}

export const kon = defineKonSdk({
  id: manifest.id,
  name: manifest.name,
  version: manifest.version,
  description: manifest.description,
  icon: manifest.icon,
  mountPath: manifest.mount.path,
  operations: (ctx: KonContext) => wordpressOperations(ctx),
  tables: [],
  // One import at a time is the normal case; a loop of them is refused.
  rateLimits: [{ path: "/import", limit: 10, window: 60, failClosed: true }],
  dependencies: { kons: ["kon-blog"], core: ["auth"] },
  hooks: {
    onStartup: async (ctx) => {
      ctx.logger.info("✅ kon-wordpress ready: POST /api/wordpress/import");
    },
  },
});

export default kon;
