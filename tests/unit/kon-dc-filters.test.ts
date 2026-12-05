/**
 * kon-dc (filters block): text filters with a drama channel, channel rules (media-only, auto-delete,
 * honeypot), nicknames (dehoist, sanitize, /dehoist sweep), and the security module's watches on
 * dangerous permissions and the vanity URL. Real Postgres (PGlite) with row security, a fake
 * Discord and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import {
  autoDeleteTakes,
  capsShare,
  channelRulesModule,
  cleanName,
  countEmoji,
  domainOf,
  filterApplies,
  fixedName,
  hasInvite,
  hitPlan,
  judgeHost,
  linkHosts,
  skeleton,
  textFiltersModule,
  textHash,
  textHit,
  zalgoShare,
} from "../../kons/kon-dc/dc.filters";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import type { DiscordRest, DiscordSettings, MemberRow } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";
import { dangerousNames, permissionsOf } from "../../kons/kon-dc/dc.security";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 900_000 });

const GUILD = "171717171717171717";
const CHANNEL = "222222222222222222";
const LOG = "222222222222222223";
const DRAMA = "222222222222222224";
const MEDIA = "222222222222222225";
const AUTO = "222222222222222226";
const HONEY = "222222222222222227";
const CAPS_ONLY = "222222222222222228";
const AD_LINKS = "222222222222222231";
const AD_INVITES = "222222222222222232";
const AD_IMAGES = "222222222222222233";
const AD_TEXT = "222222222222222234";
const AD_WORDS = "222222222222222235";
const AD_PATTERN = "222222222222222236";
const MEMBER = "444444444444444444";
const MOD = "777777777777777777";
const OWNER = "555555555555555555";
const STAFF = "666666666666666666";
const ROLE_LOW = "333333333333333301";
const ROLE_MOD = "333333333333333302";
const ROLE_ADMIN = "333333333333333303";
const ROLE_EXEMPT = "333333333333333304";
const BOT = "999999999999999999";
const WORKER = { agent: ["kon:dc:gateway-config", "kon:dc:ingest-gateway-events"] };

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: BOT,
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

// ── The fake Discord ──
const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 900000000000000000n;
const memberRoles = new Map<string, string[]>([
  [MEMBER, [ROLE_LOW]],
  [MOD, [ROLE_MOD]],
  [STAFF, [ROLE_MOD]],
]);
const roles = [
  { id: GUILD, name: "@everyone", permissions: "0", position: 0, managed: false },
  { id: ROLE_LOW, name: "Member", permissions: "0", position: 1, managed: false },
  { id: ROLE_MOD, name: "Mod", permissions: String((1n << 13n) | (1n << 40n)), position: 5, managed: false },
  { id: ROLE_ADMIN, name: "Admin", permissions: String(1n << 3n), position: 8, managed: false },
  { id: ROLE_EXEMPT, name: "Exempt", permissions: "0", position: 2, managed: false },
];
let members: MemberRow[] = [];
let pinnedIds: string[] = [];
let vanity: string | null = "kitsune";

const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      if (fn === "sendMessage") return { id: String(++messageSeq) };
      if (fn === "openDm") return "212121212121212121";
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getGuildOwner") return OWNER;
      if (fn === "getMember") return { roles: memberRoles.get(String(args[1])) ?? [], nick: null };
      if (fn === "listRoles") return roles;
      if (fn === "getGuild") return { id: GUILD, name: "Filters", vanityCode: vanity, boostTier: 3 };
      if (fn === "recentMessages") return pinnedIds.map((id) => ({ id, authorId: MEMBER, timestamp: new Date().toISOString(), pinned: true }));
      if (fn === "listMembers") {
        const after = args[1] ? BigInt(String(args[1])) : 0n;
        const limit = Number(args[2] ?? 1000);
        return members.filter((m) => BigInt(m.id) > after).slice(0, limit);
      }
      return undefined;
    };
  },
});

const bus = new EventEmitter();
const emitted: Array<{ name: string; data: unknown }> = [];
const events = {
  emit: (e: string, d: unknown) => {
    emitted.push({ name: e, data: d });
    bus.emit(e, d);
  },
  on: (e: string, h: (d: unknown) => void) => void bus.on(e, h),
};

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

const PERM = { ban: String(1n << 2n), nicknames: String(1n << 27n), none: "0" };

function command(name: string, permissions = PERM.none, user = MEMBER) {
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: { user: { id: user, username: "ana", global_name: "Ana" }, roles: memberRoles.get(user) ?? [], permissions },
    data: { name, options: [] },
  };
}

function component(custom: string, user: string, permissions: string) {
  return {
    type: 3,
    id: "2",
    token: "component-token",
    guild_id: GUILD,
    channel_id: DRAMA,
    message: { id: "800000000000000001" },
    member: { user: { id: user, username: "mod", global_name: "Mod" }, roles: memberRoles.get(user) ?? [], permissions },
    data: { custom_id: custom, component_type: 2 },
  };
}

/** The response Discord gets, or the deferred edit / follow-up. */
async function respond(body: unknown): Promise<{ type: number; text: string; components?: unknown[] }> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  if (r.type === 4 || r.type === 7) return { type: r.type, text: String(r.data?.content ?? ""), components: r.data?.components };
  const c = await until(async () => calls.find((x) => x.fn === "editOriginal" || x.fn === "followup"));
  const data = c.args[1] as Record<string, unknown> | string;
  return { type: r.type, text: typeof data === "string" ? data : String(data.content ?? ""), components: typeof data === "string" ? undefined : (data.components as unknown[]) };
}

async function enable(moduleId: string, config: Record<string, unknown>) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: true, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  await settle();
}

async function disable(moduleId: string) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: false, config: {} });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  await settle();
}

async function gatewayEvent(t: string, d: Record<string, unknown>) {
  const r = await request(WORKER, "POST", "/gateway/events", { contract: 1, events: [{ t, s: 9, shard: [0, 1], receivedAt: new Date().toISOString(), d: { guild_id: GUILD, ...d } }] });
  expect(r.status).toBe(202);
  await settle();
}

let msgSeq = 810000000000000000n;
async function message(channelId: string, content: string, opts: { author?: string; bot?: boolean; roles?: string[]; attachments?: unknown[]; stickers?: unknown[]; id?: string } = {}) {
  const id = opts.id ?? String(++msgSeq);
  const author = opts.author ?? MEMBER;
  await gatewayEvent("MESSAGE_CREATE", {
    id,
    channel_id: channelId,
    content,
    author: { id: author, username: "ana", ...(opts.bot ? { bot: true } : {}) },
    member: { roles: opts.roles ?? memberRoles.get(author) ?? [] },
    attachments: opts.attachments ?? [],
    ...(opts.stickers ? { sticker_items: opts.stickers } : {}),
  });
  return id;
}

const sent = (channelId: string) => calls.filter((c) => c.fn === "sendMessage" && c.args[0] === channelId).map((c) => c.args[1] as { content?: string; embeds?: Array<{ title?: string; description?: string }>; components?: unknown[] } | string);

beforeAll(async () => {
  const migrations = readdirSync(resolve(__dirname, "../../kons/kon-dc/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  client = await migratedBase("kon-dc", migrations);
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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Filters" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
  calls.length = 0;
  emitted.length = 0;
});

// ── Pure parts ──────────────────────────────────────────────────────────────────────────────────

describe("kon-dc filters: the pure parts", () => {
  it("counts capitals, emoji and zalgo marks without a pattern from input", () => {
    expect(capsShare("HELLO world")).toEqual({ letters: 10, upper: 5 });
    expect(capsShare("<:PEPE:123456789012345678> ok")).toEqual({ letters: 2, upper: 0 });
    expect(countEmoji("hi 😀😀 🇪🇸 👨‍👩‍👧 ❤️ <:kit:123456789012345678> <a:dance:123456789012345679>")).toBe(7);
    expect(countEmoji("👍🏽")).toBe(1);
    expect(countEmoji("plain text")).toBe(0);
    const zalgo = "h̸̡̪̯ͨ͊̽̅̾e̬̩̾͛ͪ̈́̀́l̶̢͔l̡̛o̷";
    expect(zalgoShare(zalgo).marks).toBeGreaterThan(15);
    expect(zalgoShare("José, ¿qué tal? Ação").marks).toBe(0);
  });

  it("reads link hosts, also behind userinfo and in punycode", () => {
    expect(linkHosts("go to https://Discord.com/x and <http://evil.test/a> or https://discord.com@steam-gift.ru/")).toEqual(["discord.com", "evil.test", "steam-gift.ru"]);
    expect(linkHosts("https://dіscord.com")[0]).toMatch(/^xn--/);
    expect(linkHosts("no links, just http:// alone")).toEqual([]);
    expect(domainOf("https://*.Evil.test/path")).toBe("evil.test");
  });

  it("judges hosts: official, look-alikes, nitro bait, blocked and allowed sites", () => {
    const opts = { phishing: true, blocked: ["evil.test"], allowed: ["discord.me"] };
    for (const ok of ["discord.com", "cdn.discordapp.com", "discord.gg", "store.steampowered.com", "steamcommunity.com", "livestream.com", "youtube.com", "discord.me", "nitropay.com"]) {
      expect(judgeHost(ok, opts), ok).toBeNull();
    }
    for (const bad of ["discorcl.gift", "dlscord.com", "disc0rd-app.com", "discord-nitro.click", "steamcommunlty.com", "stearncommunity.ru", "steamcomunity.com", "free-nitro-drop.xyz", "discordapp.co"]) {
      expect(judgeHost(bad, opts), bad).toBe("phishing");
    }
    expect(judgeHost("a.evil.test", opts)).toBe("blocked");
    expect(judgeHost("notevil.test", opts)).toBeNull();
    expect(judgeHost("dlscord.com", { phishing: false, blocked: [], allowed: [] })).toBeNull();
    expect(skeleton("dlscorcl")).toBe(skeleton("discord"));
  });

  it("hashes repeated text the same, spaces and case aside", () => {
    expect(textHash("Buy  NOW\nplease")).toBe(textHash("buy now please"));
    expect(textHash("   ")).toBe("");
  });

  it("cleans names: dehoist, digits, zalgo, invisible characters and fancy letters", () => {
    const all = { dehoist: true, dehoistDigits: false, sanitize: true };
    expect(cleanName("!!! Zed", all)).toBe("Zed");
    expect(cleanName("007 Bond", all)).toBe("007 Bond");
    expect(cleanName("007 Bond", { ...all, dehoistDigits: true })).toBe("Bond");
    expect(cleanName("𝐁𝐨𝐛", all)).toBe("Bob");
    expect(cleanName("Ｓａｍ", all)).toBe("Sam");
    expect(cleanName("Z̸̡̪a̬̩l̶g͔o", all)).toBe("Zalgo");
    expect(cleanName("A​n‮a", all)).toBe("Ana");
    expect(cleanName("José", all)).toBe("José");
    expect(cleanName("👨‍👩‍👧 fam", all)).toBe("👨‍👩‍👧 fam");
    expect(cleanName("!!!", all)).toBe("");
    const config = { ...all, fallbackName: "Moderated nickname" };
    expect(fixedName("!!!", config)).toBe("Moderated nickname");
    expect(fixedName("Moderated nickname", config)).toBeNull();
    expect(fixedName("Ana", config)).toBeNull();
    // What it gives is already clean: the bot's own edit never loops.
    for (const n of ["!!! Zed", "𝐁𝐨𝐛", "Z̸̡̪a̬̩l̶g͔o", "!!!"]) expect(fixedName(fixedName(n, config)!, config)).toBeNull();
  });

  it("reads dangerous permissions from bitfields", () => {
    expect(permissionsOf(String(1n << 3n))).toBe(8n);
    expect(permissionsOf("nope")).toBe(0n);
    expect(dangerousNames((1n << 3n) | (1n << 17n) | (1n << 11n))).toEqual(["Administrator", "Mention Everyone"]);
  });
});

// ── Text filters ────────────────────────────────────────────────────────────────────────────────

describe("kon-dc filters: text-filters", () => {
  beforeAll(async () => {
    await enable("text-filters", {
      logChannelId: LOG,
      dramaChannelId: DRAMA,
      exemptRoleIds: [ROLE_EXEMPT],
      caps: true,
      emoji: true,
      emojiMax: 3,
      newlines: true,
      maxLines: 3,
      duplicates: true,
      duplicateCount: 3,
      blockedDomains: ["evil.test"],
      dmMember: true,
      strikes: 2,
    });
  });

  it("asks for the Message Content intent", async () => {
    const r = await request(WORKER, "GET", "/gateway/config");
    const intents = Number((await r.json()).intents);
    expect(intents & (1 << 15)).toBe(1 << 15);
  });

  it("a scam link: deleted, the member told, logged, and posted to the drama channel with buttons", async () => {
    const id = await message(CHANNEL, "free nitro! https://discorcl.gift/claim");
    expect(calls.find((c) => c.fn === "deleteMessage")!.args).toEqual([CHANNEL, id]);
    const dm = sent("212121212121212121")[0] as string;
    expect(dm).toBe(`Your message in <#${CHANNEL}> was removed: a suspected scam link.`);
    const log = sent(LOG)[0] as { embeds: Array<{ title: string; description: string }> };
    expect(log.embeds[0].title).toBe("🧹 Message filtered");
    expect(log.embeds[0].description).toContain(`<@${MEMBER}>`);
    expect(log.embeds[0].description).toContain("a suspected scam link");
    const drama = sent(DRAMA)[0] as { components: Array<{ components: Array<{ custom_id: string; label: string }> }> };
    expect(drama.components[0].components.map((b) => b.custom_id)).toEqual([
      `dc:text-filters:to-${MEMBER}`,
      `dc:text-filters:kick-${MEMBER}`,
      `dc:text-filters:ban-${MEMBER}`,
      `dc:text-filters:x-${MEMBER}`,
    ]);
    expect(emitted.find((e) => e.name === "dc:text-filters:hit")!.data).toMatchObject({ userId: MEMBER, filter: "phishing" });
  });

  it("the second strike in the window times the member out", async () => {
    await message(CHANNEL, "visit https://a.evil.test/page");
    const timeout = calls.find((c) => c.fn === "editMember")!;
    expect(timeout.args[1]).toBe(MEMBER);
    expect((timeout.args[2] as { communicationDisabledUntil: string }).communicationDisabledUntil).toBeTruthy();
    expect((sent(LOG)[0] as { embeds: Array<{ description: string }> }).embeds[0].description).toContain("a link to a blocked site");
  });

  it("capitals, emoji, lines and repeated text each hit; ordinary text does not", async () => {
    clockOffsetMs += 3600_000; // a fresh strike window
    const hitOf = async (text: string) => {
      calls.length = 0;
      emitted.length = 0;
      await message(CHANNEL, text);
      return (emitted.find((e) => e.name === "dc:text-filters:hit")?.data as { filter?: string } | undefined)?.filter ?? null;
    };
    expect(await hitOf("WHY IS EVERYONE SHOUTING HERE")).toBe("caps");
    expect(await hitOf("ok 😀😀😀😀")).toBe("emoji");
    expect(await hitOf("a\nb\nc\nd")).toBe("newlines");
    expect(await hitOf("A normal message, with Names.")).toBeNull();
    expect(await hitOf("buy my stuff")).toBeNull();
    expect(await hitOf("Buy my  stuff")).toBeNull();
    expect(await hitOf("buy MY stuff")).toBe("duplicate");
  });

  it("exempt roles, bots and webhooks are never filtered", async () => {
    await message(CHANNEL, "https://dlscord.com/x", { roles: [ROLE_EXEMPT] });
    await message(CHANNEL, "https://dlscord.com/x", { author: "888888888888888888", bot: true });
    expect(calls.some((c) => c.fn === "deleteMessage")).toBe(false);
  });

  it("drama buttons: only with the permission, only on a member below, then the post is closed", async () => {
    const ban = `dc:text-filters:ban-${MEMBER}`;
    expect((await respond(component(ban, MOD, PERM.none))).text).toBe("You do not have the permission for that.");
    // The moderator does not outrank an admin.
    memberRoles.set("454545454545454545", [ROLE_ADMIN]);
    expect((await respond(component(`dc:text-filters:ban-454545454545454545`, MOD, PERM.ban))).text).toBe("That member's highest role is not below yours.");
    expect((await respond(component(`dc:text-filters:kick-${OWNER}`, MOD, String(1n << 1n)))).text).toBe("That member is protected.");

    const done = await respond(component(ban, MOD, PERM.ban));
    expect(done.type).toBe(7);
    expect(done.text).toBe(`<@${MEMBER}> banned by **Mod**.`);
    expect(done.components).toEqual([]);
    expect(calls.find((c) => c.fn === "ban")!.args.slice(0, 2)).toEqual([GUILD, MEMBER]);

    const dismissed = await respond(component(`dc:text-filters:x-${MEMBER}`, MOD, String(1n << 13n)));
    expect(dismissed.type).toBe(7);
    expect(dismissed.text).toBe("Dismissed by **Mod**.");
  });

  afterAll(async () => {
    await disable("text-filters");
  });
});

// ── Text filters: each filter's own conditions ─────────────────────────────────────────────────

describe("kon-dc filters: text-filters per filter", () => {
  type Config = Parameters<typeof textHit>[1];
  const ZALGO = "h̸̡̪̯ͨ͊̽̅̾e̬̩̾͛ͪ̈́̀́l̶̢͔l̡̛o̷";

  it("the new text is translated, with its placeholders, and no key is defined twice", async () => {
    const { TEXTS } = await import("../../kons/kon-dc/dc.i18n.texts");
    const holes = (t: string) => [...t.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");
    const row = TEXTS.find(([en]) => en === "strike {n} of {max}")!;
    expect(row).toBeTruthy();
    expect(holes(row[1])).toBe("max,n");
    expect(holes(row[2])).toBe("max,n");
    expect(new Set(TEXTS.map(([en]) => en)).size).toBe(TEXTS.length);
  });

  it("an old config still parses, and each filter then does what the global settings say", () => {
    const old = textFiltersModule.config.parse({ exemptRoleIds: [ROLE_EXEMPT], exemptChannelIds: [LOG], caps: true, dmMember: true, strikes: 3 }) as Config;
    expect(old.filterRules).toEqual({});
    expect(hitPlan(old, "caps", MEMBER)).toEqual({ remove: true, dm: true, timeoutNow: 0, strikes: 3, strikeKey: `strike:${MEMBER}`, strikeOnly: false });
    expect(filterApplies(old, "caps", CHANNEL, [ROLE_LOW])).toBe(true);
    expect(filterApplies(old, "caps", LOG, [ROLE_LOW])).toBe(false);
    expect(filterApplies(old, "caps", CHANNEL, [ROLE_EXEMPT])).toBe(false);
    expect(textHit("WHY IS EVERYONE SHOUTING HERE", old)).toBe("caps");
  });

  it("an override replaces only what it sets", () => {
    const config = textFiltersModule.config.parse({
      exemptRoleIds: [ROLE_EXEMPT],
      caps: true,
      emoji: true,
      emojiMax: 1,
      phishing: true,
      blockedDomains: ["dlscord.com"],
      strikes: 3,
      filterRules: { caps: { onlyChannelIds: [CAPS_ONLY], exemptRoleIds: [] }, phishing: { action: "strike", strikes: 5 } },
    }) as Config;
    expect(filterApplies(config, "caps", CHANNEL, [])).toBe(false);
    expect(filterApplies(config, "caps", CAPS_ONLY, [ROLE_EXEMPT])).toBe(true);
    expect(filterApplies(config, "phishing", CHANNEL, [ROLE_EXEMPT])).toBe(false);
    // Caps does not run here, so the next filter in line is judged.
    const shout = "WHY IS EVERYONE SHOUTING 😀😀";
    expect(textHit(shout, config, (id) => filterApplies(config, id, CAPS_ONLY, []))).toBe("caps");
    expect(textHit(shout, config, (id) => filterApplies(config, id, CHANNEL, []))).toBe("emoji");
    // A blocked site where the blocked-sites filter does not run is still judged by the scam filter.
    expect(textHit("https://dlscord.com/x", config)).toBe("blocked-link");
    expect(textHit("https://dlscord.com/x", config, (id) => id !== "blocked-link")).toBe("phishing");
    expect(textHit("https://dlscord.com/x", config, (id) => id !== "blocked-link" && id !== "phishing")).toBeNull();
    expect(hitPlan(config, "phishing", MEMBER)).toMatchObject({ remove: false, dm: false, strikes: 5, strikeKey: `strike:phishing:${MEMBER}`, strikeOnly: true });
    expect(textFiltersModule.config.safeParse({ filterRules: { caps: { action: "ban" } } }).success).toBe(false);
    expect(textFiltersModule.config.safeParse({ filterRules: { words: {} } }).success).toBe(false);
  });

  describe("in a server", () => {
    beforeAll(async () => {
      clockOffsetMs += 3600_000;
      await enable("text-filters", {
        logChannelId: LOG,
        exemptRoleIds: [ROLE_EXEMPT],
        caps: true,
        emoji: true,
        emojiMax: 3,
        newlines: true,
        maxLines: 3,
        strikes: 0,
        filterRules: {
          caps: { onlyChannelIds: [CAPS_ONLY] },
          emoji: { exemptRoleIds: [ROLE_LOW] },
          newlines: { action: "strike", strikes: 2 },
          zalgo: { action: "delete_timeout", timeoutMinutes: 5 },
          phishing: { action: "delete_warn" },
        },
      });
    });

    const hitOf = async (channelId: string, text: string, roles?: string[]) => {
      calls.length = 0;
      emitted.length = 0;
      await message(channelId, text, roles ? { roles } : {});
      return (emitted.find((e) => e.name === "dc:text-filters:hit")?.data as { filter?: string } | undefined)?.filter ?? null;
    };

    it("only in some channels; own exempt roles instead of the global ones", async () => {
      expect(await hitOf(CHANNEL, "WHY IS EVERYONE SHOUTING HERE")).toBeNull();
      expect(await hitOf(CAPS_ONLY, "WHY IS EVERYONE SHOUTING HERE")).toBe("caps");
      // MEMBER has ROLE_LOW, exempt from the emoji filter only.
      expect(await hitOf(CHANNEL, "ok 😀😀😀😀")).toBeNull();
      expect(await hitOf(CHANNEL, "ok 😀😀😀😀", [ROLE_EXEMPT])).toBe("emoji");
      // The other filters keep the global exemptions.
      expect(await hitOf(CHANNEL, "see https://dlscord.com/x", [ROLE_EXEMPT])).toBeNull();
    });

    it("strike only: the message stays, the strike is logged, the second one times out", async () => {
      expect(await hitOf(CHANNEL, "a\nb\nc\nd")).toBe("newlines");
      expect(calls.some((c) => c.fn === "deleteMessage" || c.fn === "editMember")).toBe(false);
      expect((sent(LOG)[0] as { embeds: Array<{ description: string }> }).embeds[0].description).toContain("Done: strike 1 of 2");
      expect(await hitOf(CHANNEL, "a\nb\nc\nd")).toBe("newlines");
      expect(calls.some((c) => c.fn === "deleteMessage")).toBe(false);
      expect(calls.find((c) => c.fn === "editMember")!.args[1]).toBe(MEMBER);
    });

    it("delete and time out at once, for the filter's own minutes", async () => {
      expect(await hitOf(CHANNEL, ZALGO)).toBe("zalgo");
      expect(calls.some((c) => c.fn === "deleteMessage")).toBe(true);
      const until = (calls.find((c) => c.fn === "editMember")!.args[2] as { communicationDisabledUntil: string }).communicationDisabledUntil;
      const minutes = (Date.parse(until) - (Date.now() + clockOffsetMs)) / 60_000;
      expect(minutes).toBeGreaterThan(4.9);
      expect(minutes).toBeLessThanOrEqual(5);
    });

    it("delete and warn: the member gets a DM though the global setting is off", async () => {
      expect(await hitOf(CHANNEL, "free nitro https://discorcl.gift/claim")).toBe("phishing");
      expect(calls.some((c) => c.fn === "deleteMessage")).toBe(true);
      expect(sent("212121212121212121")[0]).toBe(`Your message in <#${CHANNEL}> was removed: a suspected scam link.`);
      // Caps has no action of its own: the global settings (delete, no DM).
      expect(await hitOf(CAPS_ONLY, "WHY IS EVERYONE SHOUTING HERE")).toBe("caps");
      expect(calls.some((c) => c.fn === "deleteMessage")).toBe(true);
      expect(calls.some((c) => c.fn === "openDm")).toBe(false);
    });

    afterAll(async () => {
      await disable("text-filters");
    });
  });
});

// ── Channel rules ───────────────────────────────────────────────────────────────────────────────

describe("kon-dc filters: channel-rules", () => {
  beforeAll(async () => {
    await enable("channel-rules", {
      logChannelId: LOG,
      mediaOnlyChannelIds: [MEDIA],
      autoDelete: [{ channelId: AUTO, seconds: 30 }],
      honeypotChannelId: HONEY,
    });
  });

  it("media-only: text goes with a notice that goes too; files, stickers and links stay", async () => {
    const id = await message(MEDIA, "nice pic everyone");
    expect(calls.find((c) => c.fn === "deleteMessage")!.args).toEqual([MEDIA, id]);
    const notice = sent(MEDIA)[0] as string;
    expect(notice).toBe(`<@${MEMBER}>, this channel is for images, files and links only.`);
    const noticeId = String(messageSeq);

    calls.length = 0;
    await message(MEDIA, "look", { attachments: [{ filename: "cat.png", content_type: "image/png" }] });
    await message(MEDIA, "", { stickers: [{ id: "1" }] });
    await message(MEDIA, "see https://example.test/cat.png");
    // No content at all is what comes without the Message Content intent: left alone.
    await message(MEDIA, "");
    expect(calls.some((c) => c.fn === "deleteMessage")).toBe(false);

    clockOffsetMs += 11_000;
    await engine.tick();
    await settle();
    expect(calls.find((c) => c.fn === "deleteMessage")!.args).toEqual([MEDIA, noticeId]);
  });

  it("auto-delete: messages go after N seconds in one batch, pinned ones stay", async () => {
    const a = await message(AUTO, "one");
    const b = await message(AUTO, "two", { author: "888888888888888888", bot: true });
    const c = await message(AUTO, "three");
    pinnedIds = [c];
    await engine.tick();
    await settle();
    expect(calls.some((x) => x.fn === "bulkDelete")).toBe(false);

    clockOffsetMs += 40_000;
    calls.length = 0;
    await engine.tick();
    await settle();
    const bulk = calls.find((x) => x.fn === "bulkDelete")!;
    expect(bulk.args[0]).toBe(AUTO);
    expect([...(bulk.args[1] as string[])].sort()).toEqual([a, b].sort());
    pinnedIds = [];
  });

  it("honeypot: a member who writes there is softbanned and logged; staff are not", async () => {
    await message(HONEY, "hello", { author: STAFF });
    expect(calls.some((c) => c.fn === "ban")).toBe(false);

    calls.length = 0;
    const spammer = "464646464646464646";
    const id = await message(HONEY, "free crypto", { author: spammer });
    expect(calls.find((c) => c.fn === "deleteMessage")!.args).toEqual([HONEY, id]);
    expect(calls.find((c) => c.fn === "ban")!.args).toEqual([GUILD, spammer, "Honeypot channel", 86_400]);
    expect(calls.find((c) => c.fn === "unban")!.args.slice(0, 2)).toEqual([GUILD, spammer]);
    const log = sent(LOG)[0] as { embeds: Array<{ description: string }> };
    expect(log.embeds[0].description).toBe(`<@${spammer}> wrote in <#${HONEY}>: softban.`);

    // A second message in the same minute is deleted, not acted on twice.
    calls.length = 0;
    await message(HONEY, "again", { author: spammer });
    expect(calls.some((c) => c.fn === "deleteMessage")).toBe(true);
    expect(calls.some((c) => c.fn === "ban")).toBe(false);
  });

  afterAll(async () => {
    await disable("channel-rules");
  });
});

// ── Channel rules: auto-delete by content ──────────────────────────────────────────────────────

describe("kon-dc filters: auto-delete by content", () => {
  type Rule = Parameters<typeof autoDeleteTakes>[0];
  const ruleOf = (r: Record<string, unknown>) => (channelRulesModule.config.parse({ autoDelete: [{ channelId: AUTO, seconds: 30, ...r }] }) as { autoDelete: Rule[] }).autoDelete[0];
  const png = [{ name: "cat.png", contentType: "image/png" }];

  it("an old rule still parses and acts as before", () => {
    const old = ruleOf({ onlyBots: true });
    expect(old).toMatchObject({ from: "anyone", content: "any", words: [] });
    expect(old.pattern).toBeUndefined();
    expect(autoDeleteTakes(old, { isBot: true, text: "x" })).toBe(true);
    expect(autoDeleteTakes(old, { isBot: false, text: "x" })).toBe(false);
    expect(autoDeleteTakes(ruleOf({}), { isBot: false, text: "" })).toBe(true);
  });

  it("each condition, and all of them together", () => {
    const take = (r: Record<string, unknown>, m: Partial<Parameters<typeof autoDeleteTakes>[1]>) => autoDeleteTakes(ruleOf(r), { isBot: false, text: "", ...m });
    expect(take({ content: "links" }, { text: "see https://x.test" })).toBe(true);
    expect(take({ content: "links" }, { text: "no link" })).toBe(false);
    expect(take({ content: "invites" }, { text: "join discord.gg/abc" })).toBe(true);
    expect(take({ content: "invites" }, { text: "https://discord.com/channels/1/2" })).toBe(false);
    expect(take({ content: "attachments" }, { attachments: [{ name: "a.pdf", contentType: "application/pdf" }] })).toBe(true);
    expect(take({ content: "images" }, { attachments: [{ name: "a.pdf", contentType: "application/pdf" }] })).toBe(false);
    expect(take({ content: "images" }, { attachments: [{ name: "SHOT.JPG", contentType: null }] })).toBe(true);
    expect(take({ content: "text_only" }, { text: "hi" })).toBe(true);
    expect(take({ content: "text_only" }, { text: "hi", attachments: png })).toBe(false);
    expect(take({ content: "text_only" }, { text: "hi", stickers: 1 })).toBe(false);
    expect(take({ content: "text_only" }, { text: "" })).toBe(false);
    expect(take({ words: ["spoiler", "leak*"] }, { text: "big SPOILER ahead" })).toBe(true);
    expect(take({ words: ["spoiler", "leak*"] }, { text: "it leaked" })).toBe(true);
    expect(take({ words: ["spoiler"] }, { text: "spoilers" })).toBe(false);
    expect(take({ pattern: "order\\s*#\\d{3,}" }, { text: "Order #123" })).toBe(true);
    expect(take({ from: "humans" }, { isBot: true, text: "x" })).toBe(false);
    expect(take({ from: "bots", content: "links", words: ["buy"] }, { isBot: true, text: "buy https://x.test" })).toBe(true);
    expect(take({ from: "bots", content: "links", words: ["buy"] }, { isBot: true, text: "https://x.test" })).toBe(false);
    expect(hasInvite("discordapp.com/invite/xyz")).toBe(true);
  });

  it("a bad pattern, or bots-only with humans, is refused when saved", async () => {
    const bad = await request("staff", "PUT", `/guilds/${GUILD}/modules/channel-rules`, { enabled: true, config: { autoDelete: [{ channelId: AUTO, seconds: 30, pattern: "(?=x)" }] } });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(await bad.json())).toContain("Not a valid RE2 pattern");
    expect(channelRulesModule.config.safeParse({ autoDelete: [{ channelId: AUTO, seconds: 30, onlyBots: true, from: "humans" }] }).success).toBe(false);
    expect(channelRulesModule.config.safeParse({ autoDelete: [{ channelId: AUTO, seconds: 30, content: "videos" }] }).success).toBe(false);
  });

  describe("in a server", () => {
    beforeAll(async () => {
      await enable("channel-rules", {
        autoDelete: [
          { channelId: AD_LINKS, seconds: 10, content: "links" },
          { channelId: AD_INVITES, seconds: 10, content: "invites", from: "humans" },
          { channelId: AD_IMAGES, seconds: 10, content: "images" },
          { channelId: AD_TEXT, seconds: 10, content: "text_only" },
          { channelId: AD_WORDS, seconds: 10, words: ["spoiler", "leak*"] },
          { channelId: AD_PATTERN, seconds: 10, pattern: "order\\s*#\\d{3,}" },
        ],
      });
    });

    it("asks for Message Content when a rule reads what a message holds", async () => {
      const intents = Number((await (await request(WORKER, "GET", "/gateway/config")).json()).intents);
      expect(intents & (1 << 15)).toBe(1 << 15);
    });

    it("only the messages that fit are deleted, after the rule's delay", async () => {
      const bot = { author: "888888888888888888", bot: true };
      const take: string[] = [];
      const keep: string[] = [];
      take.push(await message(AD_LINKS, "see https://x.test/a"));
      keep.push(await message(AD_LINKS, "no link here"));
      take.push(await message(AD_INVITES, "join discord.gg/abc"));
      keep.push(await message(AD_INVITES, "join discord.gg/abc", bot));
      keep.push(await message(AD_INVITES, "hello"));
      take.push(await message(AD_IMAGES, "", { attachments: [{ filename: "cat.png", content_type: "image/png" }] }));
      keep.push(await message(AD_IMAGES, "", { attachments: [{ filename: "rules.pdf", content_type: "application/pdf" }] }));
      take.push(await message(AD_TEXT, "just text"));
      keep.push(await message(AD_TEXT, "look", { attachments: [{ filename: "cat.png", content_type: "image/png" }] }));
      keep.push(await message(AD_TEXT, ""));
      take.push(await message(AD_WORDS, "big SPOILER ahead"));
      take.push(await message(AD_WORDS, "it leaked yesterday"));
      keep.push(await message(AD_WORDS, "no spoilers please"));
      take.push(await message(AD_PATTERN, "my Order #12345"));
      keep.push(await message(AD_PATTERN, "order #12"));

      calls.length = 0;
      clockOffsetMs += 20_000;
      await engine.tick();
      await settle();
      const deleted = calls.flatMap((c) => (c.fn === "bulkDelete" ? (c.args[1] as string[]) : c.fn === "deleteMessage" ? [c.args[1] as string] : []));
      expect([...deleted].sort()).toEqual([...take].sort());
      for (const id of keep) expect(deleted).not.toContain(id);
    });

    afterAll(async () => {
      await disable("channel-rules");
    });
  });
});

// ── Nicknames ───────────────────────────────────────────────────────────────────────────────────

describe("kon-dc filters: nicknames", () => {
  beforeAll(async () => {
    await enable("nicknames", { exemptRoleIds: [ROLE_EXEMPT] });
  });

  it("dehoists and sanitizes on join and on change, and does not loop on its own edit", async () => {
    const zed = "474747474747474747";
    await gatewayEvent("GUILD_MEMBER_ADD", { user: { id: zed, username: "zed", global_name: "!!!Zed" }, roles: [] });
    expect(calls.find((c) => c.fn === "editMember")!.args.slice(0, 3)).toEqual([GUILD, zed, { nick: "Zed" }]);

    calls.length = 0;
    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: zed, username: "zed", global_name: "!!!Zed" }, nick: "Zed", roles: [] });
    expect(calls.some((c) => c.fn === "editMember")).toBe(false);

    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: zed, username: "zed" }, nick: "𝐁𝐨𝐛", roles: [] });
    expect(calls.find((c) => c.fn === "editMember")!.args[2]).toEqual({ nick: "Bob" });

    calls.length = 0;
    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: zed, username: "zed" }, nick: "!!!", roles: [] });
    expect(calls.find((c) => c.fn === "editMember")!.args[2]).toEqual({ nick: "Moderated nickname" });

    calls.length = 0;
    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: zed, username: "zed" }, nick: "!exempt", roles: [ROLE_EXEMPT] });
    await gatewayEvent("GUILD_MEMBER_UPDATE", { user: { id: OWNER, username: "owner" }, nick: "!boss", roles: [] });
    expect(calls.some((c) => c.fn === "editMember")).toBe(false);
  });

  it("/dehoist: only with Manage Nicknames; sweeps in chunks and posts the result", async () => {
    expect((await respond(command("dehoist"))).text).toBe("You do not have the permission for that.");

    members = Array.from({ length: 30 }, (_, i) => ({ id: String(480000000000000000n + BigInt(i)), bot: false, roles: [], username: `u${i}`, globalName: `!u${i}`, nick: null }));
    members.push({ id: "490000000000000000", bot: true, roles: [], username: "!bot", globalName: null, nick: null });
    members.push({ id: "490000000000000001", bot: false, roles: [], username: "fine", globalName: "Fine", nick: null });
    const first = await respond(command("dehoist", PERM.nicknames));
    expect(first.text).toBe("Sweeping the member list in the background; I will post the result here.");
    expect(calls.filter((c) => c.fn === "editMember")).toHaveLength(20);
    expect((await respond(command("dehoist", PERM.nicknames))).text).toBe("A sweep is already running.");

    calls.length = 0;
    clockOffsetMs += 6000;
    await engine.tick();
    await settle();
    expect(calls.filter((c) => c.fn === "editMember")).toHaveLength(10);
    expect(sent(CHANNEL)[0]).toBe("Dehoist finished: 30 of 32 names changed.");

    members = [{ id: "490000000000000001", bot: false, roles: [], username: "fine", globalName: "Fine", nick: null }];
    expect((await respond(command("dehoist", PERM.nicknames))).text).toBe("Dehoist finished: 0 of 1 names changed.");
  });

  afterAll(async () => {
    await disable("nicknames");
  });
});

// ── Security watches ────────────────────────────────────────────────────────────────────────────

describe("kon-dc filters: security watches", () => {
  const trusted = "484848484848484848";
  const rogue = "494949494949494949";
  const ROLE_X = "333333333333333399";
  const audit = (executor: string, action: number, target: string, changes: unknown[]) =>
    gatewayEvent("GUILD_AUDIT_LOG_ENTRY_CREATE", { user_id: executor, action_type: action, target_id: target, changes });
  const alerts = () => sent(LOG).map((m) => (m as { embeds: Array<{ title: string; description: string }> }).embeds[0]);

  beforeAll(async () => {
    vanity = "kitsune";
    await enable("security", {
      alertChannelId: LOG,
      trustedUserIds: [trusted],
      antiNuke: false,
      removeUntrustedBots: false,
      watchDangerousPerms: true,
      revertDangerousPerms: true,
      watchVanity: true,
    });
  });

  it("existing servers keep behaving as before: the watches are off by default", async () => {
    const r = await request("staff", "GET", "/modules");
    const security = ((await r.json()).docs as Array<{ id: string; configSchema?: { properties?: Record<string, { default?: unknown }> } }>).find((m) => m.id === "security");
    const props = security!.configSchema!.properties!;
    expect(props.watchDangerousPerms.default).toBe(false);
    expect(props.revertDangerousPerms.default).toBe(false);
    expect(props.watchVanity.default).toBe(false);
  });

  it("a role given Administrator by an untrusted member: alerted and taken back; by a trusted one: alerted only", async () => {
    await audit(rogue, 31, ROLE_X, [{ key: "permissions", old_value: String(1n << 11n), new_value: String((1n << 11n) | (1n << 3n) | (1n << 10n)) }]);
    const edit = calls.find((c) => c.fn === "editRole")!;
    expect(edit.args.slice(0, 3)).toEqual([GUILD, ROLE_X, { permissions: String((1n << 11n) | (1n << 10n)) }]);
    expect(alerts()[0].title).toBe("🛡️ Dangerous permissions given");
    expect(alerts()[0].description).toBe(`<@${rogue}> gave the role <@&${ROLE_X}>: Administrator. I took them back.`);

    calls.length = 0;
    await audit(trusted, 31, ROLE_X, [{ key: "permissions", old_value: "0", new_value: String(1n << 2n) }]);
    expect(calls.some((c) => c.fn === "editRole")).toBe(false);
    expect(alerts()[0].description).toContain("A trusted member did it: left as it is.");

    // Harmless permissions, and the bot's own revert, say nothing.
    calls.length = 0;
    await audit(rogue, 31, ROLE_X, [{ key: "permissions", old_value: "0", new_value: String(1n << 11n) }]);
    await audit(BOT, 31, ROLE_X, [{ key: "permissions", old_value: "0", new_value: String(1n << 3n) }]);
    expect(calls.some((c) => c.fn === "sendMessage" || c.fn === "editRole")).toBe(false);
  });

  it("a role holding dangerous permissions given to a member: alerted and the role taken back", async () => {
    await audit(rogue, 25, MEMBER, [{ key: "$add", new_value: [{ id: ROLE_ADMIN, name: "Admin" }, { id: ROLE_LOW, name: "Member" }] }]);
    expect(calls.filter((c) => c.fn === "removeRole").map((c) => c.args)).toEqual([[GUILD, MEMBER, ROLE_ADMIN]]);
    expect(alerts()[0].title).toBe("🛡️ Dangerous role given");
    expect(alerts()[0].description).toBe(`<@${rogue}> gave <@${MEMBER}>: <@&${ROLE_ADMIN}> (Administrator). I took the role back.`);

    calls.length = 0;
    await audit(rogue, 25, MEMBER, [{ key: "$add", new_value: [{ id: ROLE_LOW, name: "Member" }] }]);
    expect(calls.some((c) => c.fn === "removeRole" || c.fn === "sendMessage")).toBe(false);
  });

  it("the vanity URL: remembered when switched on, alerted when it changes", async () => {
    await gatewayEvent("GUILD_UPDATE", { id: GUILD, name: "Filters", vanity_url_code: "kitsune", premium_tier: 3 });
    expect(sent(LOG)).toHaveLength(0);
    await gatewayEvent("GUILD_UPDATE", { id: GUILD, name: "Filters", vanity_url_code: "stolen", premium_tier: 3 });
    expect(alerts()[0].title).toBe("🛡️ Vanity URL changed");
    expect(alerts()[0].description).toContain("discord.gg/kitsune");
    expect(alerts()[0].description).toContain("discord.gg/stolen");
    expect(alerts()[0].description).toContain("I cannot set it back through Discord's API");
    calls.length = 0;
    await gatewayEvent("GUILD_UPDATE", { id: GUILD, name: "Filters", vanity_url_code: "stolen", premium_tier: 3 });
    expect(sent(LOG)).toHaveLength(0);
  });
});
