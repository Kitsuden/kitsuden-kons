/**
 * kon-dc (rewards block): XP for reactions, channel multipliers, weekly and monthly leaderboards
 * with a winners post, /xp-reset in batches, members' rank card colours; giveaway entry
 * requirements (account age, messages, roles that may not enter); suggestion verdicts. Real
 * Postgres (PGlite) with row security, a fake Discord and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { INTENTS } from "../../kons/kon-dc/dc.contract";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import type { DiscordRest, DiscordSettings } from "../../kons/kon-dc/dc.rest";
import { accountCreatedAt, hexColour, isoWeekOf, periodCurrency, xpMultiplier } from "../../kons/kon-dc/dc.rewards";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, sqlAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

const GUILD = "171717171717171717";
const CHANNEL = "222222222222222222";
const QUIET = "222222222222222223";
const WINNERS = "222222222222222224";
const SUGGESTIONS = "232323232323232323";
const APPROVED = "232323232323232324";
const DENIED = "232323232323232325";
const THREAD = "232323232323232399";
const DM = "242424242424242424";
const VIP = "333333333333333336";
const BANNED = "333333333333333337";
const EXCLUDED = "333333333333333338";
const SUGGESTION_STAFF = "333333333333333339";
const MEMBER = "444444444444444444";
const AUTHOR = "444444444444444445";
const OTHER = "444444444444444446";
const GA_USER = "455555555555555555";
const STAFF_PERMS = String(1 << 5);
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
const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      if (fn === "sendMessage") return { id: String(++messageSeq) };
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getMember") return { roles: args[1] === AUTHOR ? [VIP] : [], nick: null };
      if (fn === "getMessage") {
        return { id: args[1], channelId: args[0], authorId: AUTHOR, authorName: "autora", authorAvatar: null, authorBot: false, content: "", timestamp: new Date().toISOString(), attachments: [], embeds: [], reactions: [] };
      }
      if (fn === "createThread") return { id: THREAD };
      if (fn === "openDm") return DM;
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
let request: ReturnType<typeof requestAs>;
let app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> };
const now = () => new Date(Date.now() + clockOffsetMs);

async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 5000): Promise<T> {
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

interface Who {
  id?: string;
  roles?: string[];
  permissions?: string;
}

const memberOf = (who: Who = {}) => ({ user: { id: who.id ?? MEMBER, username: "ana", global_name: "Ana" }, roles: who.roles ?? [], permissions: who.permissions ?? "0" });

function command(name: string, options: Record<string, unknown> = {}, who?: Who, subcommand?: string) {
  const list = Object.entries(options).map(([n, value]) => ({ name: n, value }));
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: memberOf(who),
    data: { name, options: subcommand ? [{ type: 1, name: subcommand, options: list }] : list },
  };
}

function component(customId: string, who?: Who) {
  return {
    type: 3,
    id: "2",
    token: "component-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    message: { id: "800000000000000001" },
    member: memberOf(who),
    data: { custom_id: customId, component_type: 2 },
  };
}

type Payload = { content?: string; embeds?: Array<{ title?: string; description?: string; color?: number; fields?: Array<{ name: string; value: string }> }>; components?: Array<{ components: Array<{ custom_id: string; label: string }> }>; flags?: number };

/** The answer's body: the direct one, or the deferred edit. */
async function answer(body: unknown): Promise<Payload> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  if (r.type === 4 || r.type === 7) return r.data as Payload;
  const edit = await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"));
  const data = edit.args[1];
  return typeof data === "string" ? { content: data } : (data as Payload);
}

async function said(body: unknown): Promise<string> {
  const p = await answer(body);
  return [p.content, ...(p.embeds ?? []).flatMap((e) => [e.title, e.description])].filter(Boolean).join("\n");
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

let seq = 870000000000000000n;
const message = (author: string, channel = CHANNEL, roles: string[] = []) =>
  gatewayEvent("MESSAGE_CREATE", { channel_id: channel, id: String(++seq), content: "hola", author: { id: author, username: "u" }, member: { roles } });
const react = (user: string, opts: { bot?: boolean; channel?: string; roles?: string[] } = {}) =>
  gatewayEvent("MESSAGE_REACTION_ADD", {
    user_id: user,
    channel_id: opts.channel ?? CHANNEL,
    message_id: "860000000000000001",
    emoji: { name: "👍" },
    member: { user: { id: user, username: "u", bot: opts.bot ?? false }, roles: opts.roles ?? [] },
  });

async function balance(userId: string, currency = "xp"): Promise<number> {
  const rows = await sqlAs<{ balance: string }>(client, "staff", `SELECT balance FROM dc_wallets WHERE guild_id = $1 AND user_id = $2 AND currency = $3`, [GUILD, userId, currency]);
  return Number(rows[0]?.balance ?? 0);
}

async function holders(currency = "xp"): Promise<number> {
  const rows = await sqlAs<{ n: string }>(client, "staff", `SELECT count(*) AS n FROM dc_wallets WHERE guild_id = $1 AND currency = $2 AND balance > 0`, [GUILD, currency]);
  return Number(rows[0]?.n ?? 0);
}

const gatewayIntents = async () => ((await (await request(WORKER, "GET", "/gateway/config")).json()) as { intents: number }).intents;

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
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never, events: events as never });
  const mounted = host.mount(
    createDcRouter(ctx, {
      settings: () => settings,
      rest: () => fakeRest,
      directAnswerMs: 2000,
      panelDebounceMs: 20,
      scheduleTickMs: 0,
      renderPng: null,
      twitch: null,
      now,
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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Rewards plus" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  calls.length = 0;
});

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc rewards: the pure parts", () => {
  it("names ISO weeks and months as currencies the wallet table accepts", () => {
    expect(isoWeekOf(new Date("2026-12-04T12:00:00Z"))).toBe("2026-49");
    // 3 January 2021 (a Sunday) is still in 2020's week 53; 30 December 2024 (a Monday) is 2025's week 1.
    expect(isoWeekOf(new Date("2021-01-03T23:00:00Z"))).toBe("2020-53");
    expect(isoWeekOf(new Date("2024-12-30T00:00:00Z"))).toBe("2025-01");
    expect(periodCurrency("week", new Date("2026-12-04T00:00:00Z"))).toBe("xp-w-2026-49");
    expect(periodCurrency("month", new Date("2026-01-31T23:59:59Z"))).toBe("xp-m-2026-01");
    for (const c of [periodCurrency("week", new Date()), periodCurrency("month", new Date())]) expect(c).toMatch(/^[a-z0-9_-]{1,32}$/);
  });

  it("multiplies the highest role multiplier by the channel's, at most ×10", () => {
    const config = {
      multipliers: [
        { roleId: VIP, multiplier: 2 },
        { roleId: BANNED, multiplier: 4 },
      ],
      channelMultipliers: [
        { channelId: CHANNEL, multiplier: 3 },
        { channelId: QUIET, multiplier: 0 },
      ],
    };
    expect(xpMultiplier(config, [VIP], CHANNEL)).toBe(6);
    expect(xpMultiplier(config, [VIP, BANNED], CHANNEL)).toBe(10);
    expect(xpMultiplier(config, [VIP], QUIET)).toBe(0);
    expect(xpMultiplier(config, [], WINNERS)).toBe(1);
    expect(xpMultiplier(config, [VIP], null)).toBe(2);
  });

  it("reads colours with a fixed pattern and account ages from ids", () => {
    expect(hexColour("ff8800")).toBe("#ff8800");
    expect(hexColour(" #FF8800 ")).toBe("#ff8800");
    expect(hexColour("red")).toBeNull();
    expect(hexColour("#ff880")).toBeNull();
    expect(hexColour("#ff8800;x")).toBeNull();
    // Discord's own example: 175928847299117063 was made on 2016-04-30.
    expect(new Date(accountCreatedAt("175928847299117063")).toISOString()).toBe("2016-04-30T11:18:25.796Z");
    expect(accountCreatedAt("nope")).toBe(0);
  });
});

// ── Levels ──────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc rewards: levels", () => {
  it("reaction XP is off by default and asks for no intent; on, it pays the reactor once per cooldown", async () => {
    await enable("leveling", { cooldownSeconds: 0 });
    expect((await gatewayIntents()) & INTENTS.GUILD_MESSAGE_REACTIONS).toBe(0);
    await react(OTHER);
    expect(await balance(OTHER)).toBe(0);

    await enable("leveling", { cooldownSeconds: 0, reactionXp: 15, reactionCooldownSeconds: 30 });
    expect((await gatewayIntents()) & INTENTS.GUILD_MESSAGE_REACTIONS).toBe(INTENTS.GUILD_MESSAGE_REACTIONS);
    await react(OTHER);
    expect(await balance(OTHER)).toBe(15);
    await react(OTHER);
    expect(await balance(OTHER)).toBe(15);
    clockOffsetMs += 31_000;
    await react(OTHER);
    expect(await balance(OTHER)).toBe(30);
    // Bots and ignored channels give nothing; neither does the message author in reactor mode.
    clockOffsetMs += 31_000;
    await react("888888888888888888", { bot: true });
    expect(await balance("888888888888888888")).toBe(0);
    expect(calls.some((c) => c.fn === "getMessage")).toBe(false);
  });

  it("in author mode the message's author gets it, with their roles and the channel's multiplier; not for reacting to yourself", async () => {
    await enable("leveling", {
      cooldownSeconds: 0,
      reactionXp: 15,
      reactionXpTo: "author",
      reactionCooldownSeconds: 0,
      multipliers: [{ roleId: VIP, multiplier: 2 }],
      channelMultipliers: [{ channelId: CHANNEL, multiplier: 3 }],
    });
    const before = await balance(AUTHOR);
    calls.length = 0;
    await react(MEMBER);
    expect(calls.find((c) => c.fn === "getMessage")!.args).toEqual([CHANNEL, "860000000000000001"]);
    // AUTHOR has VIP (×2) in CHANNEL (×3): 15 × 6.
    expect((await balance(AUTHOR)) - before).toBe(90);
    await react(AUTHOR);
    expect((await balance(AUTHOR)) - before).toBe(90);
  });

  it("channel multipliers combine with role ones for messages; a 0 channel gives none", async () => {
    await enable("leveling", {
      cooldownSeconds: 0,
      xpPerMessage: 10,
      multipliers: [{ roleId: VIP, multiplier: 2 }],
      channelMultipliers: [
        { channelId: CHANNEL, multiplier: 3 },
        { channelId: QUIET, multiplier: 0 },
      ],
    });
    const start = await balance(MEMBER);
    await message(MEMBER, CHANNEL, [VIP]);
    expect((await balance(MEMBER)) - start).toBe(60);
    await message(MEMBER, QUIET, [VIP]);
    expect((await balance(MEMBER)) - start).toBe(60);
    await message(MEMBER, WINNERS, [VIP]);
    expect((await balance(MEMBER)) - start).toBe(80);
    await message(MEMBER, WINNERS);
    expect((await balance(MEMBER)) - start).toBe(90);
  });

  it("every grant also counts for the week and the month; /levels period shows them, /levels alone stays all-time", async () => {
    const week = periodCurrency("week", now());
    const month = periodCurrency("month", now());
    const w0 = await balance(MEMBER, week);
    await message(MEMBER, WINNERS);
    expect((await balance(MEMBER, week)) - w0).toBe(10);
    expect(await balance(MEMBER, month)).toBeGreaterThanOrEqual(await balance(MEMBER, week));

    const weekly = await said(command("levels", { period: "week" }));
    expect(weekly).toContain("Levels this week");
    expect(weekly).toContain(`<@${MEMBER}> — ${new Intl.NumberFormat("en-US").format(await balance(MEMBER, week))} XP earned`);
    expect(await said(command("levels", { period: "month" }))).toContain("Levels this month");
    const all = await said(command("levels"));
    expect(all).toContain("🏆 Levels");
    expect(all).toContain(`<@${MEMBER}> — level`);

    // A staff take comes off the period too.
    const before = await balance(MEMBER, week);
    expect(await said(command("xp", { member: MEMBER, amount: -5 }, { permissions: STAFF_PERMS }))).toMatch(new RegExp(`^<@${MEMBER}> has [\\d,]+ XP \\(level \\d+\\)\\.$`));
    expect(await balance(MEMBER, week)).toBe(before - 5);
    // The short-lived `/xp give` shape still gives.
    expect(await said(command("xp", { member: MEMBER, amount: 5 }, { permissions: STAFF_PERMS }, "give"))).toMatch(/XP \(level \d+\)\.$/);
    expect(await balance(MEMBER, week)).toBe(before);
  });

  it("members choose their rank card colours (validated), staff can turn it off", async () => {
    expect(await said(command("rank-style", { color: "red" }))).toBe("Write a colour as #rrggbb, e.g. #ff8800.");
    expect(await said(command("rank-style", {}))).toBe("Give a colour, a background, or reset.");
    expect(await said(command("rank-style", { color: "FF8800" }))).toBe("Your rank card now uses #ff8800.");
    expect(await said(command("rank-style", { background: "#101010" }))).toBe("Your rank card now uses #ff8800 · #101010.");
    const viewed = await answer(command("rank"));
    expect(viewed.content).toMatch(/^Level \d+ · [\d,]+ XP$/);
    expect(viewed.embeds![0].color).toBe(0xff8800);
    // The short-lived `/rank style` shape still sets colours.
    expect(await said(command("rank", { color: "#ff8800" }, {}, "style"))).toBe("Your rank card now uses #ff8800 · #101010.");
    // Someone else's card wears their colours, not the viewer's.
    expect((await answer(command("rank", { member: OTHER }))).embeds![0].color).toBe(0x5865f2);
    expect(await said(command("rank-style", { reset: true }))).toBe("Your rank card is back to the server's colours.");
    expect((await answer(command("rank"))).embeds![0].color).toBe(0x5865f2);

    await said(command("rank-style", { color: "#00ff00" }));
    const cmds = async () => (await (await request("staff", "GET", `/guilds/${GUILD}/commands`)).json()).docs as Array<{ name: string; options?: Array<{ name: string; type: number }> }>;
    // `/rank [member]` never changes shape; the colours are `/rank-style`, only while members may choose.
    expect((await cmds()).find((c) => c.name === "rank")!.options!.map((o) => [o.name, o.type])).toEqual([["member", 6]]);
    expect((await cmds()).some((c) => c.name === "rank-style")).toBe(true);
    await enable("leveling", { cooldownSeconds: 0, memberStyles: false });
    expect((await cmds()).find((c) => c.name === "rank")!.options!.map((o) => [o.name, o.type])).toEqual([["member", 6]]);
    expect((await cmds()).some((c) => c.name === "rank-style")).toBe(false);
    // A `/rank-style` Discord still shows until the next sync is no module's command now.
    expect(await said(command("rank-style", { color: "#00ff00" }))).toBe("This command is not active on this server.");
    expect(await said(command("rank", { color: "#00ff00" }, {}, "style"))).toBe("Rank card colours are set by the server here.");
    expect((await answer(command("rank"))).embeds![0].color).toBe(0x5865f2);
  });

  it("/rank-style keeps its shape; /rank-theme sets the look and refuses a picture without the plan", async () => {
    await enable("leveling", { cooldownSeconds: 0 });
    const cmds = async () => (await (await request("staff", "GET", `/guilds/${GUILD}/commands`)).json()).docs as Array<{ name: string; options?: Array<{ name: string; type: number; choices?: unknown[] }> }>;
    const shape = (c: { options?: Array<{ name: string; type: number }> } | undefined) => c?.options?.map((o) => [o.name, o.type]);
    // An owner rule: `/rank-style`'s options never change.
    expect(shape((await cmds()).find((c) => c.name === "rank-style"))).toEqual([["color", 3], ["background", 3], ["reset", 5]]);
    const theme = (await cmds()).find((c) => c.name === "rank-theme");
    expect(shape(theme)).toEqual([["background", 3], ["opacity", 4], ["avatar", 3], ["image", 11], ["reset", 5]]);
    expect(theme!.options![0].choices).toHaveLength(13);

    expect(await said(command("rank-theme", {}))).toBe("Choose a background, an opacity, an avatar shape or a picture, or reset.");
    expect(await said(command("rank-theme", { background: "lava" }))).toBe("Choose a background from the list.");
    expect(await said(command("rank-theme", { opacity: 101 }))).toBe("The opacity is a whole number from 0 to 100.");
    expect(await said(command("rank-theme", { avatar: "star" }))).toBe("Choose circle or rounded for the avatar.");
    expect(await said(command("rank-theme", { background: "aurora", opacity: 40, avatar: "rounded" }))).toBe("Your rank card's look is saved: see it with /rank.");
    const stored = await sqlAs<{ value: unknown }>(client, "staff", `SELECT value FROM dc_kv WHERE guild_id = $1 AND key LIKE $2`, [GUILD, `%theme:${MEMBER}`]);
    expect(JSON.stringify(stored.map((r) => r.value))).toContain("aurora");

    // A picture is a paid feature: on a free server it is refused and nothing changes.
    const withImage = {
      ...command("rank-theme", {}),
      data: {
        name: "rank-theme",
        options: [{ name: "image", type: 11, value: "930000000000000002" }],
        resolved: { attachments: { "930000000000000002": { url: "https://cdn.discordapp.com/attachments/1/2/me.png" } } },
      },
    };
    expect(await said(withImage)).toBe("Custom background pictures need the Plus or Pro plan on this server.");
    // /rank still answers (an embed without a renderer).
    expect((await answer(command("rank"))).content).toMatch(/^Level \d+ · [\d,]+ XP$/);
    expect(await said(command("rank-theme", { reset: true }))).toBe("Your rank card is back to the server's look.");

    // The server's default rank look is a setting; nonsense is refused.
    await enable("leveling", { cooldownSeconds: 0, cardBackdrop: "grid", cardOverlay: 60, cardAvatar: "rounded", cardText: "#ffffff" });
    const bad = await request("staff", "PUT", `/guilds/${GUILD}/modules/leveling`, { enabled: true, config: { cardBackdrop: "lava" } });
    expect(bad.status).toBe(422);
    // Members who may not choose do not get /rank-theme.
    await enable("leveling", { cooldownSeconds: 0, memberStyles: false });
    expect((await cmds()).some((c) => c.name === "rank-theme")).toBe(false);
    await enable("leveling", { cooldownSeconds: 0 });
  });

  it("/xp-reset asks to confirm, checks the clicker, and takes everyone back to 0 in batches", async () => {
    await enable("leveling", { cooldownSeconds: 0 });
    // 650 members with XP: more than one batch (5 pages of 100).
    await sqlAs(
      client,
      "staff",
      `INSERT INTO dc_wallets (guild_id, user_id, currency, balance) SELECT $1, (500000000000000000 + n)::text, 'xp', n FROM generate_series(1, 650) AS n`,
      [GUILD]
    );
    const week = periodCurrency("week", now());
    expect(await holders()).toBeGreaterThan(650);
    expect(await holders(week)).toBeGreaterThan(0);

    expect(await said(command("xp-reset"))).toBe("Only the staff (Manage Server) can do that.");
    const prompt = await answer(command("xp-reset", {}, { permissions: STAFF_PERMS }));
    expect(prompt.content).toContain("**every member's XP**");
    const [yes, no] = prompt.components![0].components;
    expect(yes.custom_id).toMatch(/^dc:leveling:reset-yes-\d+$/);
    expect(no.custom_id).toBe("dc:leveling:reset-no");

    expect(await said(component(no.custom_id, { permissions: STAFF_PERMS }))).toBe("Nothing was reset.");
    expect(await said(component(yes.custom_id))).toBe("Only the staff (Manage Server) can do that.");
    expect(await said(component(yes.custom_id, { permissions: STAFF_PERMS }))).toBe("Resetting everyone's XP. I will say here when it is done.");
    expect(await said(component(yes.custom_id, { permissions: STAFF_PERMS }))).toBe("A reset started a moment ago.");

    calls.length = 0;
    await engine.tick();
    await settle();
    // The first batch took 500; the rest waits for the next run.
    const left = await holders();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(660);
    expect(calls.some((c) => c.fn === "sendMessage")).toBe(false);

    await engine.tick();
    await settle();
    expect(await holders()).toBe(0);
    expect(await holders(week)).toBe(0);
    const notice = calls.find((c) => c.fn === "sendMessage")!;
    expect(notice.args[0]).toBe(CHANNEL);
    expect(notice.args[1]).toMatch(/^XP reset: [\d,]+ members are back to 0\.$/);
    expect(emitted.some((e) => e.event === "dc:levels:reset")).toBe(true);

    // An old prompt's button no longer works.
    clockOffsetMs += 301_000;
    expect(await said(component(yes.custom_id, { permissions: STAFF_PERMS }))).toBe("This confirmation expired: run /xp-reset again.");
  });

  it("posts the week's top XP on Monday in the winners channel, once", async () => {
    await enable("leveling", { cooldownSeconds: 0, periodWinnersChannelId: WINNERS });
    await said(command("xp", { member: OTHER, amount: 100_000 }, { permissions: STAFF_PERMS }, "give"));
    // The recurring schedule is set up on a tick, then the clock goes to next Monday 00:06 UTC.
    await engine.tick();
    await settle();
    const t = now();
    const days = (8 - t.getUTCDay()) % 7 || 7;
    clockOffsetMs += Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + days, 0, 6) - t.getTime();
    calls.length = 0;
    await engine.tick();
    await settle();
    const posts = calls.filter((c) => c.fn === "sendMessage" && c.args[0] === WINNERS).map((c) => (c.args[1] as Payload).embeds![0]);
    const weekly = posts.find((e) => e.title === "🏆 Most XP last week")!;
    expect(weekly.description).toContain(`🥇 <@${OTHER}> — 100,000 XP earned`);
    calls.length = 0;
    await engine.tick();
    await settle();
    expect(calls.some((c) => c.fn === "sendMessage" && c.args[0] === WINNERS)).toBe(false);
  });
});

// ── Giveaways ───────────────────────────────────────────────────────────────────────────────────

describe("kon-dc rewards: giveaway entry requirements", () => {
  it("refuses young accounts, quiet members and excluded roles, says why, and lets members leave", async () => {
    await enable("giveaways", { blacklistRoleIds: [BANNED], minAccountAgeDays: 10 });
    const start = await answer(
      command("giveaway", { prize: "Nitro", minutes: 60, account_age: 30, min_messages: 3, messages_days: 7, exclude_role: EXCLUDED }, { permissions: STAFF_PERMS }, "start")
    );
    expect(start.content).toMatch(/^Giveaway `[a-z0-9]{8}` started/);
    const card = calls.find((c) => c.fn === "sendMessage")!.args[1] as Payload;
    expect(card.embeds![0].description).toContain("Accounts at least 30 days old");
    expect(card.embeds![0].description).toContain("At least 3 messages in the last 7 days");
    expect(card.embeds![0].description).toContain(`Not for <@&${EXCLUDED}>`);
    const enter = card.components![0].components[0].custom_id;

    const young = String(BigInt(now().getTime() - 2 * 86_400_000 - 1420070400000) << 22n);
    expect(await said(component(enter, { id: young }))).toBe("Your account must be at least 30 days old to enter; it is 2 days old.");
    expect(await said(component(enter, { id: GA_USER }))).toBe("You need 3 messages in the last 7 days to enter; you have 0.");
    expect(await said(component(enter, { id: GA_USER, roles: [BANNED] }))).toBe(`Members with <@&${BANNED}> cannot enter this giveaway.`);
    expect(await said(component(enter, { id: GA_USER, roles: [EXCLUDED] }))).toBe(`Members with <@&${EXCLUDED}> cannot enter this giveaway.`);

    for (let i = 0; i < 3; i++) await message(GA_USER, QUIET);
    expect(await said(component(enter, { id: GA_USER }))).toBe("You are in! 🎉 Good luck.");
    expect(await said(component(enter, { id: GA_USER }))).toBe("You left the giveaway.");

    // A giveaway that sets nothing takes the module's defaults (10 days here).
    calls.length = 0;
    await answer(command("giveaway", { prize: "Stickers", minutes: 60 }, { permissions: STAFF_PERMS }, "start"));
    const second = (calls.find((c) => c.fn === "sendMessage")!.args[1] as Payload).components![0].components[0].custom_id;
    expect(await said(component(second, { id: young }))).toBe("Your account must be at least 10 days old to enter; it is 2 days old.");
    expect(await said(component(second, { id: GA_USER }))).toBe("You are in! 🎉 Good luck.");
  });
});

// ── Suggestions ─────────────────────────────────────────────────────────────────────────────────

describe("kon-dc rewards: suggestion verdicts", () => {
  it("staff approve, deny or consider by number: the card, a re-post, the thread, a DM", async () => {
    await enable("suggestions", { channelId: SUGGESTIONS, staffRoleIds: [SUGGESTION_STAFF], dmAuthor: true, approvedChannelId: APPROVED, deniedChannelId: DENIED, lockThread: true });
    expect(await said(command("suggest", { idea: "More emotes" }))).toBe(`Posted as suggestion #1 in <#${SUGGESTIONS}>.`);
    const posted = calls.find((c) => c.fn === "sendMessage")!;
    expect(posted.args[0]).toBe(SUGGESTIONS);
    const messageId = String(messageSeq);
    expect((posted.args[1] as Payload).embeds![0]).toMatchObject({ title: "Suggestion #1", description: "More emotes", color: 0x5865f2 });
    expect(await said(command("suggest", { idea: "A music bot" }))).toBe(`Posted as suggestion #2 in <#${SUGGESTIONS}>.`);

    expect(await said(command("suggestion", { id: 1 }, {}, "approve"))).toBe("Only the staff (Manage Server) and suggestion staff can do that.");
    expect(await said(command("suggestion", { id: 99 }, { permissions: STAFF_PERMS }, "deny"))).toBe(
      "I have no suggestion #99 (suggestions posted before verdicts existed cannot get one)."
    );

    const staff = { id: OTHER, roles: [SUGGESTION_STAFF] };
    expect(await said(command("suggestion", { id: 1, reason: "Good one" }, staff, "approve"))).toBe("Suggestion #1 is now: Approved.");
    const edited = calls.find((c) => c.fn === "editMessage")!;
    expect(edited.args.slice(0, 2)).toEqual([SUGGESTIONS, messageId]);
    const card = (edited.args[2] as Payload).embeds![0];
    expect(card.color).toBe(0x57f287);
    expect(card.fields).toEqual([
      { name: "Status", value: "Approved", inline: true },
      { name: "Decided by", value: `<@${OTHER}>`, inline: true },
      { name: "Reason", value: "Good one" },
    ]);
    expect(calls.find((c) => c.fn === "sendMessage" && c.args[0] === APPROVED)).toBeTruthy();
    expect(calls.find((c) => c.fn === "setThreadState")!.args).toEqual([THREAD, { archived: true, locked: true }]);
    expect(calls.find((c) => c.fn === "openDm")!.args[0]).toBe(MEMBER);
    const dm = calls.find((c) => c.fn === "sendMessage" && c.args[0] === DM)!.args[1] as string;
    expect(dm).toContain("Your suggestion #1 is now: **Approved**.");
    expect(dm).toContain("Reason: Good one");
    expect(emitted.find((e) => e.event === "dc:suggestion:verdict")!.data).toMatchObject({ suggestion: 1, status: "approve", authorId: MEMBER });

    // Under consideration: no re-post and the thread stays open.
    expect(await said(command("suggestion", { id: 2 }, { permissions: STAFF_PERMS }, "consider"))).toBe("Suggestion #2 is now: Under consideration.");
    expect((calls.find((c) => c.fn === "editMessage")!.args[2] as Payload).embeds![0].color).toBe(0xfee75c);
    expect(calls.some((c) => c.fn === "setThreadState")).toBe(false);
    expect(calls.some((c) => c.fn === "sendMessage" && (c.args[0] === APPROVED || c.args[0] === DENIED))).toBe(false);

    expect(await said(command("suggestion", { id: 2, reason: "Not now" }, { permissions: STAFF_PERMS }, "deny"))).toBe("Suggestion #2 is now: Denied.");
    expect(calls.find((c) => c.fn === "sendMessage" && c.args[0] === DENIED)).toBeTruthy();

    // In Spanish for a Spanish staff member.
    const es = { ...command("suggestion", { id: 1 }, { permissions: STAFF_PERMS }, "implemented"), locale: "es-ES" };
    expect(await said(es)).toBe("La sugerencia #1 ahora está: Implementada.");

    // Staff roles must see the command: it is not hidden behind Manage Server then.
    const cmd = ((await (await request("staff", "GET", `/guilds/${GUILD}/commands`)).json()).docs as Array<{ name: string; default_member_permissions?: string }>).find(
      (c) => c.name === "suggestion"
    )!;
    expect(cmd.default_member_permissions).toBeUndefined();
  });
});
