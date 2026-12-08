/**
 * kon-dc (MEE6 parity, part D): Kick, Steam, TikTok, X and Instagram feeds; statistics channels;
 * /search and /youtube; custom emojis from the panel; role_add / role_remove triggers; AI
 * characters. Real Postgres (PGlite) with row security, a fake Discord, fake web services and a
 * movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { INTENTS } from "../../kons/kon-dc/dc.contract";
import { counterName, formatCount } from "../../kons/kon-dc/dc.counters";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { roleChanges } from "../../kons/kon-dc/dc.engine";
import { feedUrl, presetSource, type LiveStream } from "../../kons/kon-dc/dc.feeds";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import type { DiscordRest, DiscordSettings } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";
import { baseUrl, type SearchHit, type VideoHit } from "../../kons/kon-dc/dc.web";
import { calledCharacter } from "../../kons/kon-dc/dc.webhooks";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 120_000 });

const GUILD = "161616161616161616";
const CHANNEL = "222222222222222222";
const COUNT_CHANNEL = "262626262626262626";
const ROLE = "333333333333333333";
const VIP = "333333333333333336";
const MEMBER = "444444444444444444";
const MOD = "777777777777777777";
const WORKER = { agent: ["kon:dc:gateway-config", "kon:dc:ingest-gateway-events"] };

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: "999999999999999999",
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 900000000000000000n;
const emojis = [{ id: "880000000000000001", name: "kitsune", animated: false, available: true }];
const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      if (fn === "sendMessage") return { id: String(++messageSeq) };
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getMember") return { roles: [], nick: null };
      if (fn === "guildCounts") return { members: 1204, online: 87, boosts: 7 };
      if (fn === "listMembers") {
        return [
          { id: MEMBER, bot: false, roles: [ROLE, VIP] },
          { id: MOD, bot: false, roles: [ROLE] },
          { id: "888888888888888888", bot: true, roles: [] },
        ];
      }
      if (fn === "listRoles") return [{ id: VIP, name: "VIP", permissions: "0", position: 2, managed: false }];
      if (fn === "listEmojis") return emojis;
      if (fn === "createEmoji") return { id: "880000000000000002", name: args[1], animated: String(args[2]).startsWith("data:image/gif"), available: true };
      if (fn === "createWebhook") return { id: "201010101010101010", token: "hook-token" };
      if (fn === "executeWebhook") return { id: String(++messageSeq) };
      return undefined;
    };
  },
});

const bus = new EventEmitter();
const events = { emit: (e: string, d: unknown) => void bus.emit(e, d), on: (e: string, h: (d: unknown) => void) => void bus.on(e, h) };

const agents = {
  run: async (o: { agentId: string; message: string; context?: string; allowedTools?: string[] }) => {
    calls.push({ fn: "agents.run", args: [o] });
    return { response: "¡Hola! Soy Kira, la guardiana del servidor.", sessionId: "s", traceId: "t", provider: "test", model: "test", tokensIn: 1, tokensOut: 1, toolCalls: [] };
  },
};

// The web, as the fakes see it.
const pages = new Map<string, string>();
const fetched: string[] = [];
const bridged: string[] = [];
const kickLive: LiveStream[] = [];
let searchHits: SearchHit[] = [];
const videos: VideoHit[] = [];

let client: PGlite;
let engine: DcEngine;
let clockOffsetMs = 0;
// When set, the engine's clock stands still at this instant (plus the offset): a check that counts
// per minute must not straddle a minute boundary.
let frozenAtMs: number | null = null;
afterEach(() => {
  frozenAtMs = null;
});
let request: ReturnType<typeof requestAs>;
let app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> };

const rss = (items: Array<[string, string]>) =>
  `<?xml version="1.0"?><rss><channel><title>x</title>${items.map(([id, title]) => `<item><guid>${id}</guid><title>${title}</title><link>https://example.test/${id}</link></item>`).join("")}</channel></rss>`;

async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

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

function command(name: string, options: Record<string, unknown> = {}) {
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: { user: { id: MEMBER, username: "ana", global_name: "Ana" }, roles: [] },
    data: { name, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) },
  };
}

/** What the member sees: the direct answer, or the deferred edit. */
async function run(body: unknown): Promise<{ text: string; ephemeral: boolean }> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  const data =
    r.type === 4
      ? r.data
      : ((await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"))).args[1] as Record<string, unknown> | string);
  if (typeof data === "string") return { text: data, ephemeral: true };
  const embeds = (data.embeds as Array<{ title?: string; description?: string }> | undefined) ?? [];
  return { text: [data.content, ...embeds.flatMap((e) => [e.title, e.description])].filter(Boolean).join("\n"), ephemeral: ((Number(data.flags) || 0) & 64) !== 0 };
}

async function enable(moduleId: string, config: Record<string, unknown>) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: true, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

async function gatewayEvent(t: string, d: Record<string, unknown>) {
  const r = await request(WORKER, "POST", "/gateway/events", { contract: 1, events: [{ t, s: 9, shard: [0, 1], receivedAt: new Date().toISOString(), d: { guild_id: GUILD, ...d } }] });
  expect(r.status).toBe(202);
  await settle();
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
  ]);
  const db = await dropToAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never, agents: agents as never, events: events as never });
  const mounted = host.mount(
    createDcRouter(ctx, {
      settings: () => settings,
      rest: () => fakeRest,
      directAnswerMs: 2000,
      panelDebounceMs: 20,
      scheduleTickMs: 0,
      renderPng: null,
      twitch: null,
      fetchImage: async (url) => (url.startsWith("https://cdn.discordapp.com/emojis/880000000000000009.") ? new Uint8Array([71, 73, 70, 56]) : null),
      fetchText: async (url) => {
        fetched.push(url);
        const text = pages.get(url);
        return { status: text ? 200 : 404, text: text ?? "", contentType: "application/xml" };
      },
      web: {
        kick: async (slugs) => kickLive.filter((s) => slugs.includes(s.login)),
        bridge: {
          base: "http://rsshub.internal:1200",
          fetchText: async (url) => {
            bridged.push(url);
            const text = pages.get(url);
            return { status: text ? 200 : 404, text: text ?? "", contentType: "application/xml" };
          },
        },
        search: async () => searchHits,
        youtube: null,
      },
      now: () => new Date((frozenAtMs ?? Date.now()) + clockOffsetMs),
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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Parity D" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  calls.length = 0;
});

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: the pure parts", () => {
  it("reads Kick, Steam, TikTok, X and Instagram sources written loosely", () => {
    expect(presetSource("kick", "https://kick.com/xQc")).toBe("xqc");
    expect(presetSource("kick", "a b")).toBeNull();
    expect(presetSource("steam", "https://store.steampowered.com/app/570/Dota_2/")).toBe("570");
    expect(presetSource("steam", "570")).toBe("570");
    expect(presetSource("steam", "https://evil.test/app/570/")).toBeNull();
    expect(presetSource("tiktok", "https://www.tiktok.com/@linustech/video/1")).toBe("linustech");
    expect(presetSource("tiktok", "@linustech")).toBe("linustech");
    expect(presetSource("x", "https://x.com/discord/status/1")).toBe("discord");
    expect(presetSource("x", "https://twitter.com/discord")).toBe("discord");
    expect(presetSource("x", "@a-b")).toBeNull();
    expect(presetSource("instagram", "https://www.instagram.com/NASA/")).toBe("nasa");
    expect(presetSource("instagram", "https://evil.test/nasa")).toBeNull();
  });

  it("builds feed URLs: Steam's own RSS, and the bridge only when there is one", () => {
    expect(feedUrl({ kind: "steam", source: "570" })).toBe("https://store.steampowered.com/feeds/news/app/570/");
    expect(feedUrl({ kind: "tiktok", source: "@linustech" })).toBeNull();
    expect(feedUrl({ kind: "tiktok", source: "@linustech" }, "http://rsshub:1200")).toBe("http://rsshub:1200/tiktok/user/@linustech");
    expect(feedUrl({ kind: "x", source: "discord" }, "http://rsshub:1200")).toBe("http://rsshub:1200/twitter/user/discord");
    expect(feedUrl({ kind: "instagram", source: "nasa" }, "http://rsshub:1200")).toBe("http://rsshub:1200/instagram/user/nasa");
    expect(feedUrl({ kind: "kick", source: "xqc" }, "http://rsshub:1200")).toBeNull();
    expect(baseUrl("http://rsshub:1200/")).toBe("http://rsshub:1200");
    expect(baseUrl("ftp://x")).toBeNull();
    expect(baseUrl("https://user:pw@x.test")).toBeNull();
  });

  it("reads the roles an audit entry gave and took, ids only", () => {
    expect(
      roleChanges([
        { key: "$add", new_value: [{ id: ROLE, name: "Member" }, { id: "nope" }] },
        { key: "$remove", new_value: [{ id: VIP, name: "VIP" }] },
      ])
    ).toEqual({ added: [ROLE], removed: [VIP] });
    expect(roleChanges(null)).toEqual({ added: [], removed: [] });
  });

  it("finds the character a message calls, counts in each language and names counters", () => {
    const list = [
      { id: "kira", name: "Kira", channelIds: [CHANNEL], answers: "name" as const },
      { id: "bot", name: "Oráculo", channelIds: [COUNT_CHANNEL], answers: "every" as const },
    ];
    expect(calledCharacter("hola KIRA, ¿qué tal?", CHANNEL, list)?.id).toBe("kira");
    expect(calledCharacter("hola a todos", CHANNEL, list)).toBeNull();
    expect(calledCharacter("hola Kira", COUNT_CHANNEL, list)?.id).toBe("bot");
    expect(formatCount(1204, "en")).toBe("1,204");
    expect(formatCount(1204, "es")).toBe("1204".length === 4 ? "1.204" : "");
    const rt = { lang: "es" as const, t: (text: string, vars?: Record<string, unknown>) => text.replace("Members", "Miembros").replace("{n}", String(vars?.n)) };
    expect(counterName({ metric: "members" }, 1204, rt)).toBe("Miembros: 1.204");
    expect(counterName({ metric: "members", name: "👥 {{count}} personas" }, 1204, rt)).toBe("👥 1.204 personas");
    expect(counterName({ metric: "role" }, 3, rt, "VIP")).toBe("VIP: 3");
  });
});

// ── Feeds ───────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: feeds for Kick, Steam, TikTok, X and Instagram", () => {
  const STEAM = "https://store.steampowered.com/feeds/news/app/570/";
  const TIKTOK = "http://rsshub.internal:1200/tiktok/user/@linustech";
  const poll = async () => {
    clockOffsetMs += 11 * 60_000;
    calls.length = 0;
    await engine.tick();
    await settle();
    return calls.filter((c) => c.fn === "sendMessage").map((c) => c.args[1]);
  };

  it("reads Steam through the checked fetch, TikTok through the bridge, and says a Kick stream once", async () => {
    pages.set(STEAM, rss([["p1", "7.42 Gameplay Patch"]]));
    pages.set(TIKTOK, rss([["v1", "Old video"]]));
    await enable("feeds", {
      feeds: [
        { id: "dota", kind: "steam", source: "https://store.steampowered.com/app/570/Dota_2/", channelId: CHANNEL },
        { id: "linus", kind: "tiktok", source: "@linustech", channelId: CHANNEL },
        { id: "xqc", kind: "kick", source: "https://kick.com/xqc", channelId: CHANNEL },
      ],
    });
    expect((await request("staff", "PUT", `/guilds/${GUILD}/modules/feeds`, { enabled: true, config: { feeds: [{ id: "x", kind: "steam", source: "dota", channelId: CHANNEL }] } })).status).toBe(422);
    await engine.tick();
    expect(await poll()).toEqual([]);
    // The bridge is asked only for the bridged kind; Steam goes through the checked fetch.
    expect(bridged).toContain(TIKTOK);
    expect(bridged.every((u) => u.startsWith("http://rsshub.internal:1200/"))).toBe(true);
    expect(fetched).toContain(STEAM);
    expect(fetched.some((u) => u.includes("rsshub"))).toBe(false);

    pages.set(STEAM, rss([["p2", "7.42a Gameplay Patch"], ["p1", "7.42 Gameplay Patch"]]));
    pages.set(TIKTOK, rss([["v2", "New video"], ["v1", "Old video"]]));
    kickLive.push({ login: "xqc", name: "xQc", title: "Just chatting", game: "Just Chatting", startedAt: "2026-12-02T10:00:00Z", thumbnail: "https://images.kick.com/x.jpg" });
    const posted = await poll();
    expect(posted).toContainEqual("🎮 **7.42a Gameplay Patch**\nhttps://example.test/p2");
    expect(posted).toContainEqual("🎵 New TikTok from @linustech: New video\nhttps://example.test/v2");
    const stream = posted.find((p) => typeof p === "object") as { content: string; embeds: Array<{ url: string; color: number }> };
    expect(stream.content).toBe("🟢 **xQc** is live on Kick: Just chatting (Just Chatting)\nhttps://kick.com/xqc");
    expect(stream.embeds[0]).toMatchObject({ url: "https://kick.com/xqc", color: 0x53fc18 });
    expect(await poll()).toEqual([]);
  });
});

// ── Statistics channels ─────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: statistics channels", () => {
  it("renames the channels once with the numbers, and asks for members only when a counter needs them", async () => {
    await enable("stat-channels", {
      counters: [
        { id: "all", channelId: COUNT_CHANNEL, metric: "members" },
        { id: "people", channelId: "262626262626262627", metric: "humans", name: "👥 {{count}} humans" },
        { id: "vip", channelId: "262626262626262628", metric: "role", roleId: VIP },
      ],
    });
    await settle();
    const renames = () => calls.filter((c) => c.fn === "editChannel").map((c) => [c.args[0], (c.args[1] as { name: string }).name]);
    await until(async () => renames().length === 3);
    expect(renames()).toEqual(
      expect.arrayContaining([
        [COUNT_CHANNEL, "Members: 1,204"],
        ["262626262626262627", "👥 2 humans"],
        ["262626262626262628", "VIP: 1"],
      ])
    );
    const config = (await (await request(WORKER, "GET", "/gateway/config")).json()) as { intents: number };
    expect(config.intents & INTENTS.GUILD_MEMBERS).toBe(INTENTS.GUILD_MEMBERS);

    // Nothing changed: no rename (Discord allows two per 10 minutes).
    calls.length = 0;
    clockOffsetMs += 16 * 60_000;
    await engine.tick();
    await settle();
    expect(renames()).toEqual([]);

    const bad = await request("staff", "PUT", `/guilds/${GUILD}/modules/stat-channels`, { enabled: true, config: { counters: [{ id: "r", channelId: COUNT_CHANNEL, metric: "role" }] } });
    expect(bad.status).toBe(422);
    const fast = await request("staff", "PUT", `/guilds/${GUILD}/modules/stat-channels`, { enabled: true, config: { everyMinutes: 5, counters: [{ id: "a", channelId: COUNT_CHANNEL, metric: "members" }] } });
    expect(fast.status).toBe(422);
  });
});

// ── Search ──────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: /search and /youtube", () => {
  it("answers with five safe links, and says when a service is not set up", async () => {
    await enable("search", { cooldownSeconds: 0 });
    searchHits = [{ title: "Kitsune [fox] (myth)", url: "https://en.wikipedia.org/wiki/Kitsune_(mythology)", snippet: "A fox   spirit." }];
    const found = await run(command("search", { query: "kitsune" }));
    expect(found.text).toContain("**[Kitsune fox (myth)](https://en.wikipedia.org/wiki/Kitsune_%28mythology%29)**\nA fox spirit.");
    expect(found.ephemeral).toBe(false);

    searchHits = [];
    expect((await run(command("search", { query: "zzzz" }))).text).toBe("Nothing found for zzzz.");
    expect((await run(command("youtube", { query: "lofi" }))).text).toContain("YouTube search is not set up");
    expect(videos).toEqual([]);
  });
});

// ── Emojis ──────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: custom emojis from the panel", () => {
  const PNG = `data:image/png;base64,${Buffer.from("not really a png").toString("base64")}`;

  it("lists, uploads, copies and deletes, and refuses bad names and images", async () => {
    const list = await request("staff", "GET", `/guilds/${GUILD}/emojis`);
    expect(list.status).toBe(200);
    expect((await list.json()).docs).toEqual(emojis);

    const made = await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "fox_wave", image: PNG });
    expect(made.status).toBe(201);
    expect(calls.find((c) => c.fn === "createEmoji")!.args.slice(0, 3)).toEqual([GUILD, "fox_wave", PNG]);

    calls.length = 0;
    const copied = await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "party", fromEmojiId: "880000000000000009", animated: true });
    expect(copied.status).toBe(201);
    expect(String(calls.find((c) => c.fn === "createEmoji")!.args[2])).toBe(`data:image/gif;base64,${Buffer.from([71, 73, 70, 56]).toString("base64")}`);
    expect((await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "gone", fromEmojiId: "880000000000000000" })).status).toBe(400);

    expect((await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "a b", image: PNG })).status).toBe(422);
    expect((await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "svg", image: "data:image/svg+xml;base64,PHN2Zz4=" })).status).toBe(422);
    expect((await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "both", image: PNG, fromEmojiId: "880000000000000009" })).status).toBe(422);
    const big = `data:image/png;base64,${Buffer.alloc(257 * 1024).toString("base64")}`;
    expect((await request("staff", "POST", `/guilds/${GUILD}/emojis`, { name: "big", image: big })).status).toBe(422);

    calls.length = 0;
    expect((await request("staff", "DELETE", `/guilds/${GUILD}/emojis/880000000000000001`)).status).toBe(204);
    expect(calls.find((c) => c.fn === "deleteEmoji")!.args.slice(0, 2)).toEqual([GUILD, "880000000000000001"]);
    expect((await request("member", "POST", `/guilds/${GUILD}/emojis`, { name: "nope", image: PNG })).status).toBe(403);
  });
});

// ── Role triggers ───────────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: role_add and role_remove triggers", () => {
  it("runs as the member whose role changed, for that role only, and stops a loop", async () => {
    const r = await request("staff", "POST", "/blueprints", {
      name: "Game roles",
      status: "published",
      definition: {
        triggers: [
          { on: "role_add", match: { roleId: VIP }, steps: [{ do: "send_message", channelId: CHANNEL, content: "<@{{user.id}}> got <@&{{role}}> from <@{{by}}>" }] },
          { on: "role_remove", steps: [{ do: "send_message", channelId: CHANNEL, content: "{{user.id}} lost {{role}}" }] },
        ],
      },
    });
    expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
    const id = (await r.json()).id as string;
    await enable(`blueprint-${id}`, {});
    const config = (await (await request(WORKER, "GET", "/gateway/config")).json()) as { intents: number; events: string[] };
    expect(config.intents & INTENTS.GUILD_MODERATION).toBe(INTENTS.GUILD_MODERATION);
    expect(config.events).toContain("GUILD_AUDIT_LOG_ENTRY_CREATE");

    const audit = (add: string[], remove: string[]) =>
      gatewayEvent("GUILD_AUDIT_LOG_ENTRY_CREATE", {
        user_id: MOD,
        action_type: 25,
        target_id: MEMBER,
        changes: [
          ...(add.length ? [{ key: "$add", new_value: add.map((id) => ({ id, name: "r" })) }] : []),
          ...(remove.length ? [{ key: "$remove", new_value: remove.map((id) => ({ id, name: "r" })) }] : []),
        ],
      });
    const said = () => calls.filter((c) => c.fn === "sendMessage").map((c) => (typeof c.args[1] === "string" ? c.args[1] : (c.args[1] as { content: string }).content));

    // The clock stands still from the first role change on (see the limit below).
    frozenAtMs = Date.now();
    calls.length = 0;
    await audit([ROLE], []);
    expect(said()).toEqual([]);
    await audit([VIP], [ROLE]);
    expect(said()).toEqual(expect.arrayContaining([`<@${MEMBER}> got <@&${VIP}> from <@${MOD}>`, `${MEMBER} lost ${ROLE}`]));

    // Another audit action (a ban, 22) is not a role change.
    calls.length = 0;
    await gatewayEvent("GUILD_AUDIT_LOG_ENTRY_CREATE", { user_id: MOD, action_type: 22, target_id: MEMBER });
    expect(said()).toEqual([]);

    // At most 10 role-trigger runs per member and minute: 2 above, 8 of these. The limit counts per
    // clock minute, so the clock stands still: crossing into the next minute gave 12 instead of 8.
    calls.length = 0;
    for (let i = 0; i < 12; i++) await audit([VIP], []);
    expect(said().length).toBe(8);
    frozenAtMs = null;

    expect((await request("staff", "POST", "/blueprints/validate", { definition: { triggers: [{ on: "message", match: { roleId: VIP }, steps: [{ do: "stop" }] }] } })).status).not.toBe(500);
  });
});

// ── AI characters ───────────────────────────────────────────────────────────────────────────────

describe("kon-dc parity D: AI characters", () => {
  it("answers in character through a webhook when its name is said, with no tools, once per cooldown", async () => {
    await enable("ai-characters", {
      agentId: "kira-agent",
      cooldownSeconds: 30,
      characters: [{ id: "kira", name: "Kira", avatarUrl: "https://cdn.example.test/kira.png", persona: "Una kitsune guardiana, amable y bromista.", channelIds: [CHANNEL] }],
    });
    let seq = 870000000000000000n;
    const message = (content: string, channel = CHANNEL, bot = false) =>
      gatewayEvent("MESSAGE_CREATE", { channel_id: channel, id: String(++seq), content, author: { id: MEMBER, username: "ana", global_name: "Ana", bot }, member: { roles: [] } });

    calls.length = 0;
    await message("hola a todos");
    await message("Kira, ¿me ayudas?", COUNT_CHANNEL);
    await message("Kira, ¿me ayudas?", CHANNEL, true);
    expect(calls.filter((c) => c.fn === "agents.run")).toEqual([]);

    await message("Kira, ¿me ayudas con los roles?");
    const asked = calls.find((c) => c.fn === "agents.run")!.args[0] as { agentId: string; message: string; context: string; allowedTools: string[] };
    expect(asked.agentId).toBe("kira-agent");
    expect(asked.allowedTools).toEqual([]);
    expect(asked.message).toBe("Ana: Kira, ¿me ayudas con los roles?");
    expect(asked.context).toContain("You are Kira");
    expect(asked.context).toContain("Una kitsune guardiana");
    const posted = calls.find((c) => c.fn === "executeWebhook")!.args[2] as { content: string; username: string; avatarUrl: string };
    expect(posted).toMatchObject({ content: "¡Hola! Soy Kira, la guardiana del servidor.", username: "Kira", avatarUrl: "https://cdn.example.test/kira.png" });

    calls.length = 0;
    await message("Kira, otra cosa");
    expect(calls.filter((c) => c.fn === "agents.run")).toEqual([]);
    clockOffsetMs += 31_000;
    await message("Kira, otra cosa");
    expect(calls.filter((c) => c.fn === "agents.run").length).toBe(1);

    const intents = ((await (await request(WORKER, "GET", "/gateway/config")).json()) as { intents: number }).intents;
    expect(intents & INTENTS.MESSAGE_CONTENT).toBe(INTENTS.MESSAGE_CONTENT);
  });
});
