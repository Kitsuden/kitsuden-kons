/**
 * The kons' kon.json `http` and `events`, through the core's own code
 * ============================================================================
 *
 * Until 2026-12-07 the core held these rules for the kons of this repository. Now each kon
 * declares them, and this runs every kon.json through the same functions the core's loader uses
 * (`registerKonHttp`, `adminGate`, `setKonEventSharing`), to check that the declarations validate
 * and still decide what the core's lists decided:
 *
 *   - writes to the blog, games, streamers and esports pro matches: staff; reads stay open;
 *   - the blog's `/source` (any table's row): staff, and `blog:*` does not open it;
 *   - the CRM: staff, except `/public` (website forms);
 *   - directory and booking: any session; anonymous 401;
 *   - DMS file upload and download: admin;
 *   - academy, dms, koe and vlkr keep their own body limit;
 *   - the events the core used to grant reach the same listeners, and no others.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";

import { hasOwnLimit } from "../../.kitsuden/apps/api/src/lib/body-limit";
import * as eventAccess from "../../.kitsuden/apps/api/src/lib/kon-event-access";
import {
  mayListenToKonEvent,
  setKonEventSharing,
} from "../../.kitsuden/apps/api/src/lib/kon-event-access";
import { konHttpProblem, registerKonHttp } from "../../.kitsuden/apps/api/src/lib/kon-http";
import { adminGate, ADMIN_ONLY_ROUTES } from "../../.kitsuden/apps/api/src/middleware/auth-guard";

const KONS = join(__dirname, "..", "..", "kons");
const manifests = readdirSync(KONS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => {
    try {
      return JSON.parse(readFileSync(join(KONS, e.name, "kon.json"), "utf8")) as {
        id: string;
        mount?: { path?: string; formerPaths?: string[] };
        http?: unknown;
        events?: { public?: string[]; subscribers?: Record<string, string[]>; namespaces?: string[] };
      };
    } catch {
      return null;
    }
  })
  .filter((m) => m !== null);

beforeAll(() => {
  // The event namespaces the kons claim (`events.namespaces`: kon-ecommerce `shop`, kon-payments
  // `payment`), as the core's loader registers them. A core from before 2026-12-21 has no
  // setKonEventNamespaceClaims: it held those names itself.
  (
    eventAccess as {
      setKonEventNamespaceClaims?: (claims: Map<string, string[]>, installed: string[]) => unknown;
    }
  ).setKonEventNamespaceClaims?.(
    new Map(manifests.filter((m) => m.events?.namespaces).map((m) => [m.id, m.events!.namespaces!])),
    manifests.map((m) => m.id)
  );
  for (const m of manifests) {
    if (m.http && m.mount?.path) {
      registerKonHttp(m.id, [m.mount.path, ...(m.mount.formerPaths ?? [])], m.http);
    }
    if (m.events) setKonEventSharing(m.id, m.events);
  }
});

type Role = "admin" | "editor" | "user" | null;

async function status(role: Role, method: string, path: string, scopes?: string[]) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    if (scopes) {
      (c as any).set("agent", { scopes });
      (c as any).set("user", { id: "ag", role: "agent", scopes });
    } else if (role) (c as any).set("user", { id: "u1", role });
    await next();
  });
  a.use("*", adminGate(ADMIN_ONLY_ROUTES));
  a.all("*", (c) => c.text("inside"));
  return (await a.request(path, { method })).status;
}

describe("every kon.json http validates in the core", () => {
  it.each(manifests.filter((m) => m.http).map((m) => [m.id, m.http]))("%s", (id, http) => {
    expect(konHttpProblem(id as string, http)).toBeNull();
  });
});

describe("the gates decide what the core's list decided", () => {
  it("content writes: staff; reads: open", async () => {
    for (const path of ["/api/blog", "/api/games/x", "/api/streamers/1", "/api/esports/pro-matches"]) {
      expect(await status(null, "POST", path)).toBe(401);
      expect(await status("user", "POST", path)).toBe(403);
      expect(await status("editor", "POST", path)).toBe(200);
    }
    expect(await status(null, "GET", "/api/blog")).toBe(200);
    expect(await status(null, "GET", "/api/esports/tournaments")).toBe(200);
    expect(await status("user", "POST", "/api/esports/tournaments")).toBe(200);
  });

  it("the blog's source: staff, and the whole-kon scope does not open it", async () => {
    expect(await status("user", "GET", "/api/blog/source/1")).toBe(403);
    expect(await status("editor", "GET", "/api/blog/source/1")).toBe(200);
    expect(await status(null, "GET", "/api/blog/source/1", ["blog:*"])).not.toBe(200);
  });

  it("games editorial layer: content:edit opens it, not the rest of games", async () => {
    const editorial = "/api/games/g/blocks/b1/editorial";
    expect(await status(null, "PATCH", editorial, ["content:edit"])).toBe(200);
    expect(await status(null, "PUT", "/api/games/g/blocks/order", ["content:edit"])).toBe(200);
    expect(await status(null, "DELETE", "/api/games/g", ["content:edit"])).not.toBe(200);
  });

  it("cardsim catalog and autobattler import: staff", async () => {
    expect(await status("user", "PUT", "/api/cardsim/games")).toBe(403);
    expect(await status("user", "POST", "/api/cardsim/games/pokemon/cards")).toBe(403);
    expect(await status("user", "POST", "/api/cardsim/decks")).toBe(200);
    expect(await status("user", "POST", "/api/autobattler/sets/import")).toBe(403);
  });

  it("the CRM: staff, except its public forms", async () => {
    expect(await status("user", "GET", "/api/crm/contacts")).toBe(403);
    expect(await status("editor", "GET", "/api/crm/contacts")).toBe(200);
    expect(await status(null, "POST", "/api/crm/public/forms/x")).toBe(200);
    expect(await status(null, "GET", "/api/crm/publicity")).toBe(401);
  });

  it("directory and booking: any session", async () => {
    for (const path of ["/api/directory/employees", "/api/booking/rooms"]) {
      expect(await status(null, "GET", path)).toBe(401);
      expect(await status("user", "GET", path)).toBe(200);
    }
  });

  it("DMS files: admin only; the rest of DMS decides itself", async () => {
    expect(await status("editor", "POST", "/api/dms/versions/v1/files")).toBe(403);
    expect(await status("editor", "GET", "/api/dms/files/f1/download")).toBe(403);
    expect(await status("admin", "GET", "/api/dms/files/f1/download")).toBe(200);
    expect(await status("user", "GET", "/api/dms/documents")).toBe(200);
  });

  it("dms, koe and vlkr keep their own body limit; the academy no longer does", () => {
    // academy-lms 1.3.0 stopped asking for it: none of its /media routes takes an upload.
    expect(hasOwnLimit("/api/academy/media/upload")).toBe(false);
    expect(hasOwnLimit("/api/dms/versions/v1/files")).toBe(true);
    expect(hasOwnLimit("/api/koe/media")).toBe(true);
    expect(hasOwnLimit("/api/vlkr/documents")).toBe(true);
    expect(hasOwnLimit("/api/academy/courses")).toBe(false);
  });
});

describe("the events the core used to grant", () => {
  it("reach the same listeners", () => {
    expect(mayListenToKonEvent("kon-newsletter", "blog:post:published")).toBe(true);
    expect(mayListenToKonEvent("kon-dc", "blog:post:published")).toBe(true);
    expect(mayListenToKonEvent("kon-crm", "shop:order.paid")).toBe(true);
    expect(mayListenToKonEvent("kon-crm", "payment:payment.succeeded")).toBe(true);
    expect(mayListenToKonEvent("kon-crm", "newsletter:member.subscribed")).toBe(true);
    expect(mayListenToKonEvent("kon-ecommerce", "payment:payment.refunded")).toBe(true);
    expect(mayListenToKonEvent("kon-ecommerce", "crm:quote.accepted")).toBe(true);
    expect(mayListenToKonEvent("kon-members", "payment:subscription.renewed")).toBe(true);
    expect(mayListenToKonEvent("kon-newsletter", "crm:address.suppressed")).toBe(true);
  });

  it("and no others", () => {
    expect(mayListenToKonEvent("kon-dc", "shop:order.paid")).toBe(false);
    expect(mayListenToKonEvent("kon-members", "shop:order.paid")).toBe(false);
    expect(mayListenToKonEvent("kon-dc", "payment:payment.succeeded")).toBe(false);
    expect(mayListenToKonEvent("kon-dc", "crm:quote.accepted")).toBe(false);
  });
});
