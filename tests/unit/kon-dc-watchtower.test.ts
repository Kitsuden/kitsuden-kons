/**
 * kon-dc — Watchtower (dc.health.ts): the live gateway state, a log of problems per server with
 * their cause, the bot's permissions per channel, each feed's state, and the one summary KTG Bot's
 * page reads. Real Postgres (PGlite) with row security, a fake Discord that fails on demand, fake
 * feeds and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { z } from "@kitsuden/engine/zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { INTENTS, Snowflake } from "../../kons/kon-dc/dc.contract";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { classify, permissionsIn, shardOf } from "../../kons/kon-dc/dc.health";
import { defineDcModule, registerDcModule, StepError } from "../../kons/kon-dc/dc.modules";
import { registerDcExtension } from "../../kons/kon-dc";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import { DiscordApiError, type DiscordRest, type DiscordSettings } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 120_000 });

const GUILD = "181818181818181818";
const CH_OK = "222222222222222201";
const CH_DENIED = "222222222222222202";
const CH_GONE = "222222222222222299";
const VOICE = "222222222222222203";
const BOT = "999999999999999999";
const BOT_ROLE = "333333333333333301";
const ROLE_LOW = "333333333333333302";
const ROLE_HIGH = "333333333333333309";
const MEMBER = "444444444444444444";
const WORKER = { agent: ["kon:dc:report-gateway-state"] };
const FEED_URL = "https://example.test/feed.xml";

const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const EMBED = 1n << 14n;
const MANAGE_ROLES = 1n << 28n;

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: BOT,
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

/** Calls the fake Discord fails, by method name. */
const failing = new Map<string, () => Error>();
const missingPermissions = (channelId: string) => () =>
  new DiscordApiError(403, `/channels/${channelId}/messages`, JSON.stringify({ code: 50013, message: "Missing Permissions" }));

const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      const fail = failing.get(fn);
      if (fail) throw fail();
      if (fn === "sendMessage") return { id: "900000000000000001" };
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getMember") return { roles: [BOT_ROLE], nick: null };
      if (fn === "listRoles") {
        return [
          { id: GUILD, name: "@everyone", permissions: String(VIEW | SEND | EMBED), position: 0, managed: false },
          { id: BOT_ROLE, name: "Kitsune", permissions: String(MANAGE_ROLES), position: 5, managed: false },
          { id: ROLE_LOW, name: "Member", permissions: "0", position: 2, managed: false },
          { id: ROLE_HIGH, name: "Admin", permissions: "0", position: 9, managed: false },
        ];
      }
      if (fn === "listChannels") {
        return [
          { id: CH_OK, name: "general", type: 0, parentId: null, position: 0, overwrites: [] },
          // @everyone may not write here, and the bot's role was not allowed either.
          { id: CH_DENIED, name: "announcements", type: 0, parentId: null, position: 1, overwrites: [{ id: GUILD, type: 0, allow: "0", deny: String(SEND) }] },
          { id: VOICE, name: "Lounge", type: 2, parentId: null, position: 2, overwrites: [] },
        ];
      }
      return undefined;
    };
  },
});

/** A probe module: a command and an event handler that say something in its channel. */
const probe = defineDcModule({
  id: "wt-probe",
  name: "Watchtower probe",
  description: "Test module",
  config: z.object({ channelId: Snowflake, roleId: Snowflake.optional(), otherChannelId: Snowflake.optional(), refuse: z.boolean().default(false) }).strict(),
  intents: INTENTS.GUILD_MESSAGES,
  events: ["MESSAGE_CREATE"],
  commands: () => [{ name: "probe", description: "Says something", type: 1 }],
  async onCommand(_i, config, rt) {
    if (config.refuse) throw new StepError("You cannot afford that.");
    await rt.rest.sendMessage(config.channelId, "probe");
    return { content: "ok" };
  },
  async onEvent(event, config, rt) {
    if (event.type !== "MESSAGE_CREATE" || event.isBot) return;
    await rt.rest.sendMessage(config.channelId, "seen");
  },
});
registerDcModule(probe as never);

const pages = new Map<string, string>();
let client: PGlite;
let engine: DcEngine;
let clockOffsetMs = 0;
let request: ReturnType<typeof requestAs>;
let app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> };

const rss = (ids: string[]) => `<?xml version="1.0"?><rss><channel><title>x</title>${ids.map((id) => `<item><guid>${id}</guid><title>${id}</title><link>https://example.test/${id}</link></item>`).join("")}</channel></rss>`;

async function settle() {
  await engine.idle();
  await new Promise((r) => setTimeout(r, 30));
  await engine.idle();
}

function signed(body: unknown) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  return app.request("/interactions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-signature-ed25519": sign(null, Buffer.from(ts + raw), keys.privateKey).toString("hex"), "x-signature-timestamp": ts },
    body: raw,
  });
}

const probeCommand = () =>
  signed({ type: 2, id: "1", token: "interaction-token", guild_id: GUILD, channel_id: CH_OK, member: { user: { id: MEMBER, username: "ana" }, roles: [] }, data: { name: "probe" } });

async function enable(moduleId: string, config: Record<string, unknown>, enabled = true) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

const json = async (r: Response | Promise<Response>) => {
  const res = await r;
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const openProblems = async (area?: string) => (await json(request("staff", "GET", `/guilds/${GUILD}/problems${area ? `?area=${area}` : ""}`))).docs as Array<Record<string, any>>;
const watchtower = () => json(request("staff", "GET", `/guilds/${GUILD}/watchtower`));

function stateReport(over: Record<string, unknown> = {}, shard: Record<string, unknown> = {}) {
  return {
    contract: 1,
    workerId: "go-host-1",
    kind: "go",
    version: "0.4.0",
    shardCount: 1,
    shards: [{ id: 0, status: "ready", latencyMs: 42, reconnects: 1, guilds: 3, problem: null, ...shard }],
    forwarded: 120,
    dropped: 0,
    pending: 2,
    lastBatchOkAt: new Date(Date.now() + clockOffsetMs).toISOString(),
    ...over,
  };
}

beforeAll(async () => {
  client = await migratedBase("kon-dc", [
    "0000_initial.sql",
    "0001_rewards_and_schedules.sql",
    "0002_global_profiles.sql",
    "0003_item_catalog.sql",
    "0004_voice.sql",
    "0005_activity.sql",
    "0006_characters.sql",
    "0007_message_cache.sql",
    "0008_guild_locale.sql",
    "0009_guild_plans.sql",
    "0012_furniture.sql",
    "0013_watchtower.sql",
  ]);
  const db = await dropToAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never });
  const mounted = host.mount(
    createDcRouter(ctx, {
      settings: () => settings,
      rest: () => fakeRest,
      directAnswerMs: 2000,
      panelDebounceMs: 20,
      scheduleTickMs: 0,
      renderPng: null,
      twitch: null,
      fetchText: async (url) => {
        const text = pages.get(url);
        return { status: text ? 200 : 404, text: text ?? "", contentType: "application/xml" };
      },
      web: { kick: null, bridge: null, search: null, youtube: null },
      now: () => new Date(Date.now() + clockOffsetMs),
      onEngine: (e) => {
        engine = e;
      },
    })
  );
  mounted.onError((err) =>
    err instanceof AppError ? Response.json({ error: err.message, details: err.details }, { status: err.status }) : Response.json({ error: String(err) }, { status: 500 })
  );
  app = mounted;
  request = requestAs(mounted);
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Watchtower" })).status).toBe(200);
  await enable("wt-probe", { channelId: CH_OK });
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  failing.clear();
});

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────

describe("Watchtower: causes and permissions, without a database", () => {
  it("reads Discord's error codes as causes the owner can act on, with the channel", () => {
    const c = classify(missingPermissions(CH_DENIED)());
    expect(c).toMatchObject({ cause: "missing-permissions", detail: { status: 403, code: 50013, channelId: CH_DENIED } });
    expect(c.message).toContain("Missing Permissions");
    expect(classify(new DiscordApiError(404, `/channels/${CH_GONE}`, JSON.stringify({ code: 10003, message: "Unknown Channel" }))).cause).toBe("unknown-channel");
    expect(classify(new DiscordApiError(403, "/guilds/1/members/2/roles/3", "")).cause).toBe("missing-permissions");
    expect(classify(new DiscordApiError(502, "/channels/1/messages", "")).cause).toBe("discord-down");
    expect(classify(new Error("answered 404")).cause).toBe("http-error");
    expect(classify(new StepError("no")).cause).toBe("step-failed");
  });

  it("applies Discord's permission order: roles, @everyone overwrite, role overwrites, member overwrite", () => {
    const roles = new Map([
      [GUILD, VIEW | SEND],
      [BOT_ROLE, 0n],
    ]);
    // @everyone denied Send; the bot's role allowed it back in this channel.
    expect(permissionsIn(GUILD, BOT, [BOT_ROLE], roles, [{ id: GUILD, type: 0, allow: "0", deny: String(SEND) }, { id: BOT_ROLE, type: 0, allow: String(SEND), deny: "0" }]) & SEND).toBe(SEND);
    // The member overwrite has the last word.
    expect(permissionsIn(GUILD, BOT, [BOT_ROLE], roles, [{ id: BOT, type: 1, allow: "0", deny: String(VIEW) }]) & VIEW).toBe(0n);
    // Administrator ignores overwrites.
    expect(permissionsIn(GUILD, BOT, [BOT_ROLE], new Map([[BOT_ROLE, 1n << 3n]]), [{ id: GUILD, type: 0, allow: "0", deny: String(VIEW) }])).toBe(~0n);
  });

  it("finds a server's shard like Discord does", () => {
    expect(shardOf("81384788765712384", 1)).toBe(0);
    expect(shardOf("81384788765712384", 4)).toBe(Number((81384788765712384n >> 22n) % 4n));
  });
});

// ── The error log ───────────────────────────────────────────────────────────────────────────────

describe("Watchtower: problems with their cause", () => {
  it("a command that fails opens one problem with its cause and channel; again only counts; a success closes it", async () => {
    failing.set("sendMessage", missingPermissions(CH_OK));
    for (let i = 0; i < 2; i++) {
      const r = await (await probeCommand()).json();
      expect(r.data.content).toMatch(/went wrong/i);
    }
    await settle();
    const [p] = await openProblems("commands");
    expect(p).toMatchObject({
      area: "commands",
      source: "command:/probe",
      cause: "missing-permissions",
      severity: "critical",
      count: 2,
      detail: { channelId: CH_OK, code: 50013, moduleId: "wt-probe" },
    });
    expect(p!.hint).toMatch(/permission/i);

    failing.clear();
    expect((await (await probeCommand()).json()).data.content).toBe("ok");
    await settle();
    expect(await openProblems("commands")).toEqual([]);
    const resolved = (await json(request("staff", "GET", `/guilds/${GUILD}/problems?status=resolved`))).docs;
    expect(resolved[0]).toMatchObject({ source: "command:/probe", resolvedAt: expect.any(String) });

    const w = await watchtower();
    expect(w.failedCommands24h).toBe(2);
    expect(w.health).toMatchObject({ ok: 1, failed: 2, windowHours: 24 });
    expect(w.health.percent).toBeCloseTo(33.3, 1);
  });

  it("a refusal the member caused (a step that says no) is the bot working, not a problem", async () => {
    await enable("wt-probe", { channelId: CH_OK, refuse: true });
    expect((await (await probeCommand()).json()).data.content).toContain("cannot afford");
    await settle();
    expect(await openProblems("commands")).toEqual([]);
    await enable("wt-probe", { channelId: CH_OK });
  });

  it("an event handler that fails is logged under events; the staff can close a problem by hand", async () => {
    failing.set("sendMessage", missingPermissions(CH_OK));
    await engine.ingest({ contract: 1, events: [{ t: "MESSAGE_CREATE", s: 1, shard: [0, 1], receivedAt: new Date().toISOString(), d: { id: "555555555555555555", guild_id: GUILD, channel_id: CH_OK, content: "hi", author: { id: MEMBER, username: "ana" } } }] });
    await settle();
    const [p] = await openProblems("events");
    expect(p).toMatchObject({ source: "module:wt-probe:MESSAGE_CREATE", cause: "missing-permissions" });

    expect((await request("staff", "POST", `/guilds/${GUILD}/problems/not-a-uuid/resolve`, {})).status).toBe(404);
    expect((await request("anon", "POST", `/guilds/${GUILD}/problems/${p!.id}/resolve`, {})).status).toBe(401);
    const closed = await json(request("staff", "POST", `/guilds/${GUILD}/problems/${p!.id}/resolve`, {}));
    expect(closed.resolvedAt).toEqual(expect.any(String));
    expect(await openProblems("events")).toEqual([]);
  });

  it("the log is the team's: someone outside it reads nothing", async () => {
    expect((await request("anon", "GET", `/guilds/${GUILD}/problems`)).status).toBe(401);
    expect((await request("anon", "GET", `/guilds/${GUILD}/watchtower`)).status).toBe(401);
  });
});

// ── The gateway ─────────────────────────────────────────────────────────────────────────────────

describe("Watchtower: the live gateway state", () => {
  it("with no worker reporting, a server whose modules need events is told the gateway is down", async () => {
    expect((await json(request("staff", "GET", "/gateway/state"))).live).toBe(false);
    const w = await watchtower();
    expect(w.categories.find((c: { id: string }) => c.id === "connection")).toMatchObject({ status: "critical", note: "No gateway" });
    expect(w.problems[0]).toMatchObject({ id: null, area: "connection", cause: "gateway-down", severity: "critical" });
    expect(w.status).toBe("critical");
  });

  it("the worker reports with its own scope; the page shows the shard, its latency and the buffer", async () => {
    expect((await request({ agent: ["kon:dc:ingest-gateway-events"] }, "POST", "/gateway/state", stateReport())).status).toBe(403);
    expect((await request(WORKER, "POST", "/gateway/state", { ...stateReport(), contract: 2 })).status).toBe(422);
    // Numbers that do not fit their integer column are a 422, not a 500.
    expect((await request(WORKER, "POST", "/gateway/state", stateReport({ pending: 2 ** 31 }))).status).toBe(422);
    expect((await request(WORKER, "POST", "/gateway/state", stateReport({ shardCount: 2 ** 31 }))).status).toBe(422);
    expect((await request(WORKER, "POST", "/gateway/state", stateReport())).status).toBe(202);

    const g = await json(request("staff", "GET", "/gateway/state"));
    expect(g).toMatchObject({ live: true, worker: "go", version: "0.4.0", shardCount: 1, latencyMs: 42, forwarded: 120, pending: 2 });
    expect(g.shards).toEqual([{ id: 0, status: "ready", latencyMs: 42, reconnects: 1, guilds: 3, problem: null }]);

    const w = await watchtower();
    expect(w.latencyMs).toBe(42);
    expect(w.gateway.shard).toBe(0);
    expect(w.categories.find((c: { id: string }) => c.id === "connection")).toMatchObject({ status: "ok", note: "ready · 42 ms" });
    expect(w.problems.some((p: { cause: string }) => p.cause === "gateway-down")).toBe(false);
  });

  it("a shard stopped by a bad token is a critical problem with Discord's reason", async () => {
    await json(request(WORKER, "POST", "/gateway/state", stateReport({}, { status: "stopped", problem: "4004 authentication failed: check DISCORD_BOT_TOKEN", latencyMs: null })));
    const w = await watchtower();
    expect(w.problems[0]).toMatchObject({ area: "connection", cause: "bad-token", source: "shard:0", message: expect.stringContaining("4004") });
  });

  it("a worker silent for more than 90 s is not live any more", async () => {
    await json(request(WORKER, "POST", "/gateway/state", stateReport()));
    clockOffsetMs += 120_000;
    try {
      expect((await json(request("staff", "GET", "/gateway/state"))).live).toBe(false);
    } finally {
      clockOffsetMs -= 120_000;
    }
    await json(request(WORKER, "POST", "/gateway/state", stateReport()));
  });

  it("a server with its own bot is watched through that bot's session, not the shared one", async () => {
    const remove = registerDcExtension({
      name: "branded",
      botFor: (guildId) => (guildId === GUILD ? { botToken: "branded-token", applicationId: "353535353535353535" } : null),
    });
    try {
      // The shared bot's worker is live, but this server's own bot has no session yet.
      await json(request(WORKER, "POST", "/gateway/state", stateReport()));
      let w = await watchtower();
      expect(w.problems[0]).toMatchObject({ area: "connection", cause: "gateway-down", message: "No gateway worker has opened a session for this server's own bot" });
      // Its session comes in the worker's report and is kept as a row of its own: the server is fine,
      // and the shared view does not change.
      const session = (shard: Record<string, unknown>) => ({
        guildId: GUILD,
        applicationId: "353535353535353535",
        shard: { id: 0, status: "ready", latencyMs: 15, reconnects: 0, guilds: 1, problem: null, ...shard },
        forwarded: 7,
      });
      await json(request(WORKER, "POST", "/gateway/state", stateReport({ branded: [session({})] })));
      w = await watchtower();
      expect(w.problems.some((p: { cause: string }) => p.cause === "gateway-down")).toBe(false);
      expect(w.categories.find((c: { id: string }) => c.id === "connection")).toMatchObject({ status: "ok", note: "ready · 15 ms" });
      expect((await json(request("staff", "GET", "/gateway/state"))).forwarded).toBe(120);
      // A branded token Discord refuses shows on that server only.
      await json(request(WORKER, "POST", "/gateway/state", stateReport({ branded: [session({ status: "stopped", problem: "4004 authentication failed", latencyMs: null })] })));
      w = await watchtower();
      expect(w.problems[0]).toMatchObject({ area: "connection", cause: "bad-token" });
      // The same bot twice in one report is one row, the last one (it used to be a 500).
      const twice = [session({ status: "stopped", problem: "4004 authentication failed", latencyMs: null }), session({ latencyMs: 16 })];
      expect((await request(WORKER, "POST", "/gateway/state", stateReport({ branded: twice }))).status).toBe(202);
      w = await watchtower();
      expect(w.categories.find((c: { id: string }) => c.id === "connection")).toMatchObject({ status: "ok", note: "ready · 16 ms" });
    } finally {
      remove();
    }
  });
});

// ── Permissions ─────────────────────────────────────────────────────────────────────────────────

describe("Watchtower: the bot's permissions per channel", () => {
  it("finds the channel it cannot write in, the role above its own and a deleted channel", async () => {
    await enable("wt-probe", { channelId: CH_DENIED, roleId: ROLE_HIGH, otherChannelId: CH_GONE });
    expect((await request("staff", "POST", `/guilds/${GUILD}/permissions/check`, {})).status).toBe(200);
    const { report } = await json(request("staff", "GET", `/guilds/${GUILD}/permissions`));
    expect(report).toMatchObject({ botUserId: BOT, administrator: false, manageRoles: true, botTopRole: { id: BOT_ROLE, position: 5 } });
    expect(report.channels.find((c: { id: string }) => c.id === CH_DENIED)).toMatchObject({ usedBy: ["wt-probe"], canView: true, canSend: false, missing: ["Send Messages"] });
    // A channel the bot does not use is listed, with nothing missing.
    expect(report.channels.find((c: { id: string }) => c.id === CH_OK)).toMatchObject({ usedBy: [], missing: [], canSend: true });
    expect(report.roles).toEqual([{ id: ROLE_HIGH, name: "Admin", position: 9, usedBy: ["wt-probe"], problem: "above-bot" }]);

    const found = (await openProblems("permissions")).map((p) => [p.source, p.cause]).sort();
    expect(found).toEqual([
      [`channel:${CH_DENIED}`, "missing-permissions"],
      [`channel:${CH_GONE}`, "unknown-channel"],
      [`role:${ROLE_HIGH}`, "role-above-bot"],
    ]);
  });

  it("a new check closes what was fixed and keeps what was not", async () => {
    await enable("wt-probe", { channelId: CH_OK, roleId: ROLE_LOW });
    await json(request("staff", "POST", `/guilds/${GUILD}/permissions/check`, {}));
    expect(await openProblems("permissions")).toEqual([]);
    await enable("wt-probe", { channelId: CH_OK, roleId: ROLE_HIGH });
    await json(request("staff", "POST", `/guilds/${GUILD}/permissions/check`, {}));
    expect((await openProblems("permissions")).map((p) => p.cause)).toEqual(["role-above-bot"]);
    await enable("wt-probe", { channelId: CH_OK });
    await json(request("staff", "POST", `/guilds/${GUILD}/permissions/check`, {}));
  });

  it("Discord refusing the read is a problem too, and a 400 for the caller", async () => {
    failing.set("listChannels", () => new DiscordApiError(403, `/guilds/${GUILD}/channels`, JSON.stringify({ code: 50001, message: "Missing Access" })));
    expect((await request("staff", "POST", `/guilds/${GUILD}/permissions/check`, {})).status).toBe(400);
    await settle();
    expect((await openProblems("permissions")).map((p) => [p.source, p.cause])).toEqual([["check", "missing-access"]]);
    failing.clear();
    await json(request("staff", "POST", `/guilds/${GUILD}/permissions/check`, {}));
    expect(await openProblems("permissions")).toEqual([]);
  });
});

// ── Feeds ───────────────────────────────────────────────────────────────────────────────────────

describe("Watchtower: the state of each feed", () => {
  async function poll() {
    await engine.tick();
    clockOffsetMs += 6 * 60_000;
    await engine.tick();
    await settle();
  }

  it("a feed that does not answer is failing with its error; when it comes back it is ok again", async () => {
    await enable("feeds", {
      everyMinutes: 5,
      feeds: [
        { id: "news", kind: "rss", source: FEED_URL, channelId: CH_OK },
        { id: "clips", kind: "tiktok", source: "@someone", channelId: CH_OK },
      ],
    });
    const before = await json(request("staff", "GET", `/guilds/${GUILD}/feeds`));
    expect(before).toMatchObject({ on: true, everyMinutes: 5 });
    expect(before.feeds.map((f: { state: string }) => f.state)).toEqual(["waiting", "waiting"]);

    await poll();
    const failing1 = await json(request("staff", "GET", `/guilds/${GUILD}/feeds`));
    expect(failing1.feeds[0]).toMatchObject({ id: "news", state: "failing", failures: 1, error: "answered 404", lastOkAt: null });
    // TikTok needs the installation's RSSHub bridge: not the owner's to fix.
    expect(failing1.feeds[1]).toMatchObject({ id: "clips", state: "not-configured", cause: "not-configured" });
    const problems = (await openProblems("feeds")).map((p) => [p.source, p.cause]).sort();
    expect(problems).toEqual([
      ["feed:clips", "not-configured"],
      ["feed:news", "http-error"],
    ]);

    pages.set(FEED_URL, rss(["a", "b"]));
    await poll();
    const ok = await json(request("staff", "GET", `/guilds/${GUILD}/feeds`));
    expect(ok.feeds[0]).toMatchObject({ state: "ok", failures: 0, error: null, lastOkAt: expect.any(String) });
    expect((await openProblems("feeds")).map((p) => p.source)).toEqual(["feed:clips"]);

    // A new item is posted: its time is kept.
    pages.set(FEED_URL, rss(["c", "a", "b"]));
    await poll();
    expect((await json(request("staff", "GET", `/guilds/${GUILD}/feeds`))).feeds[0].lastPostAt).toEqual(expect.any(String));

    const w = await watchtower();
    expect(w.categories.find((c: { id: string }) => c.id === "feeds")).toMatchObject({ status: "warning", problems: 1, note: "2 feeds · 1 failing" });
    await enable("feeds", { everyMinutes: 5, feeds: [{ id: "news", kind: "rss", source: FEED_URL, channelId: CH_OK }] }, false);
  });
});

// ── The summary ─────────────────────────────────────────────────────────────────────────────────

describe("Watchtower: the summary", () => {
  it("knows whether Discord has the commands the modules declare", async () => {
    expect((await watchtower()).commandsSynced).toBeNull();
    await json(request("staff", "POST", `/guilds/${GUILD}/commands/sync`, {}));
    expect((await watchtower()).commandsSynced).toBe(true);
    await enable("counting", { channelId: CH_OK });
    const w = await watchtower();
    expect(w.commandsSynced).toBe(false);
    expect(w.problems.find((p: { area: string }) => p.area === "sync")).toMatchObject({ cause: "commands-out-of-sync" });
    await json(request("staff", "POST", `/guilds/${GUILD}/commands/sync`, {}));
    expect((await watchtower()).commandsSynced).toBe(true);
  });

  it("answers every tile, critical problems first", async () => {
    failing.set("sendMessage", missingPermissions(CH_OK));
    await probeCommand();
    await settle();
    failing.clear();
    const w = await watchtower();
    expect(w.categories.map((c: { id: string }) => c.id)).toEqual(["connection", "commands", "permissions", "feeds", "schedule", "ai", "sync"]);
    expect(w.categories.find((c: { id: string }) => c.id === "commands")).toMatchObject({ status: "critical" });
    expect(w.categories.find((c: { id: string }) => c.id === "ai")).toMatchObject({ status: "off" });
    expect(w.permissionsCheckedAt).toEqual(expect.any(String));
    expect(w.activeProblems).toBe(w.problems.length);
    const severities = w.problems.map((p: { severity: string }) => p.severity);
    expect(severities).toEqual([...severities].sort((a: string, b: string) => (a === b ? 0 : a === "critical" ? -1 : 1)));
    expect(w.status).toBe("critical");
  });
});
