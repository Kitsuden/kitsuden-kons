/**
 * What the kons ask of the core's HTTP layer, and the subscriptions they open
 * ============================================================================
 *
 * Until 2026-12-07 the core named these kons in its own lists. Now each kon declares them, so a
 * kon.json edited by mistake would silently drop a gate:
 *
 *   - `http.gates`: the role gates of blog, games, streamers, esports, cardsim, autobattler, crm,
 *     directory, booking and dms (`ADMIN_ONLY_ROUTES` in the core's auth-guard.ts). Behind them:
 *     the 2026-10-12 audit (any account could rewrite the blog, games or streamers), the
 *     2026-10-15 security round (the CRM has no per-organization isolation; DMS files go to the
 *     public store), and the owner's 2026-10-25 decision (booking and directory: any session).
 *   - `http.ownBodyLimit`: dms, koe and vlkr apply their own body limit. academy dropped it in
 *     1.3.0: its /media routes take small JSON, so the API-wide limit applies.
 *   - kon-members' sign-in link and its 5-per-hour limit are gone (2.0.0, owner 2026-12-16: the
 *     reader is a core account); the core's own magic link keeps that limit.
 *   - `events`: what the core's `DEFAULT_PUBLIC_EVENTS` and `LEGACY_EVENT_GRANTS` granted.
 *
 * Changing one of these is a security decision: change this table in the same commit, and say why.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const KONS = join(__dirname, "..", "..", "kons");
const manifest = (kon: string) =>
  JSON.parse(readFileSync(join(KONS, kon, "kon.json"), "utf8")) as Record<string, unknown>;

const WRITE = ["POST", "PUT", "PATCH", "DELETE"];

const GATES: Record<string, unknown[]> = {
  "kon-blog": [
    { path: "/source", role: "staff", withoutKonScope: true },
    { path: "/", methods: WRITE, role: "staff" },
  ],
  "kon-games": [
    {
      path: "/",
      methods: ["PATCH"],
      pattern: "^/[^/]+/blocks/[^/]+/editorial/?$",
      role: "staff",
      agentScope: "content:edit",
    },
    {
      path: "/",
      methods: ["PUT"],
      pattern: "^/[^/]+/blocks/order/?$",
      role: "staff",
      agentScope: "content:edit",
    },
    { path: "/", methods: WRITE, role: "staff" },
  ],
  "kon-streamers": [{ path: "/", methods: WRITE, role: "staff" }],
  "kon-esports": [{ path: "/pro-matches", methods: WRITE, role: "staff" }],
  "kon-cardsim": [
    {
      path: "/games",
      methods: WRITE,
      pattern: "^/games(/[^/]+/(cards|sync-catalog))?/?$",
      role: "staff",
    },
  ],
  "kon-autobattler": [{ path: "/sets/import", role: "staff" }],
  "kon-crm": [{ path: "/", role: "staff", pattern: "^/(?!public(/|$))" }],
  "kon-directory": [{ path: "/", role: "session" }],
  "kon-booking": [{ path: "/", role: "session" }],
  "kon-dms": [{ path: "/", pattern: "^/(versions/[^/]+/files|files/[^/]+/download)/?$" }],
};

const OWN_BODY_LIMIT: Record<string, string[]> = {
  "kon-dms": ["/"],
  "kon-koe": ["/media"],
  "kon-vlkr": ["/"],
};

const EVENTS: Record<string, unknown> = {
  "kon-blog": {
    public: ["blog:post:published"],
    // «Send me a test» in the editor (kon-blog 2.4.0): one copy to the asker, only kon-newsletter hears it.
    subscribers: { "kon-newsletter": ["blog:post.email-test"] },
  },
  "kon-payments": {
    // `payment:` is not its short id: it claims it (the core held the claim until 2026-12-21).
    namespaces: ["payment"],
    subscribers: {
      "kon-crm": ["payment:payment.succeeded", "payment:payment.refunded"],
      "kon-ecommerce": ["payment:payment.succeeded", "payment:payment.refunded"],
      "kon-members": ["payment:subscription.*", "payment:payment.failed", "payment:payment.refunded"],
    },
  },
  "kon-ecommerce": { namespaces: ["shop"], subscribers: { "kon-crm": ["shop:order.paid"] } },
  "kon-newsletter": {
    subscribers: {
      "kon-crm": [
        "newsletter:member.subscribed",
        "newsletter:address.suppressed",
        "newsletter:address.unsuppressed",
      ],
      // The reader's newsletter flag in kon-members follows: an unsubscribe from an email, a
      // confirmed form, a form subscriber who made an account (kon-members 2.0.0).
      "kon-members": ["newsletter:member.subscribed", "newsletter:member.linked", "newsletter:member.unsubscribed"],
    },
  },
  "kon-members": { subscribers: { "kon-newsletter": ["members:newsletter.*"] } },
  "kon-crm": {
    subscribers: {
      "kon-ecommerce": ["crm:quote.accepted"],
      "kon-newsletter": ["crm:address.suppressed", "crm:address.unsuppressed"],
    },
  },
};

describe("kon.json http: the gates the core used to hold", () => {
  it.each(Object.entries(GATES))("%s keeps its gates", (kon, gates) => {
    expect((manifest(kon).http as { gates?: unknown })?.gates).toEqual(gates);
  });

  it.each(Object.entries(OWN_BODY_LIMIT))("%s declares its own body limit", (kon, paths) => {
    expect((manifest(kon).http as { ownBodyLimit?: unknown })?.ownBodyLimit).toEqual(paths);
  });

  it("kon-academy-lms keeps the API-wide body limit: its /media routes upload nothing", () => {
    expect((manifest("kon-academy-lms").http as { ownBodyLimit?: unknown })?.ownBodyLimit).toBeUndefined();
  });

  it("kon-members has no sign-in link of its own since 2.0.0: the core's magic link is the only one", () => {
    const index = readFileSync(join(KONS, "kon-members", "index.ts"), "utf8");
    const routes = readFileSync(join(KONS, "kon-members", "members.routes.ts"), "utf8");
    expect(index).not.toMatch(/path: "\/signin"/);
    expect(routes).not.toMatch(/"\/signin/);
  });
});

describe("kon.json events: the subscriptions the core used to grant", () => {
  it.each(Object.entries(EVENTS))("%s opens its events", (kon, events) => {
    expect(manifest(kon).events).toEqual(events);
  });
});
