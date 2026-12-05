/**
 * kon-dc (community and roles): reaction-role modes, autorole delay, boost messages, the welcome
 * image card, self-assignable ranks and bulk role operations. Real Postgres (PGlite) with row
 * security, a fake Discord and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { statSvg } from "../../kons/kon-dc/dc.cards";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { reactionMode } from "../../kons/kon-dc/dc.extras";
import { registerDcExtension } from "../../kons/kon-dc/dc.extensions";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import { DiscordApiError, type DiscordRest, type DiscordSettings, type MemberRow } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 600_000 });

const GUILD = "171717171717171717";
const CHANNEL = "222222222222222222";
const MEMBER = "444444444444444444";
const OTHER = "555555555555555555";
const THIRD = "666666666666666666";
const GONE = "676767676767676767";
const MOD = "777777777777777777";
const BOT_ID = "999999999999999999";
const MSG = "890000000000000001";
// Roles by position: LOW 1 < MID 2 < MOD_ROLE 4 < BOT_ROLE 5 < HIGH 6.
const LOW = "310000000000000001";
const MID = "310000000000000002";
const MOD_ROLE = "310000000000000004";
const BOT_ROLE = "310000000000000005";
const HIGH = "310000000000000006";
const RED = "320000000000000001";
const BLUE = "320000000000000002";
const GREEN = "320000000000000003";
const BOOSTER = "330000000000000001";
const WORKER = { agent: ["kon:dc:gateway-config", "kon:dc:ingest-gateway-events"] };
const MANAGE_ROLES = String(1n << 28n);

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: BOT_ID,
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

/** The server's members as Discord pages them (by id): 450, a few bots, some with LOW already. */
const roster: MemberRow[] = Array.from({ length: 450 }, (_, i) => ({
  id: String(500000000000000000n + BigInt(i)),
  bot: i % 50 === 0,
  roles: i % 3 === 0 ? [LOW] : i % 3 === 1 ? [MID] : [],
}));
/** Members who left between the page and the role call. */
const left = new Set<string>([roster[7].id, GONE]);

const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 900000000000000000n;
const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      if (fn === "sendMessage") return { id: String(++messageSeq) };
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getMember") return { roles: args[1] === BOT_ID ? [BOT_ROLE] : [], nick: null, user: { id: args[1], name: "x", avatar: null } };
      if (fn === "guildCounts") return { members: 1204, online: 87, boosts: 7 };
      if (fn === "listRoles") {
        return [
          { id: GUILD, name: "@everyone", permissions: "0", position: 0, managed: false },
          { id: LOW, name: "Low", permissions: "0", position: 1, managed: false },
          { id: MID, name: "Mid", permissions: "0", position: 2, managed: false },
          { id: MOD_ROLE, name: "Mod", permissions: "0", position: 4, managed: false },
          { id: BOT_ROLE, name: "Bot", permissions: "0", position: 5, managed: true },
          { id: HIGH, name: "High", permissions: "0", position: 6, managed: false },
        ];
      }
      if (fn === "listMembers") {
        const after = (args[1] as string | undefined) ?? "0";
        const limit = Number(args[2] ?? 1000);
        return roster.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, limit);
      }
      if ((fn === "addRole" || fn === "removeRole") && left.has(args[1] as string)) throw new DiscordApiError(404, "/members", "Unknown Member");
      return undefined;
    };
  },
});

const bus = new EventEmitter();
const emitted: Array<{ event: string; data: unknown }> = [];
const events = {
  emit: (e: string, d: unknown) => {
    emitted.push({ event: e, data: d });
    bus.emit(e, d);
  },
  on: (e: string, h: (d: unknown) => void) => void bus.on(e, h),
};

let client: PGlite;
let engine: DcEngine;
let clockOffsetMs = 0;
let cardsOn = false;
const drawn: string[] = [];
/** Card pictures kept in memory; the "processor" turns anything into this JPEG. */
const cardFiles = new Map<string, Buffer>();
const CARD_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
let request: ReturnType<typeof requestAs>;
let app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> };

const now = () => Date.now() + clockOffsetMs;

async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 20_000): Promise<T> {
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

type Member = { id?: string; roles?: string[]; permissions?: string };
const memberOf = (m: Member = {}) => ({ user: { id: m.id ?? MEMBER, username: "ana", global_name: "Ana" }, roles: m.roles ?? [], ...(m.permissions ? { permissions: m.permissions } : {}) });

function sub(name: string, subcommand: string, options: Record<string, unknown> = {}, member?: Member) {
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: memberOf(member),
    data: { name, options: [{ type: 1, name: subcommand, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) }] },
  };
}

/** What the member reads: the direct answer, or the deferred edit. */
async function said(body: unknown): Promise<{ text: string; ephemeral: boolean }> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  const data =
    r.type === 4
      ? r.data
      : ((await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"))).args[1] as Record<string, unknown> | string);
  if (typeof data === "string") return { text: data, ephemeral: true };
  const embeds = (data.embeds as Array<{ title?: string; description?: string; footer?: { text?: string } }> | undefined) ?? [];
  return {
    text: [data.content, ...embeds.flatMap((e) => [e.title, e.description, e.footer?.text])].filter(Boolean).join("\n"),
    ephemeral: ((Number(data.flags) || 0) & 64) !== 0,
  };
}

async function enable(moduleId: string, config: Record<string, unknown>) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: true, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

async function disable(moduleId: string) {
  await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: false, config: {} });
}

async function gatewayEvent(t: string, d: Record<string, unknown>) {
  const r = await request(WORKER, "POST", "/gateway/events", { contract: 1, events: [{ t, s: 9, shard: [0, 1], receivedAt: new Date().toISOString(), d: { guild_id: GUILD, ...d } }] });
  expect(r.status).toBe(202);
  await settle();
}

/** Moves the clock and runs what is due; gives how many schedules ran. */
async function later(ms: number): Promise<number> {
  clockOffsetMs += ms;
  const n = await engine.tick();
  await settle();
  return n;
}

const roleCalls = (fn: "addRole" | "removeRole") => calls.filter((c) => c.fn === fn).map((c) => c.args[2]);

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
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never, events: events as never });
  const mounted = host.mount(
    createDcRouter(ctx, {
      settings: () => settings,
      rest: () => fakeRest,
      directAnswerMs: 2000,
      panelDebounceMs: 20,
      scheduleTickMs: 0,
      renderPng: async () => (cardsOn ? async (svg: string) => (drawn.push(svg), new Uint8Array([0x89, 0x50, 0x4e, 0x47])) : null),
      fetchImage: async () => null,
      processImage: async () => async () => CARD_JPEG,
      cardStore: {
        put: async (key, data) => void cardFiles.set(key, data),
        get: async (key) => cardFiles.get(key) ?? null,
        delete: async (key) => void cardFiles.delete(key),
      },
      twitch: null,
      now: () => new Date(now()),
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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Community" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  calls.length = 0;
});

// ── Reaction roles ──────────────────────────────────────────────────────────────────────────────

describe("kon-dc community: reaction-role modes", () => {
  const react = (t: "MESSAGE_REACTION_ADD" | "MESSAGE_REACTION_REMOVE", emoji: string, roles: string[] = []) =>
    gatewayEvent(t, {
      user_id: MEMBER,
      channel_id: CHANNEL,
      message_id: MSG,
      emoji: { name: emoji },
      ...(t === "MESSAGE_REACTION_ADD" ? { member: { user: { id: MEMBER, username: "ana" }, roles } } : {}),
    });
  const rule = (emoji: string, roleId: string, extra: Record<string, unknown> = {}) => ({ messageId: MSG, emoji, roleId, ...extra });

  it("keepOnRemove still reads as verify for normal bindings, and old settings stay valid", async () => {
    expect(reactionMode({ mode: "normal" }, true)).toBe("verify");
    expect(reactionMode({ mode: "drop" }, true)).toBe("drop");
    expect(reactionMode({ mode: "normal" }, false)).toBe("normal");
    await enable("reaction-roles", { rules: [rule("⭐", RED)], keepOnRemove: true });
    await react("MESSAGE_REACTION_ADD", "⭐");
    expect(roleCalls("addRole")).toEqual([RED]);
    await react("MESSAGE_REACTION_REMOVE", "⭐");
    expect(roleCalls("removeRole")).toEqual([]);
  });

  it("verify gives and never takes; drop takes; reversed takes on react and gives on unreact", async () => {
    await enable("reaction-roles", { rules: [rule("✅", RED, { mode: "verify" }), rule("🗑️", BLUE, { mode: "drop" }), rule("🔁", GREEN, { mode: "reversed" })] });
    await react("MESSAGE_REACTION_ADD", "✅");
    await react("MESSAGE_REACTION_REMOVE", "✅");
    expect(roleCalls("addRole")).toEqual([RED]);
    expect(roleCalls("removeRole")).toEqual([]);

    calls.length = 0;
    await react("MESSAGE_REACTION_ADD", "🗑️");
    await react("MESSAGE_REACTION_REMOVE", "🗑️");
    expect(roleCalls("removeRole")).toEqual([BLUE]);
    expect(roleCalls("addRole")).toEqual([]);

    calls.length = 0;
    await react("MESSAGE_REACTION_ADD", "🔁");
    expect(roleCalls("removeRole")).toEqual([GREEN]);
    await react("MESSAGE_REACTION_REMOVE", "🔁");
    expect(roleCalls("addRole")).toEqual([GREEN]);
  });

  it("unique takes the member's other roles of that message", async () => {
    await enable("reaction-roles", { rules: [rule("🔴", RED, { mode: "unique" }), rule("🔵", BLUE, { mode: "unique" }), rule("🟢", GREEN, { mode: "unique" })] });
    await react("MESSAGE_REACTION_ADD", "🔵", [RED, LOW]);
    expect(roleCalls("removeRole")).toEqual([RED]);
    expect(roleCalls("addRole")).toEqual([BLUE]);
    // The member's other reactions on that message come off, so it shows what they hold.
    expect(calls.filter((c) => c.fn === "removeReaction").map((c) => c.args[2])).toEqual(["🔴", "🟢"]);
    calls.length = 0;
    await react("MESSAGE_REACTION_REMOVE", "🔵");
    expect(roleCalls("removeRole")).toEqual([BLUE]);
  });

  it("limit refuses a role past N roles of that message", async () => {
    await enable("reaction-roles", { rules: [rule("🔴", RED, { mode: "limit", limit: 2 }), rule("🔵", BLUE, { mode: "limit", limit: 2 }), rule("🟢", GREEN, { mode: "limit", limit: 2 })] });
    await react("MESSAGE_REACTION_ADD", "🟢", [RED]);
    expect(roleCalls("addRole")).toEqual([GREEN]);
    calls.length = 0;
    await react("MESSAGE_REACTION_ADD", "🔵", [RED, GREEN]);
    expect(roleCalls("addRole")).toEqual([]);
    // The refused reaction is taken off.
    expect(calls.filter((c) => c.fn === "removeReaction").map((c) => [c.args[2], c.args[3]])).toEqual([["🔵", MEMBER]]);
  });

  it("temporary takes the role back after N minutes, even with the reaction still on", async () => {
    await enable("reaction-roles", { rules: [rule("⏳", RED, { mode: "temporary", minutes: 30 })] });
    await react("MESSAGE_REACTION_ADD", "⏳");
    expect(roleCalls("addRole")).toEqual([RED]);
    const schedules = await (await request("staff", "GET", `/guilds/${GUILD}/schedules`)).json();
    expect(JSON.stringify(schedules)).toContain(`rr-${MEMBER}-${RED}`);
    calls.length = 0;
    expect(await later(20 * 60_000)).toBe(0);
    expect(await later(11 * 60_000)).toBe(1);
    expect(calls.find((c) => c.fn === "removeRole")?.args).toEqual([GUILD, MEMBER, RED]);
    await disable("reaction-roles");
  });

  it("binding: the first choice on a message gives its role and is final", async () => {
    const reactAs = (who: string, t: "MESSAGE_REACTION_ADD" | "MESSAGE_REACTION_REMOVE", emoji: string) =>
      gatewayEvent(t, {
        user_id: who,
        channel_id: CHANNEL,
        message_id: MSG,
        emoji: { name: emoji },
        ...(t === "MESSAGE_REACTION_ADD" ? { member: { user: { id: who, username: "x" }, roles: [] } } : {}),
      });
    const config = { rules: [rule("🔴", RED, { mode: "binding" }), rule("🔵", BLUE, { mode: "binding" }), rule("🟢", GREEN, { mode: "binding" })], keepOnRemove: false };
    await enable("reaction-roles", config);

    await reactAs(MEMBER, "MESSAGE_REACTION_ADD", "🔵");
    expect(roleCalls("addRole")).toEqual([BLUE]);
    expect(calls.some((c) => c.fn === "removeReaction")).toBe(false);

    // Taking the reaction away keeps the role.
    calls.length = 0;
    await reactAs(MEMBER, "MESSAGE_REACTION_REMOVE", "🔵");
    expect(roleCalls("removeRole")).toEqual([]);

    // Saved settings again (as after a restart): the choice is still remembered, from kv.
    await enable("reaction-roles", config);
    calls.length = 0;
    await reactAs(MEMBER, "MESSAGE_REACTION_ADD", "🔴");
    expect(roleCalls("addRole")).toEqual([]);
    expect(roleCalls("removeRole")).toEqual([]);
    expect(calls.filter((c) => c.fn === "removeReaction").map((c) => [c.args[2], c.args[3]])).toEqual([["🔴", MEMBER]]);

    // The chosen emoji again changes nothing and stays on.
    calls.length = 0;
    await reactAs(MEMBER, "MESSAGE_REACTION_ADD", "🔵");
    expect(calls.filter((c) => c.fn === "addRole" || c.fn === "removeRole" || c.fn === "removeReaction")).toEqual([]);

    // Each member chooses once for themselves.
    calls.length = 0;
    await reactAs(OTHER, "MESSAGE_REACTION_ADD", "🟢");
    expect(calls.filter((c) => c.fn === "addRole").map((c) => [c.args[1], c.args[2]])).toEqual([[OTHER, GREEN]]);
    await disable("reaction-roles");
  });
});

// ── Auto role ───────────────────────────────────────────────────────────────────────────────────

describe("kon-dc community: autorole delay", () => {
  const join = (id: string) => gatewayEvent("GUILD_MEMBER_ADD", { user: { id, username: "nuevo" }, roles: [], premium_since: null });

  it("0 minutes still gives the roles as the member joins", async () => {
    await enable("autorole", { roleIds: [LOW] });
    await join(OTHER);
    expect(calls.find((c) => c.fn === "addRole")?.args).toEqual([GUILD, OTHER, LOW]);
  });

  it("a delay gives them later, and skips a member who left (404)", async () => {
    await enable("autorole", { roleIds: [LOW, MID], delayMinutes: 10 });
    await join(OTHER);
    await join(GONE);
    expect(roleCalls("addRole")).toEqual([]);
    expect(await later(5 * 60_000)).toBe(0);
    expect(await later(6 * 60_000)).toBe(2);
    const given = calls.filter((c) => c.fn === "addRole").map((c) => c.args);
    expect(given).toContainEqual([GUILD, OTHER, LOW]);
    expect(given).toContainEqual([GUILD, OTHER, MID]);
    // The member who left: one try, then nothing more.
    expect(given.filter((a) => a[1] === GONE)).toEqual([[GUILD, GONE, LOW]]);
    await disable("autorole");
  });

  it("waitForScreening gives the roles once the member accepts the rules, and only once", async () => {
    await enable("autorole", { roleIds: [LOW], waitForScreening: true });
    await gatewayEvent("GUILD_MEMBER_ADD", { user: { id: OTHER, username: "nuevo" }, roles: [], pending: true });
    expect(roleCalls("addRole")).toEqual([]);
    // An update still pending (a nickname, say) gives nothing.
    await gatewayEvent("GUILD_MEMBER_UPDATE", { guild_id: GUILD, user: { id: OTHER, username: "nuevo" }, roles: [], nick: "n", pending: true });
    expect(roleCalls("addRole")).toEqual([]);
    // The update that clears `pending` gives them; a second one does not again.
    await gatewayEvent("GUILD_MEMBER_UPDATE", { guild_id: GUILD, user: { id: OTHER, username: "nuevo" }, roles: [], pending: false });
    await gatewayEvent("GUILD_MEMBER_UPDATE", { guild_id: GUILD, user: { id: OTHER, username: "nuevo" }, roles: [], pending: false });
    expect(roleCalls("addRole")).toEqual([LOW]);
    // A member who joined without screening gets them at once.
    calls.length = 0;
    await gatewayEvent("GUILD_MEMBER_ADD", { user: { id: GONE, username: "otro" }, roles: [] });
    expect(roleCalls("addRole")).toEqual([LOW]);
    await disable("autorole");
  });
});

// ── Boosts ──────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc community: boost messages", () => {
  const update = (id: string, premiumSince: string | null) =>
    gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id, username: `u${id.slice(0, 2)}` }, roles: [], nick: null, premium_since: premiumSince });
  const sent = () => calls.filter((c) => c.fn === "sendMessage");

  it("thanks once on the change from not boosting to boosting, with a role and coins", async () => {
    await enable("boosts", { channelId: CHANNEL, roleId: BOOSTER, coins: 100 });
    await update(MEMBER, null);
    expect(sent()).toHaveLength(0);
    // A date long ago still counts: the bot saw the member not boosting first.
    const since = new Date(now() - 3 * 86_400_000).toISOString();
    await update(MEMBER, since);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].args).toEqual([CHANNEL, `🚀 <@${MEMBER}> just boosted the server! We now have 7 boosts.`]);
    expect(calls.find((c) => c.fn === "addRole")?.args).toEqual([GUILD, MEMBER, BOOSTER]);
    const economy = await (await request("staff", "GET", `/guilds/${GUILD}/economy?currency=coins`)).json();
    expect(JSON.stringify(economy.docs)).toContain(MEMBER);
    expect(emitted.some((e) => e.event === "dc:boost:started")).toBe(true);

    calls.length = 0;
    await update(MEMBER, since);
    expect(sent()).toHaveLength(0);
  });

  it("a first sighting counts only for a boost under 10 minutes old; the end takes the role", async () => {
    await update(OTHER, new Date(now() - 86_400_000).toISOString());
    expect(sent()).toHaveLength(0);
    await update(THIRD, new Date(now() - 2 * 60_000).toISOString());
    expect(sent()).toHaveLength(1);
    expect(sent()[0].args[1]).toContain(`<@${THIRD}>`);

    calls.length = 0;
    await update(MEMBER, null);
    expect(calls.find((c) => c.fn === "removeRole")?.args).toEqual([GUILD, MEMBER, BOOSTER]);
    expect(sent()).toHaveLength(0);
    await disable("boosts");
  });

  it("refuses settings that do nothing", async () => {
    const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/boosts`, { enabled: true, config: {} });
    expect(r.status).toBe(422);
  });
});

// ── Welcome card ────────────────────────────────────────────────────────────────────────────────

describe("kon-dc community: the welcome image card", () => {
  const join = () => gatewayEvent("GUILD_MEMBER_ADD", { user: { id: OTHER, username: "beto", global_name: "Beto" }, roles: [] });

  it("attaches a card with the member's name when the bot draws images", async () => {
    cardsOn = true;
    drawn.length = 0;
    await enable("welcome", { channelId: CHANNEL, card: true });
    await join();
    const msg = calls.find((c) => c.fn === "sendMessage")!.args[1] as { content: string; files: Array<{ name: string }> };
    expect(msg.content).toBe(`Welcome to the server, <@${OTHER}>!`);
    expect(msg.files[0].name).toBe("welcome.png");
    expect(drawn.at(-1)).toContain("Beto");
    expect(drawn.at(-1)).toContain("Member #1,204");
  });

  it("sends text only without a renderer, and without card: true", async () => {
    cardsOn = false;
    await join();
    expect(calls.find((c) => c.fn === "sendMessage")!.args).toEqual([CHANNEL, `Welcome to the server, <@${OTHER}>!`]);
    cardsOn = true;
    calls.length = 0;
    await enable("welcome", { channelId: CHANNEL });
    await join();
    expect(calls.find((c) => c.fn === "sendMessage")!.args).toEqual([CHANNEL, `Welcome to the server, <@${OTHER}>!`]);
    cardsOn = false;
    await disable("welcome");
  });

  it("with no look set, the card is the one it always was", async () => {
    cardsOn = true;
    drawn.length = 0;
    await enable("welcome", { channelId: CHANNEL, card: true });
    await join();
    expect(drawn.at(-1)).toBe(statSvg({ title: "Welcome to the server!", value: "Beto", subtitle: "Member #1,204", user: { id: OTHER, name: "Beto", avatar: null } }, null));
    cardsOn = false;
    await disable("welcome");
  });

  it("the server's title, subtitle, colours, gallery background and avatar shape; text escaped", async () => {
    cardsOn = true;
    drawn.length = 0;
    await enable("welcome", {
      channelId: CHANNEL,
      card: true,
      cardTitle: "<b>{user}</b> joined{server}",
      cardSubtitle: "You are number {count}",
      cardAccent: "#ff8800",
      cardText: "#fafafa",
      cardBackdrop: "aurora",
      cardOverlay: 55,
      cardAvatar: "rounded",
    });
    await join();
    const svg = drawn.at(-1)!;
    expect(svg).toContain("&lt;b&gt;Beto&lt;/b&gt; joined");
    expect(svg).not.toContain("<b>");
    expect(svg).toContain("You are number 1,204");
    expect(svg).toContain('fill="#ff8800"');
    expect(svg).toContain('fill="#fafafa"');
    expect(svg).toContain('url(#bd-clip)');
    expect(svg).toContain('fill-opacity="0.55"/>');
    expect(svg).toMatch(/<clipPath id="av"><rect /);
    // Settings that are not a colour, a gallery entry or a shape are refused.
    for (const bad of [{ cardAccent: "orange" }, { cardBackdrop: "lava" }, { cardAvatar: "star" }, { cardOverlay: 101 }, { cardTitle: "x".repeat(61) }]) {
      const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/welcome`, { enabled: true, config: { channelId: CHANNEL, card: true, ...bad } });
      expect(r.status, JSON.stringify(bad)).toBe(422);
    }
    cardsOn = false;
    await disable("welcome");
  });

  it("/welcome-image appears only with the card picture on; a free server is told why, the card stays as it was", async () => {
    const commands = async () => ((await (await request("staff", "GET", `/guilds/${GUILD}/commands`)).json()).docs as Array<{ name: string; options?: Array<{ name: string; type: number }> }>).map((c) => c.name);
    await enable("welcome", { channelId: CHANNEL, card: true });
    expect(await commands()).not.toContain("welcome-image");
    await enable("welcome", { channelId: CHANNEL, card: true, cardImage: true });
    expect(await commands()).toContain("welcome-image");
    const attach = (who: Member) => ({
      type: 2,
      id: "1",
      token: "interaction-token",
      guild_id: GUILD,
      channel_id: CHANNEL,
      member: memberOf(who),
      data: {
        name: "welcome-image",
        options: [{ name: "image", type: 11, value: "930000000000000001" }],
        resolved: { attachments: { "930000000000000001": { url: "https://cdn.discordapp.com/attachments/1/2/bg.png" } } },
      },
    });
    expect((await said(attach({}))).text).toBe("Only the staff (Manage Server) can do that.");
    const staff = { permissions: String(1 << 5) };
    expect((await said(attach(staff))).text).toBe("Custom background pictures need the Plus or Pro plan on this server.");
    expect((await said({ ...attach(staff), data: { name: "welcome-image", options: [] } })).text).toBe("Attach a picture, or remove the current one.");
    cardsOn = true;
    drawn.length = 0;
    await join();
    expect(drawn.at(-1)).toBe(statSvg({ title: "Welcome to the server!", value: "Beto", subtitle: "Member #1,204", user: { id: OTHER, name: "Beto", avatar: null } }, null));
    cardsOn = false;
    await disable("welcome");
  });
});

describe("kon-dc community: the admin's welcome card picture", () => {
  const path = `/guilds/${GUILD}/cards/welcome-picture`;
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const form = (bytes: Uint8Array, type = "image/png") => {
    const f = new FormData();
    f.append("file", new File([bytes], "bg.png", { type }));
    return f;
  };

  it("uploads, previews and removes it; free servers, bad files and outsiders are refused", async () => {
    expect((await request("staff", "GET", path)).status).toBe(404);
    // Free: the same refusal as /welcome-image, nothing kept.
    let r = await request("staff", "PUT", path, form(PNG));
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatchObject({ code: "CONFLICT", message: "Custom background pictures need the Plus or Pro plan on this server." });
    expect(cardFiles.size).toBe(0);

    const remove = registerDcExtension({ name: "community-test-card-plan", cardImagesAllowed: (g) => g === GUILD }, () => undefined);
    try {
      // Checked by the bytes, not the name or type the browser gave.
      r = await request("staff", "PUT", path, form(new Uint8Array(Buffer.from("MZ not a picture")), "image/png"));
      expect(r.status).toBe(422);
      expect((await request("staff", "PUT", path, new FormData())).status).toBe(422);
      const big = new Uint8Array(1024 * 1024 + 1);
      big.set(PNG);
      expect((await request("staff", "PUT", path, form(big))).status).toBe(422);
      expect((await request("staff", "PUT", path, form(new Uint8Array(1024 * 1024 + 128 * 1024)))).status).toBe(413);
      expect(cardFiles.size).toBe(0);

      // Only the team: a signed-in member without a role, or nobody, never uploads or reads it.
      expect((await request("anon", "PUT", path, form(PNG))).status).toBe(401);
      expect((await request("member", "PUT", path, form(PNG))).status).toBe(403);

      r = await request("staff", "PUT", path, form(PNG));
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ saved: true });
      expect([...cardFiles.keys()]).toEqual([`private/kon-dc/cards/${GUILD}/welcome.jpg`]);
      const got = await request("staff", "GET", path);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-type")).toBe("image/jpeg");
      expect(got.headers.get("cache-control")).toBe("private, no-store");
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(CARD_JPEG);
      expect((await request("member", "GET", path)).status).toBe(403);
      // An unknown server is a 404, never a picture of another one.
      expect((await request("staff", "PUT", `/guilds/181818181818181818/cards/welcome-picture`, form(PNG))).status).toBe(404);

      expect((await request("staff", "DELETE", path)).status).toBe(204);
      expect(cardFiles.size).toBe(0);
      expect((await request("staff", "GET", path)).status).toBe(404);
      expect((await request("staff", "DELETE", path)).status).toBe(204);
    } finally {
      remove();
    }
  });
});

// ── Ranks ───────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc community: self-assignable ranks", () => {
  const ranks = [
    { roleId: RED, name: "Red team" },
    { roleId: BLUE, name: "Blue team" },
    { roleId: GREEN, name: "Gamers" },
  ];

  it("lists, joins by autocomplete value or name, and leaves", async () => {
    await enable("ranks", { ranks });
    const list = await said(sub("ranks", "list", {}, { roles: [BLUE] }));
    expect(list.ephemeral).toBe(true);
    expect(list.text).toContain("✅ **Blue team**");
    expect(list.text).toContain("▫️ **Red team**");

    const auto = await (
      await signed({ ...sub("ranks", "join"), type: 4, data: { name: "ranks", options: [{ type: 1, name: "join", options: [{ type: 3, name: "rank", value: "team", focused: true }] }] } })
    ).json();
    expect(auto.data.choices).toEqual([
      { name: "Red team", value: RED },
      { name: "Blue team", value: BLUE },
    ]);

    expect((await said(sub("ranks", "join", { rank: RED }))).text).toBe("You joined **Red team**.");
    expect(calls.find((c) => c.fn === "addRole")?.args).toEqual([GUILD, MEMBER, RED]);
    expect((await said(sub("ranks", "join", { rank: "gamers" }, { roles: [RED] }))).text).toBe("You joined **Gamers**.");
    expect((await said(sub("ranks", "join", { rank: RED }, { roles: [RED] }))).text).toBe("You are already in **Red team**.");
    expect((await said(sub("ranks", "join", { rank: "Purple" }))).text).toBe("There is no rank with that name: /ranks list shows them.");
    expect((await said(sub("ranks", "leave", { rank: RED }, { roles: [RED] }))).text).toBe("You left **Red team**.");
    expect(calls.find((c) => c.fn === "removeRole")?.args).toEqual([GUILD, MEMBER, RED]);
    expect((await said(sub("ranks", "leave", { rank: RED }))).text).toBe("You are not in **Red team**.");
  });

  it("exclusive: joining one leaves the others", async () => {
    await enable("ranks", { ranks, exclusive: true });
    const r = await said(sub("ranks", "join", { rank: GREEN }, { roles: [RED, BLUE, LOW] }));
    expect(r.text).toBe("You joined **Gamers** and left **Red team**, **Blue team**.");
    expect(roleCalls("addRole")).toEqual([GREEN]);
    expect(roleCalls("removeRole")).toEqual([RED, BLUE]);
    await disable("ranks");
  });
});

// ── Bulk roles ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc community: /roleall", () => {
  const mod = { id: MOD, roles: [MOD_ROLE], permissions: MANAGE_ROLES };

  it("is staff only, and refuses a role above the bot's or the member's highest", async () => {
    await enable("role-tools", {});
    expect((await said(sub("roleall", "add", { role: LOW }))).text).toBe("Only the staff (Manage Roles) can do that.");
    expect((await said(sub("roleall", "add", { role: HIGH }, mod))).text).toBe("That role is above my highest role: move my role above it first.");
    expect((await said(sub("roleall", "add", { role: MOD_ROLE }, mod))).text).toBe("You can only give roles below your highest role.");
    expect((await said(sub("roleall", "add", { role: GUILD }, mod))).text).toBe("That role cannot be given.");
    expect((await said(sub("roleall", "status", {}, mod))).text).toBe("No bulk role change yet.");
  });

  it("gives a role to the humans in chunks of 200, skipping who has it or left, and says when done", async () => {
    const started = await said(sub("roleall", "add", { role: LOW, who: "humans" }, mod));
    expect(started.text).toBe(`Started: Giving <@&${LOW}>, about 200 members a run. /roleall status shows how far it is.`);
    expect((await said(sub("roleall", "add", { role: MID }, mod))).text).toBe("A bulk role change is already running: /roleall status shows it, /roleall cancel stops it.");

    calls.length = 0;
    expect(await later(0)).toBe(1);
    expect(calls.filter((c) => c.fn === "listMembers").map((c) => c.args[1])).toEqual([undefined]);
    expect((await said(sub("roleall", "status", {}, mod))).text).toMatch(/still running · 200 members read/);

    // The next chunks follow ~2 s apart (on the test clock; real time passes too, so no exact counts).
    calls.length = 0;
    for (let i = 0; i < 6 && !calls.some((c) => c.fn === "sendMessage"); i++) await later(2500);
    expect(calls.filter((c) => c.fn === "listMembers").map((c) => c.args[1])).toEqual([roster[199].id, roster[399].id]);
    // The summary goes to the channel the command came from.
    expect(calls.find((c) => c.fn === "sendMessage")?.args[0]).toBe(CHANNEL);
    const given = calls.filter((c) => c.fn === "addRole").map((c) => c.args);
    expect(given.every((a) => a[2] === LOW && !roster.find((m) => m.id === a[1])!.bot)).toBe(true);
    const humansWithout = roster.filter((m) => !m.bot && !m.roles.includes(LOW));
    const changed = humansWithout.filter((m) => !left.has(m.id)).length;
    const status = await said(sub("roleall", "status", {}, mod));
    expect(status.text).toContain(`finished · 450 members read, ${changed} changed, 0 failed`);
    expect(emitted.some((e) => e.event === "dc:roleall:ended")).toBe(true);
    expect(await later(10_000)).toBe(0);
  });

  it("removes only from members who have another role, and can be cancelled", async () => {
    await said(sub("roleall", "remove", { role: LOW, has_role: MID }, mod));
    calls.length = 0;
    for (let i = 0; i < 4; i++) await later(2500);
    expect((await said(sub("roleall", "status", {}, mod))).text).toContain("finished · 450 members read, 0 changed");
    // Nobody in the roster has both: nothing to take.
    expect(roleCalls("removeRole")).toEqual([]);

    await said(sub("roleall", "remove", { role: MID, who: "bots" }, mod));
    expect((await said(sub("roleall", "cancel", {}, mod))).text).toBe("Cancelled. 0 members were changed.");
    calls.length = 0;
    expect(await later(5000)).toBe(0);
    expect(roleCalls("removeRole")).toEqual([]);
    expect((await said(sub("roleall", "status", {}, mod))).text).toContain("cancelled by the staff");
  });
});
