/**
 * kon-dc (info block): /whois /serverinfo /avatar /roleinfo /channelinfo and "User info"; /snipe and
 * /editsnipe; /report and "Report message" with the staff buttons; /clone and /stealemoji. Real
 * Postgres (PGlite) with row security, a fake Discord, a stubbed CDN and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { avatarLinks, keyPermissions, parseEmojiRef } from "../../kons/kon-dc/dc.info";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import { DiscordApiError, snowflakeTime, type DiscordRest, type DiscordSettings } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 900_000 });

const GUILD = "171717171717171717";
const CHANNEL = "222222222222222222";
const CATEGORY = "222222222222222200";
const REPORTS = "222222222222222277";
const ROLE = "333333333333333333";
const VIP = "333333333333333336";
const MEMBER = "444444444444444444";
const OTHER = "666666666666666666";
const STRANGER = "555555555555555555";
const MOD = "777777777777777777";
const OWNER = "101010101010101010";
const NEW_CHANNEL = "232323232323232323";
const HASH = "a".repeat(32);
const WORKER = { agent: ["kon:dc:gateway-config", "kon:dc:ingest-gateway-events"] };
const P = {
  messages: String(1n << 13n),
  moderate: String(1n << 40n),
  channels: String(1n << 4n),
  expressions: String(1n << 30n),
};

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: "999999999999999999",
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

const JOINED = Date.parse("2025-03-04T05:06:07.000Z");
const memberRoles: Record<string, string[]> = { [MEMBER]: [ROLE, VIP], [MOD]: [VIP], [OTHER]: [ROLE] };

const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 910000000000000000n;
const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      switch (fn) {
        case "sendMessage":
          return { id: String(++messageSeq) };
        case "openDm":
          return "919191919191919191";
        case "syncGuildCommands":
        case "listAutoModRules":
          return [];
        case "getUser": {
          const id = String(args[0]);
          return { id, username: id === MEMBER ? "ana" : "user", name: id === MEMBER ? "Ana" : "user", avatar: HASH, banner: null, bot: false, createdAt: snowflakeTime(id) };
        }
        case "getMember": {
          const id = String(args[1]);
          if (!memberRoles[id]) throw new DiscordApiError(404, "GET /guilds/x/members/y", '{"code":10007}');
          return { roles: memberRoles[id], nick: id === MEMBER ? "Anita" : null, avatar: id === MEMBER ? `a_${"b".repeat(32)}` : null, user: { id, name: id, avatar: HASH } };
        }
        case "listRoles":
          return [
            { id: GUILD, name: "@everyone", permissions: "0", position: 0, managed: false },
            { id: ROLE, name: "Fans", permissions: "0", position: 1, managed: false, color: 0x3498db, hoist: true, mentionable: false },
            { id: VIP, name: "VIP", permissions: String((1n << 13n) | (1n << 1n)), position: 2, managed: false, color: 0, hoist: false, mentionable: true },
          ];
        case "listMembers": {
          const rows = [
            { id: MEMBER, bot: false, roles: memberRoles[MEMBER], joinedAt: JOINED },
            { id: OTHER, bot: false, roles: memberRoles[OTHER], joinedAt: JOINED },
            { id: MOD, bot: false, roles: memberRoles[MOD], joinedAt: JOINED },
            { id: "888888888888888888", bot: true, roles: [], joinedAt: JOINED },
          ];
          const after = args[1] ? BigInt(String(args[1])) : -1n;
          return rows.filter((r) => BigInt(r.id) > after).slice(0, Number(args[2] ?? 1000));
        }
        case "getGuild":
          return {
            id: GUILD,
            name: "Info Land",
            icon: HASH,
            ownerId: OWNER,
            createdAt: snowflakeTime(GUILD),
            description: "A test server",
            vanityCode: "infoland",
            boostTier: 2,
            boosts: 9,
            members: 1204,
            online: 87,
            roles: 3,
            emojis: 12,
            verificationLevel: 2,
          };
        case "getGuildOwner":
          return OWNER;
        case "getChannel":
          return { id: String(args[0]), type: 0, guildId: GUILD, parentId: CATEGORY, nsfw: true, overwrites: [{ id: GUILD, type: 0, allow: "0", deny: "1024" }] };
        case "listChannels":
          return [{ id: CHANNEL, name: "general", type: 0, parentId: CATEGORY, position: 1, overwrites: [] }];
        case "createChannel":
          return { id: NEW_CHANNEL };
        case "createEmoji": {
          if (args[1] === "full") throw new DiscordApiError(400, "POST /guilds/x/emojis", '{"message":"Maximum number of emojis reached (50)","code":30008}');
          return { id: "880000000000000002", name: args[1], animated: String(args[2]).startsWith("data:image/gif"), available: true };
        }
        case "getMessage":
          throw new DiscordApiError(404, "GET /channels/x/messages/y", '{"code":10008}');
        default:
          return undefined;
      }
    };
  },
});

const bus = new EventEmitter();
const events = { emit: (e: string, d: unknown) => void bus.emit(e, d), on: (e: string, h: (d: unknown) => void) => void bus.on(e, h) };

let client: PGlite;
let engine: DcEngine;
let clockOffsetMs = 0;
let request: ReturnType<typeof requestAs>;
let app: { request: (u: string, i?: RequestInit) => Response | Promise<Response> };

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

interface Who {
  id?: string;
  permissions?: string;
  roles?: string[];
  channel?: string;
}

const memberOf = (who: Who = {}) => ({ user: { id: who.id ?? MEMBER, username: "ana", global_name: "Ana" }, roles: who.roles ?? [], permissions: who.permissions ?? "0" });

function command(name: string, options: Record<string, unknown> = {}, who: Who = {}) {
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: who.channel ?? CHANNEL,
    member: memberOf(who),
    data: { name, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) },
  };
}

function button(customId: string, who: Who = {}, messageId = "800000000000000001") {
  return { type: 3, id: "2", token: "component-token", guild_id: GUILD, channel_id: REPORTS, message: { id: messageId }, member: memberOf(who), data: { custom_id: customId, component_type: 2 } };
}

function modalSubmit(customId: string, fields: Record<string, string>, who: Who = {}) {
  return {
    type: 5,
    id: "3",
    token: "modal-token",
    guild_id: GUILD,
    channel_id: who.channel ?? CHANNEL,
    member: memberOf(who),
    data: { custom_id: customId, components: Object.entries(fields).map(([custom_id, value]) => ({ type: 1, components: [{ type: 4, custom_id, value }] })) },
  };
}

interface Answer {
  type: number;
  /** The message the button was on was replaced (directly, or by a deferred edit). */
  updated: boolean;
  data: Record<string, unknown>;
  text: string;
  ephemeral: boolean;
  embed: { title?: string; description?: string; fields?: Array<{ name: string; value: string }>; thumbnail?: { url: string }; image?: { url: string } } | null;
}

/** The answer as Discord gets it: direct, or the deferred edit. */
async function run(body: unknown): Promise<Answer> {
  calls.length = 0;
  const r = (await (await signed(body)).json()) as { type: number; data?: Record<string, unknown> };
  let data = r.data ?? {};
  let ephemeral = ((Number(data.flags) || 0) & 64) !== 0;
  let updated = r.type === 7;
  // A slow machine: a late answer is deferred (5 a new message, 6 the button's own) and edited after.
  if (r.type === 5 || r.type === 6) {
    const edit = await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"), 10_000);
    data = typeof edit.args[1] === "string" ? { content: edit.args[1] } : (edit.args[1] as Record<string, unknown>);
    if (edit.fn === "followup") ephemeral = edit.args[2] === true;
    updated = r.type === 6 && edit.fn === "editOriginal";
  }
  const embeds = (data.embeds as Answer["embed"][] | undefined) ?? [];
  const embed = embeds[0] ?? null;
  const text = [
    data.content,
    ...embeds.flatMap((e) => [e?.title, e?.description, ...(e?.fields ?? []).flatMap((f) => [f.name, f.value])]),
  ]
    .filter(Boolean)
    .join("\n");
  return { type: r.type, updated, data, text, ephemeral, embed };
}

const fieldOf = (a: Answer, name: string) => a.embed?.fields?.find((f) => f.name === name)?.value;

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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Info Land" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  calls.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc info block: the pure parts", () => {
  it("reads emoji references with string operations", () => {
    expect(parseEmojiRef("<:kitsune:880000000000000009>")).toEqual({ id: "880000000000000009", name: "kitsune", animated: false });
    expect(parseEmojiRef("<a:dance:880000000000000009>")).toEqual({ id: "880000000000000009", name: "dance", animated: true });
    expect(parseEmojiRef("880000000000000009")).toEqual({ id: "880000000000000009", name: null, animated: false });
    expect(parseEmojiRef(" kitsune:880000000000000009 ")).toEqual({ id: "880000000000000009", name: "kitsune", animated: false });
    expect(parseEmojiRef("<:bad name!:880000000000000009>")).toEqual({ id: "880000000000000009", name: null, animated: false });
    expect(parseEmojiRef("😀")).toBeNull();
    expect(parseEmojiRef("<:x:12ab>")).toBeNull();
    expect(parseEmojiRef("<b:x:880000000000000009>")).toBeNull();
    expect(parseEmojiRef(`<:${"a".repeat(200)}:880000000000000009>`)).toBeNull();
  });

  it("names a role's key permissions and builds avatar links", () => {
    expect(keyPermissions(String((1n << 13n) | (1n << 1n)))).toEqual(["Kick Members", "Manage Messages"]);
    expect(keyPermissions("8")).toEqual(["Administrator (every permission)"]);
    expect(keyPermissions("not a number")).toEqual([]);
    const a = avatarLinks(MEMBER, `a_${"c".repeat(32)}`);
    expect(a.url).toBe(`https://cdn.discordapp.com/avatars/${MEMBER}/a_${"c".repeat(32)}.gif?size=1024`);
    expect(a.links.map((l) => l.format)).toEqual(["png", "jpg", "webp", "gif"]);
    expect(avatarLinks(MEMBER, "../../evil").url).toMatch(/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/\d\.png$/);
    expect(avatarLinks(MEMBER, HASH, { guildId: GUILD, size: 256 }).url).toBe(`https://cdn.discordapp.com/guilds/${GUILD}/users/${MEMBER}/avatars/${HASH}.png?size=256`);
  });
});

// ── Info ────────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc info: facts as embeds", () => {
  beforeAll(async () => {
    await enable("info", { trackBoosts: true });
  });

  it("/whois shows the account, the join date, the nickname, the roles by position and the avatar", async () => {
    const a = await run(command("whois", { member: MEMBER }));
    expect(a.ephemeral).toBe(true);
    expect(a.embed!.title).toBe("Ana (@ana)");
    const created = Math.floor(snowflakeTime(MEMBER) / 1000);
    expect(fieldOf(a, "Account created")).toBe(`<t:${created}:D> (<t:${created}:R>)`);
    expect(fieldOf(a, "Joined the server")).toContain(`<t:${Math.floor(JOINED / 1000)}:D>`);
    expect(fieldOf(a, "Server nickname")).toBe("Anita");
    expect(fieldOf(a, "Roles (2)")).toBe(`<@&${VIP}> <@&${ROLE}>`);
    expect(fieldOf(a, "Boosting since")).toBe("Not boosting");
    expect(fieldOf(a, "Bot account")).toBe("❌");
    // The server avatar wins, animated.
    expect(a.embed!.thumbnail!.url).toBe(`https://cdn.discordapp.com/guilds/${GUILD}/users/${MEMBER}/avatars/a_${"b".repeat(32)}.gif?size=256`);
    expect(calls.find((c) => c.fn === "listMembers")!.args).toEqual([GUILD, String(BigInt(MEMBER) - 1n), 1]);
  });

  it("says when someone is not in the server, and answers in Spanish", async () => {
    const a = await run({ ...command("whois", { member: STRANGER }), locale: "es-ES" });
    expect(fieldOf(a, "Entró al servidor")).toBe("No está en este servidor");
    expect(fieldOf(a, "Cuenta creada")).toMatch(/^<t:\d+:D>/);
  });

  it("the User info context menu answers like /whois", async () => {
    const a = await run({
      ...command("User info"),
      data: { name: "User info", type: 2, target_id: OTHER, resolved: { users: { [OTHER]: { id: OTHER, username: "user" } } } },
    });
    expect(a.embed!.description).toContain(`<@${OTHER}>`);
    expect(fieldOf(a, "Roles (1)")).toBe(`<@&${ROLE}>`);
  });

  it("remembers since when a member boosts, from member updates", async () => {
    const since = "2026-01-02T03:04:05.000Z";
    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: MEMBER, username: "ana" }, roles: [], nick: "Anita", premium_since: since });
    expect(fieldOf(await run(command("whois")), "Boosting since")).toContain(`<t:${Date.parse(since) / 1000}:D>`);
    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: MEMBER, username: "ana" }, roles: [], nick: "Anita", premium_since: null });
    expect(fieldOf(await run(command("whois")), "Boosting since")).toBe("Not boosting");
  });

  it("asks for the Server Members intent only when boosts are tracked", async () => {
    const intents = async () => ((await (await request(WORKER, "GET", "/gateway/config")).json()) as { intents: number }).intents;
    expect((await intents()) & 2).toBe(2);
    await enable("info", { trackBoosts: false });
    expect((await intents()) & 2).toBe(0);
    await enable("info", { trackBoosts: true });
  });

  it("/serverinfo shows owner, counts, boosts, verification and vanity", async () => {
    const a = await run(command("serverinfo"));
    expect(a.embed!.title).toBe("Info Land");
    expect(fieldOf(a, "Server owner")).toBe(`<@${OWNER}>`);
    expect(fieldOf(a, "Member count")).toBe("1204 (87 online)");
    expect(fieldOf(a, "Server boosts")).toBe("9 (tier 2)");
    expect(fieldOf(a, "Role count")).toBe("3");
    expect(fieldOf(a, "Emoji count")).toBe("12");
    expect(fieldOf(a, "Verification level")).toBe("Medium: 5 minutes on Discord");
    expect(fieldOf(a, "Vanity link")).toBe("discord.gg/infoland");
    expect(a.embed!.thumbnail!.url).toBe(`https://cdn.discordapp.com/icons/${GUILD}/${HASH}.png?size=256`);
  });

  it("/avatar gives the image at 1024 with png, jpg and webp links; the server avatar on request", async () => {
    const a = await run(command("avatar", { member: OTHER }));
    expect(a.embed!.image!.url).toBe(`https://cdn.discordapp.com/avatars/${OTHER}/${HASH}.png?size=1024`);
    for (const f of ["png", "jpg", "webp"]) expect(a.embed!.description).toContain(`[${f}](https://cdn.discordapp.com/avatars/${OTHER}/${HASH}.${f}?size=1024)`);
    const s = await run(command("avatar", { member: MEMBER, server_avatar: true }));
    expect(s.embed!.image!.url).toBe(`https://cdn.discordapp.com/guilds/${GUILD}/users/${MEMBER}/avatars/a_${"b".repeat(32)}.gif?size=1024`);
    const none = await run(command("avatar", { member: OTHER, server_avatar: true }));
    expect(none.embed!.description).toContain("No server avatar: this is the account's.");
  });

  it("/roleinfo counts members from the member list and names the key permissions", async () => {
    const a = await run(command("roleinfo", { role: VIP }));
    expect(a.embed!.title).toBe("VIP");
    expect(fieldOf(a, "Member count")).toBe("2");
    expect(fieldOf(a, "Role position")).toBe("2");
    expect(fieldOf(a, "Mentionable")).toBe("✅");
    expect(fieldOf(a, "Shown apart")).toBe("❌");
    expect(fieldOf(a, "Role color")).toBe("No color");
    expect(fieldOf(a, "Key permissions")).toBe("Kick Members, Manage Messages");
    const fans = await run(command("roleinfo", { role: ROLE }));
    expect(fieldOf(fans, "Role color")).toBe("#3498db");
    expect(fieldOf(fans, "Key permissions")).toBe("No key permissions");
    expect((await run(command("roleinfo", { role: "333333333333333399" }))).text).toBe("That role is not in this server.");
  });

  it("/channelinfo shows the type, category, age restriction and creation", async () => {
    const a = await run(command("channelinfo"));
    expect(a.embed!.title).toBe("#general");
    expect(fieldOf(a, "Channel type")).toBe("Text channel");
    expect(fieldOf(a, "In category")).toBe(`<#${CATEGORY}>`);
    expect(fieldOf(a, "Age-restricted")).toBe("✅");
    expect(fieldOf(a, "Created on")).toMatch(/^<t:\d+:D>/);
  });

  it("answers in the channel when the server switches private answers off", async () => {
    await enable("info", { ephemeral: false, trackBoosts: true });
    expect((await run(command("serverinfo"))).ephemeral).toBe(false);
    await enable("info", { trackBoosts: true });
  });
});

// ── Snipe ───────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc snipe: the last deleted and edited message", () => {
  const SNIPE_CH = "242424242424242401";
  const EXEMPT_CH = "242424242424242402";
  let seq = 930000000000000000n;
  const say = (channel: string, content: string, opts: { author?: string; bot?: boolean } = {}) => {
    const id = String(++seq);
    return gatewayEvent("MESSAGE_CREATE", { channel_id: channel, id, content, author: { id: opts.author ?? OTHER, username: "beto", bot: opts.bot }, member: { roles: [] } }).then(() => id);
  };
  const staff: Who = { permissions: P.messages, channel: SNIPE_CH };

  beforeAll(async () => {
    await enable("snipe", { keepMinutes: 5, exemptChannelIds: [EXEMPT_CH] });
  });

  it("asks Discord for message text", async () => {
    const config = (await (await request(WORKER, "GET", "/gateway/config")).json()) as { intents: number; events: string[] };
    expect(config.intents & (1 << 15)).toBe(1 << 15);
    expect(config.events).toEqual(expect.arrayContaining(["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE"]));
  });

  it("/snipe shows the last deleted message to the staff, and refuses members", async () => {
    expect((await run(command("snipe", {}, staff))).text).toBe("Nothing to snipe here.");
    const id = await say(SNIPE_CH, "my secret plans");
    await gatewayEvent("MESSAGE_DELETE", { channel_id: SNIPE_CH, id });
    const a = await run(command("snipe", {}, staff));
    expect(a.ephemeral).toBe(false);
    expect(a.embed!.description).toBe("my secret plans");
    expect(fieldOf(a, "Deleted message by")).toBe(`<@${OTHER}>`);
    const member = await run(command("snipe", {}, { channel: SNIPE_CH }));
    expect(member.text).toBe("Only the staff (Manage Messages) can snipe here.");
    expect(member.ephemeral).toBe(true);
  });

  it("/editsnipe shows the text before and after an edit, and a delete after it shows the last text", async () => {
    const id = await say(SNIPE_CH, "first words");
    await gatewayEvent("MESSAGE_UPDATE", { channel_id: SNIPE_CH, id, content: "second words", author: { id: OTHER, username: "beto" } });
    const a = await run(command("editsnipe", {}, staff));
    expect(fieldOf(a, "Before the edit")).toBe("first words");
    expect(fieldOf(a, "After the edit")).toBe("second words");
    expect(a.embed!.description).toContain(`https://discord.com/channels/${GUILD}/${SNIPE_CH}/${id}`);
    await gatewayEvent("MESSAGE_DELETE", { channel_id: SNIPE_CH, id });
    expect((await run(command("snipe", {}, staff))).embed!.description).toBe("second words");
  });

  it("ignores bots and exempt channels", async () => {
    const before = (await run(command("snipe", {}, staff))).embed!.description;
    const bot = await say(SNIPE_CH, "beep boop", { bot: true });
    await gatewayEvent("MESSAGE_DELETE", { channel_id: SNIPE_CH, id: bot });
    expect((await run(command("snipe", {}, staff))).embed!.description).toBe(before);
    const hidden = await say(EXEMPT_CH, "nobody sees this");
    await gatewayEvent("MESSAGE_DELETE", { channel_id: EXEMPT_CH, id: hidden });
    expect((await run(command("snipe", {}, { ...staff, channel: EXEMPT_CH }))).text).toBe("Nothing is sniped in this channel.");
  });

  it("forgets after keepMinutes", async () => {
    const id = await say(SNIPE_CH, "short lived");
    await gatewayEvent("MESSAGE_DELETE", { channel_id: SNIPE_CH, id });
    expect((await run(command("snipe", {}, staff))).embed!.description).toBe("short lived");
    clockOffsetMs += 6 * 60_000;
    await engine.tick();
    await engine.idle();
    expect((await run(command("snipe", {}, staff))).text).toBe("Nothing to snipe here.");
    expect((await run(command("editsnipe", {}, staff))).text).toBe("Nothing to snipe here.");
  });

  it("lets every member snipe when staffOnly is off", async () => {
    await enable("snipe", { keepMinutes: 5, staffOnly: false });
    const id = await say(SNIPE_CH, "for everyone");
    await gatewayEvent("MESSAGE_DELETE", { channel_id: SNIPE_CH, id });
    expect((await run(command("snipe", {}, { channel: SNIPE_CH }))).embed!.description).toBe("for everyone");
  });
});

// ── Reports ─────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc reports: from members to the staff", () => {
  const REPORTER: Who = { id: STRANGER };
  const MOD_WHO: Who = { id: MOD, roles: [VIP], permissions: String((1n << 40n) | (1n << 13n)) };
  const reportPosts = () => calls.filter((c) => c.fn === "sendMessage" && c.args[0] === REPORTS);
  const customIds = (payload: unknown) =>
    ((payload as { components?: Array<{ components: Array<{ custom_id: string }> }> }).components ?? []).flatMap((r) => r.components.map((c) => c.custom_id));

  beforeAll(async () => {
    await enable("reports", { channelId: REPORTS, cooldownSeconds: 120, dmOnResolve: true });
  });

  it("/report posts to the staff channel with the buttons, confirms privately and holds a cooldown", async () => {
    const a = await run(command("report", { member: OTHER, reason: "insults in voice" }, REPORTER));
    expect(a.text).toBe("Thanks: report #1 went to the staff.");
    expect(a.ephemeral).toBe(true);
    const post = reportPosts()[0].args[1] as { embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }> };
    expect(post.embeds[0].title).toBe("Report #1 · Waiting for the staff");
    expect(post.embeds[0].fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Reported member", value: `<@${OTHER}>` }), expect.objectContaining({ name: "Reported for", value: "insults in voice" })])
    );
    expect(customIds(post)).toEqual(["dc:reports:res-1", "dc:reports:dis-1", "dc:reports:to-1"]);
    expect((await run(command("report", { member: OTHER, reason: "again" }, REPORTER))).text).toMatch(/^You can send another report in /);
    expect(reportPosts()).toHaveLength(0);
    expect((await run(command("report", { member: MEMBER, reason: "me" }))).text).toBe("You cannot report yourself.");
  });

  it("the Report message context menu opens a form, and its answer carries the link and the excerpt", async () => {
    const MSG = "940000000000000001";
    const menu = await run({
      ...command("Report message", {}, { id: MOD }),
      data: { name: "Report message", type: 3, target_id: MSG, resolved: { messages: { [MSG]: { id: MSG, content: "buy cheap gold at scam.example", author: { id: OTHER, username: "beto" } } } } },
    });
    expect(menu.type).toBe(9);
    expect(menu.data.custom_id).toBe(`dc:reports:msg-${MSG}`);
    const a = await run(modalSubmit(`dc:reports:msg-${MSG}`, { reason: "spam link" }, { id: MOD }));
    expect(a.text).toBe("Thanks: report #2 went to the staff.");
    const post = reportPosts()[0].args[1] as { embeds: Array<{ fields: Array<{ name: string; value: string }> }> };
    const fields = Object.fromEntries(post.embeds[0].fields.map((f) => [f.name, f.value]));
    expect(fields["Reported member"]).toBe(`<@${OTHER}>`);
    expect(fields["Reported message"]).toContain(`https://discord.com/channels/${GUILD}/${CHANNEL}/${MSG}`);
    expect(fields["Message excerpt"]).toBe("buy cheap gold at scam.example");
    expect(customIds(post)).toContain("dc:reports:del-2");
  });

  it("a form for a message nobody can read any more says so", async () => {
    const a = await run(modalSubmit("dc:reports:msg-940000000000000099", { reason: "gone" }, { id: "121212121212121212" }));
    expect(a.text).toBe("That message is gone.");
  });

  it("the buttons need staff permissions; Timeout and Delete act; Resolve closes and tells the reporter", async () => {
    expect((await run(button("dc:reports:res-2", { id: STRANGER }))).text).toBe("Only the staff (Timeout Members or Manage Messages) can handle reports.");
    expect(calls.some((c) => c.fn === "editMember")).toBe(false);

    const timeout = await run(button("dc:reports:to-2", MOD_WHO));
    expect(timeout.updated).toBe(true);
    const edit = calls.find((c) => c.fn === "editMember")!;
    expect(edit.args.slice(0, 2)).toEqual([GUILD, OTHER]);
    const until = Date.parse((edit.args[2] as { communicationDisabledUntil: string }).communicationDisabledUntil);
    expect(Math.round((until - (Date.now() + clockOffsetMs)) / 60_000)).toBe(60);
    expect(timeout.text).toContain(`Timed out for 1 hour by <@${MOD}>`);

    const onlyMessages: Who = { id: MOD, roles: [VIP], permissions: P.messages };
    expect((await run(button("dc:reports:to-2", onlyMessages))).text).toBe("You need Timeout Members for that.");
    const del = await run(button("dc:reports:del-2", onlyMessages));
    expect(calls.find((c) => c.fn === "deleteMessage")!.args).toEqual([CHANNEL, "940000000000000001"]);
    expect(del.text).toContain(`Message deleted by <@${MOD}>`);

    const resolved = await run(button("dc:reports:res-2", onlyMessages));
    expect(resolved.updated).toBe(true);
    expect(resolved.embed!.title).toBe("Report #2 · Closed as resolved");
    expect(resolved.data.components).toEqual([]);
    expect(calls.find((c) => c.fn === "openDm")!.args).toEqual([MOD]);
    expect(calls.find((c) => c.fn === "sendMessage")!.args[1]).toBe("Your report #2 was resolved by the staff. Thank you.");
    expect((await run(button("dc:reports:dis-2", MOD_WHO))).text).toBe("That report is already closed.");
  });

  it("Timeout refuses a target the moderator does not outrank, and the server's owner", async () => {
    await run(command("report", { member: MEMBER, reason: "rude" }, { id: "131313131313131313" }));
    const n = ((await run(command("report", { member: OWNER, reason: "abuse" }, { id: "141414141414141414" }))).text.match(/#(\d+)/) ?? [])[1];
    expect((await run(button("dc:reports:to-3", MOD_WHO))).text).toBe("Their highest role is not below yours: you cannot time them out.");
    expect((await run(button(`dc:reports:to-${n}`, MOD_WHO))).text).toBe("The server's owner cannot be timed out.");
    expect(calls.some((c) => c.fn === "editMember")).toBe(false);
    const dismissed = await run(button("dc:reports:dis-3", MOD_WHO));
    expect(dismissed.embed!.title).toBe("Report #3 · Closed as dismissed");
  });
});

// ── Channel tools ───────────────────────────────────────────────────────────────────────────────

describe("kon-dc channel tools: /clone and /stealemoji", () => {
  beforeAll(async () => {
    await enable("channel-tools", {});
  });

  it("/clone copies type, category and overwrites, with a new name when given", async () => {
    expect((await run(command("clone"))).text).toBe("You need Manage Channels for that.");
    const a = await run(command("clone", { name: "general-2" }, { permissions: P.channels }));
    expect(a.text).toBe(`Cloned <#${CHANNEL}> as <#${NEW_CHANNEL}>.`);
    expect(calls.find((c) => c.fn === "createChannel")!.args).toEqual([
      GUILD,
      { name: "general-2", type: 0, parentId: CATEGORY, overwrites: [{ id: GUILD, type: 0, allow: "0", deny: "1024" }] },
    ]);
    await run(command("clone", {}, { permissions: P.channels }));
    expect((calls.find((c) => c.fn === "createChannel")!.args[1] as { name: string }).name).toBe("general");
  });

  it("/stealemoji copies an emoji from Discord's CDN, and reports Discord's refusals", async () => {
    const fetched: string[] = [];
    let size = 64;
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(String(url));
      return new Response(new Uint8Array(size), { status: 200, headers: { "content-type": String(url).includes(".gif") ? "image/gif" : "image/png" } });
    });
    expect((await run(command("stealemoji", { emoji: "<:kitsune:880000000000000009>" }, { permissions: P.messages }))).text).toBe("You need Manage Expressions for that.");

    const a = await run(command("stealemoji", { emoji: "<a:dance:880000000000000009>" }, { permissions: P.expressions }));
    expect(fetched).toEqual(["https://cdn.discordapp.com/emojis/880000000000000009.gif?size=128"]);
    const made = calls.find((c) => c.fn === "createEmoji")!;
    expect(made.args[0]).toBe(GUILD);
    expect(made.args[1]).toBe("dance");
    expect(String(made.args[2])).toMatch(/^data:image\/gif;base64,/);
    expect(a.text).toBe("Added <a:dance:880000000000000002> as :dance:.");

    expect((await run(command("stealemoji", { emoji: "880000000000000009", name: "fox" }, { permissions: P.expressions }))).text).toBe(
      "Added <:fox:880000000000000002> as :fox:."
    );
    expect((await run(command("stealemoji", { emoji: "880000000000000009", name: "full" }, { permissions: P.expressions }))).text).toBe(
      "This server has no free emoji slots."
    );
    expect((await run(command("stealemoji", { emoji: "880000000000000009", name: "a b" }, { permissions: P.expressions }))).text).toBe(
      "An emoji name is 2-32 letters, digits or _."
    );
    expect((await run(command("stealemoji", { emoji: "🦊" }, { permissions: P.expressions }))).text).toBe(
      "That is not a custom emoji. Paste one like <:name:id>, or its id."
    );
    size = 300 * 1024;
    expect((await run(command("stealemoji", { emoji: "880000000000000009", name: "big" }, { permissions: P.expressions }))).text).toBe(
      "That emoji's image is too big for Discord (256 KB at most)."
    );
  });
});

describe("kon-dc channel tools: /timer and /timer-cancel", () => {
  const numberOf = (text: string) => Number((/Timer #(\d+) started/.exec(text) ?? [])[1]);
  const timesUp = () => calls.filter((c) => c.fn === "sendMessage" && String(c.args[1]).startsWith("⏰ Time's up"));
  const fire = async (ms: number) => {
    clockOffsetMs += ms;
    calls.length = 0;
    await engine.tick();
    await engine.idle();
  };

  it("posts a countdown with a relative timestamp and says time's up when it ends", async () => {
    await enable("channel-tools", {});
    expect((await run(command("timer", { duration: "5s" }))).text).toBe("A timer runs from 10 seconds to 7 days.");
    expect((await run(command("timer", { duration: "8d" }))).text).toBe("A timer runs from 10 seconds to 7 days.");
    expect((await run(command("timer", { duration: "soon" }))).text).toBe("Write the duration like 30m, 2h, 7d or 1d12h.");

    const started = await run(command("timer", { duration: "2m", label: "Tea" }));
    expect(started.ephemeral).toBe(true);
    const n = numberOf(started.text);
    expect(n).toBeGreaterThan(0);
    const posted = calls.find((c) => c.fn === "sendMessage")!;
    expect(posted.args[0]).toBe(CHANNEL);
    const endsAt = Math.floor((Date.now() + clockOffsetMs + 120_000) / 1000);
    expect(String(posted.args[1])).toMatch(new RegExp(`^⏳ Timer #${n} · \\*\\*Tea\\*\\* · ends <t:(\\d+):R>`));
    expect(Math.abs(Number(/<t:(\d+):R>/.exec(String(posted.args[1]))![1]) - endsAt)).toBeLessThanOrEqual(2);
    const messageId = String(messageSeq);

    // A member waits between two timers (60 s by default).
    expect((await run(command("timer", { duration: "1m" }))).text).toMatch(/^Wait (1 min|\d+ s) before starting another timer\.$/);

    await fire(60_000);
    expect(timesUp()).toEqual([]);
    await fire(61_000);
    expect(timesUp().map((c) => [c.args[0], c.args[1]])).toEqual([[CHANNEL, `⏰ Time's up: **Tea** · <@${MEMBER}>`]]);
    const edit = calls.find((c) => c.fn === "editMessage")!;
    expect(edit.args.slice(0, 2)).toEqual([CHANNEL, messageId]);
    expect((edit.args[2] as { content: string }).content).toMatch(new RegExp(`^⌛ Timer #${n} · \\*\\*Tea\\*\\* · ended <t:\\d+:R>$`));
    // It ends once.
    await fire(60_000);
    expect(timesUp()).toEqual([]);
  });

  it(`holds at most 10 running timers per server; the author or Manage Messages cancels one`, async () => {
    await enable("channel-tools", { timerCooldownSeconds: 0 });
    const ids: number[] = [];
    for (let i = 0; i < 10; i++) ids.push(numberOf((await run(command("timer", { duration: "1h", label: `t${i}` }))).text));
    expect(ids.every((n) => n > 0)).toBe(true);
    expect((await run(command("timer", { duration: "1h" }, { id: OTHER }))).text).toBe(
      "This server already has 10 timers running. Wait for one to end, or cancel one with /timer-cancel."
    );

    expect((await run(command("timer-cancel", { id: ids[3] }, { id: OTHER }))).text).toBe("Only who started it and the staff (Manage Messages) can cancel a timer.");
    expect((await run(command("timer-cancel", { id: ids[3] }, { id: MOD, permissions: P.messages }))).text).toBe(`Timer #${ids[3]} cancelled.`);
    expect((calls.find((c) => c.fn === "editMessage")!.args[2] as { content: string }).content).toBe(`🛑 Timer #${ids[3]} · **t3** · cancelled`);
    expect((await run(command("timer-cancel", { id: ids[3] }))).text).toBe("No running timer with that number.");
    expect((await run(command("timer-cancel", { id: ids[4] }))).text).toBe(`Timer #${ids[4]} cancelled.`);

    // Two places are free again: a third timer is refused.
    expect(numberOf((await run(command("timer", { duration: "1h" }, { id: OTHER }))).text)).toBeGreaterThan(0);
    expect(numberOf((await run(command("timer", { duration: "30m" }, { id: OTHER }))).text)).toBeGreaterThan(0);
    expect((await run(command("timer", { duration: "1h" }, { id: OTHER }))).text).toContain("already has 10 timers running");

    // The staff-only setting gates it.
    await enable("channel-tools", { timerStaffOnly: true, timerCooldownSeconds: 0 });
    expect((await run(command("timer", { duration: "1h" }))).text).toBe("Only the staff (Manage Messages) can start timers here.");

    // When they end, the cancelled ones say nothing.
    await fire(61 * 60_000);
    expect(timesUp()).toHaveLength(10);
    expect(timesUp().some((c) => String(c.args[1]).includes("**t3**") || String(c.args[1]).includes("**t4**"))).toBe(false);
    await enable("channel-tools", {});
  });
});
