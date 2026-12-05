/**
 * kon-dc (moderation block): /softban, temporary bans, /unban, /massban with a confirmation, mod
 * notes and /note-delete, bans by id of someone not in the server (hackban), /case view and reason, evidence, /purge filters, /lock and /unlock, moderator roles,
 * warning points that expire; AutoMod's keyword presets; the Logs module's audit log and voice
 * entries. Real Postgres (PGlite) with row security, a fake Discord and a movable clock.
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
import { automodRules, LOCK_BITS, parseIds } from "../../kons/kon-dc/dc.moderation";
import { registeredModule } from "../../kons/kon-dc/dc.modules";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import { DiscordApiError, type DiscordRest, type DiscordSettings, type TranscriptMessage } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, sqlAs, testAuth } from "./helpers/safe-kons-bench";

// Migrating PGlite can take minutes on a busy machine.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 600_000 });

const GUILD = "171717171717171717";
const CHANNEL = "222222222222222222";
const LOG = "232323232323232323";
const LOGS_CHANNEL = "242424242424242424";
const OWNER = "199999999999999999";
const MOD = "444444444444444444";
const MOD_ROLE = "333333333333333334";
const HELPER_ROLE = "333333333333333336";
const LOW_ROLE = "333333333333333335";
const WORKER = { agent: ["kon:dc:gateway-config", "kon:dc:ingest-gateway-events"] };
const BOT = "999999999999999999";
// Kick, Ban, Manage Channels, Manage Messages, Moderate Members.
const MOD_PERMS = String((1n << 1n) | (1n << 2n) | (1n << 4n) | (1n << 13n) | (1n << 40n));

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: BOT,
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 900000000000000000n;
const memberRoles = new Map<string, string[]>();
/** Users Discord says are not banned (unban answers 404). */
const notBanned = new Set<string>();
/** Users Discord refuses to ban (403). */
const banRefused = new Set<string>();
/** Accounts that are not in the server: Discord answers 404 (Unknown Member) for them. */
const notMembers = new Set<string>();
let page: TranscriptMessage[] = [];
let overwrites: Array<{ id: string; type: 0 | 1; allow: string; deny: string }> = [];

const fakeRest = new Proxy({} as DiscordRest, {
  get(_t, fn: string) {
    return async (...args: unknown[]) => {
      calls.push({ fn, args });
      if (fn === "sendMessage") return { id: String(++messageSeq) };
      if (fn === "openDm") return "565656565656565656";
      if (fn === "syncGuildCommands" || fn === "listAutoModRules") return [];
      if (fn === "getGuildOwner") return OWNER;
      if (fn === "getMember") {
        if (notMembers.has(args[1] as string)) throw new DiscordApiError(404, "/members", '{"code":10007}');
        return { roles: memberRoles.get(args[1] as string) ?? [], nick: null };
      }
      if (fn === "listRoles") {
        return [
          { id: GUILD, name: "@everyone", permissions: "0", position: 0, managed: false },
          { id: LOW_ROLE, name: "Member", permissions: "0", position: 1, managed: false },
          { id: HELPER_ROLE, name: "Helper", permissions: "0", position: 2, managed: false },
          { id: MOD_ROLE, name: "Mod", permissions: "0", position: 3, managed: false },
        ];
      }
      if (fn === "unban" && notBanned.has(args[1] as string)) throw new DiscordApiError(404, "/bans", '{"code":10026}');
      if (fn === "ban" && banRefused.has(args[1] as string)) throw new DiscordApiError(403, "/bans", '{"code":50013}');
      if (fn === "recentMessages") {
        return [1, 2, 3].map((n) => ({ id: String(800000000000000000n + BigInt(n)), authorId: MOD, timestamp: new Date(Date.now() + clockOffsetMs - 60_000).toISOString() }));
      }
      if (fn === "messagePage") return page;
      if (fn === "getChannel") return { id: args[0], type: 0, guildId: GUILD, parentId: null, nsfw: false, overwrites };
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

interface As {
  sub?: string;
  perms?: string;
  roles?: string[];
}

function command(name: string, options: Record<string, unknown> = {}, as: As = {}) {
  const list = Object.entries(options).map(([n, value]) => ({ name: n, value }));
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: { user: { id: MOD, username: "mod", global_name: "Mod" }, roles: as.roles ?? [MOD_ROLE], permissions: as.perms ?? MOD_PERMS },
    data: { name, options: as.sub ? [{ type: 1, name: as.sub, options: list }] : list },
  };
}

function component(customId: string, as: As = {}) {
  return {
    type: 3,
    id: "2",
    token: "component-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    message: { id: "800000000000000009" },
    member: { user: { id: MOD, username: "mod" }, roles: as.roles ?? [MOD_ROLE], permissions: as.perms ?? MOD_PERMS },
    data: { custom_id: customId, component_type: 2 },
  };
}

/** The answer's data: direct, or the deferred edit. */
async function answer(body: unknown): Promise<{ content?: string; embeds?: Array<Record<string, unknown>>; components?: Array<{ components: Array<{ custom_id: string }> }>; flags?: number }> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  if (r.type === 4 || r.type === 7) return r.data;
  const edit = await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"));
  const payload = edit.args[1];
  // Deferred: whether it is private was said in the first answer.
  const flags = Number(r.data?.flags ?? 0);
  return typeof payload === "string" ? { content: payload, flags } : { ...(payload as { content?: string }), flags };
}

const said = async (body: unknown) => (await answer(body)).content ?? "";

async function enable(moduleId: string, config: Record<string, unknown>) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: true, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  await settle();
}

async function gatewayEvent(t: string, d: Record<string, unknown>) {
  const r = await request(WORKER, "POST", "/gateway/events", { contract: 1, events: [{ t, s: 9, shard: [0, 1], receivedAt: new Date().toISOString(), d: { guild_id: GUILD, ...d } }] });
  expect(r.status).toBe(202);
  await settle();
}

const logEmbeds = (channel = LOG) =>
  calls.filter((c) => c.fn === "sendMessage" && c.args[0] === channel).flatMap((c) => ((c.args[1] as { embeds?: Array<Record<string, unknown>> }).embeds ?? []) as Array<{ title?: string; description?: string }>);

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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Moderation plus" })).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
});

describe("kon-dc moderation: bans", () => {
  beforeAll(async () => {
    await enable("moderation", { logChannelId: LOG, dmMember: false });
  });

  it("/softban bans with message deletion, unbans at once and records a case", async () => {
    const who = "510000000000000001";
    expect(await said(command("softban", { member: who, reason: "spam links" }))).toBe(
      `Case #1: <@${who}> was softbanned: removed, with their messages of the last 24 h deleted.`
    );
    const ban = calls.find((c) => c.fn === "ban")!;
    expect(ban.args.slice(0, 2)).toEqual([GUILD, who]);
    expect(ban.args[3]).toBe(24 * 3600);
    const order = calls.filter((c) => c.fn === "ban" || c.fn === "unban").map((c) => c.fn);
    expect(order).toEqual(["ban", "unban"]);
    expect(logEmbeds()[0]).toMatchObject({ title: "Case #1 · softban" });
    // The owner is never a target.
    expect(await said(command("softban", { member: OWNER }))).toBe("You cannot do that to the server's owner.");
  });

  it("/ban with a duration lifts itself on schedule (it survives restarts: a stored schedule)", async () => {
    const who = "510000000000000002";
    expect(await said(command("ban", { member: who, reason: "cool off", duration: 60 }))).toBe(`Case #2: <@${who}> was banned for 1 h.`);
    expect(logEmbeds()[0]).toMatchObject({ title: "Case #2 · tempban" });
    const due = await sqlAs<{ key: string }>(client, "staff", `SELECT key FROM dc_schedules WHERE module_id = 'moderation' AND guild_id = '${GUILD}'`);
    expect(due.map((r) => r.key)).toContain(`unban-${who}`);

    calls.length = 0;
    clockOffsetMs += 61 * 60_000;
    await engine.tick();
    await settle();
    expect(calls.find((c) => c.fn === "unban")!.args.slice(0, 2)).toEqual([GUILD, who]);
    expect(logEmbeds()[0]).toMatchObject({ title: "Case #3 · unban", description: expect.stringContaining(`<@${BOT}>`) });
  });

  it("a ban for good cancels a temporary one", async () => {
    const who = "510000000000000003";
    await said(command("ban", { member: who, duration: 30 }));
    await said(command("ban", { member: who, reason: "for good" }));
    const due = await sqlAs(client, "staff", `SELECT key FROM dc_schedules WHERE key = 'unban-${who}'`);
    expect(due).toHaveLength(0);
  });

  it("/unban takes a user id, checks it and says when nobody is banned", async () => {
    expect(await said(command("unban", { user_id: "not-an-id" }))).toBe("That is not a user id (15 to 20 digits).");
    notBanned.add("510000000000000004");
    expect(await said(command("unban", { user_id: "510000000000000004" }))).toBe("<@510000000000000004> is not banned here.");
    const text = await said(command("unban", { user_id: " 510000000000000005 ", reason: "appeal accepted" }));
    expect(text).toMatch(/^Case #\d+: <@510000000000000005> was unbanned\.$/);
    expect(calls.find((c) => c.fn === "unban")!.args.slice(0, 2)).toEqual([GUILD, "510000000000000005"]);
  });

  it("/massban asks first, then bans and counts; the owner is skipped and a press works once", async () => {
    expect(parseIds("<@510000000000000010>, 510000000000000011  nope 510000000000000011")).toEqual({ ids: ["510000000000000010", "510000000000000011"], invalid: 1 });
    banRefused.add("510000000000000012");
    const ask = await answer(command("massban", { ids: `510000000000000010, 510000000000000011 510000000000000012 ${OWNER} bad`, reason: "raid" }));
    expect(ask.content).toBe("Ban 4 accounts? Nothing happens until you confirm. 1 words were not user ids and are left out.");
    expect(calls.some((c) => c.fn === "ban")).toBe(false);
    const [ok, no] = ask.components![0].components.map((c) => c.custom_id);
    expect(ok).toMatch(/^dc:moderation:massban-ok-\d+$/);
    expect(no).toMatch(/^dc:moderation:massban-no-\d+$/);

    const done = await said(component(ok));
    expect(done).toBe("Banned 2 of 4. 1 skipped (yourself, the owner, the bot or someone not below you). 1 refused by Discord.");
    expect(calls.filter((c) => c.fn === "ban").map((c) => c.args[1])).toEqual(["510000000000000010", "510000000000000011", "510000000000000012"]);
    expect(logEmbeds()[0]).toMatchObject({ title: expect.stringMatching(/^Case #\d+ · massban$/) });
    expect(emitted.filter((e) => (e.data as { action?: string }).action === "massban")).toHaveLength(2);

    // Pressed again: nothing happens twice.
    expect(await said(component(ok))).toBe("This request expired: run /massban again.");
    expect(calls.some((c) => c.fn === "ban")).toBe(false);

    const again = await answer(command("massban", { ids: "510000000000000013" }));
    const cancel = again.components![0].components[1].custom_id;
    expect(await said(component(cancel))).toBe("Cancelled: nobody was banned.");
    expect(calls.some((c) => c.fn === "ban")).toBe(false);
    expect(await said(command("massban", { ids: "nothing here" }))).toBe("Give me user ids, separated by spaces or commas.");
  });

  it("/ban takes someone who is not in the server (a hackban): banned by id, for good or for a while, with a case", async () => {
    const stranger = "510000000000000020";
    const other = "510000000000000021";
    notMembers.add(stranger);
    notMembers.add(other);
    // Not a member: no roles to compare, so a moderator may ban them before they ever join.
    const text = await said(command("ban", { member: stranger, reason: "raider from another server", delete_hours: 0 }));
    expect(text).toMatch(new RegExp(`^Case #(\\d+): <@${stranger}> was banned\\.$`));
    expect(calls.find((c) => c.fn === "getMember")?.args).toEqual([GUILD, stranger]);
    const ban = calls.find((c) => c.fn === "ban")!;
    expect(ban.args.slice(0, 2)).toEqual([GUILD, stranger]);
    expect(ban.args[3]).toBe(0);
    const n = Number(/#(\d+)/.exec(text)![1]);
    expect(logEmbeds()[0]).toMatchObject({ title: `Case #${n} · ban`, description: expect.stringContaining(stranger) });

    expect(await said(command("ban", { member: other, duration: 30 }))).toBe(`Case #${n + 1}: <@${other}> was banned for 30 min.`);
    const due = await sqlAs<{ key: string }>(client, "staff", `SELECT key FROM dc_schedules WHERE key = 'unban-${other}'`);
    expect(due).toHaveLength(1);

    // Still never the owner, the bot or yourself, in the server or not.
    for (const [target, refusal] of [
      [OWNER, "You cannot do that to the server's owner."],
      [BOT, "I will not do that to myself."],
      [MOD, "You cannot do that to yourself."],
    ] as const) {
      expect(await said(command("ban", { member: target }))).toBe(refusal);
      expect(calls.some((c) => c.fn === "ban")).toBe(false);
    }
    // Someone with no role at all may not hackban: no role of theirs is above "no roles".
    expect(await said(command("ban", { member: stranger }, { roles: [] }))).toBe("Their highest role is not below yours.");
    expect(calls.some((c) => c.fn === "ban")).toBe(false);
  });
});

describe("kon-dc moderation: notes, cases and evidence", () => {
  const who = "520000000000000001";

  it("notes are private to the staff and listed", async () => {
    expect(await said(command("note", { member: who }, { sub: "list" }))).toBe(`<@${who}> has no notes.`);
    expect(await said(command("note", { member: who, text: "Was warned in voice too" }, { sub: "add" }))).toBe(`Note saved on <@${who}> (1 in all). Only the staff sees it.`);
    await said(command("note", { member: who, text: "Second thing" }, { sub: "add" }));
    const list = await answer(command("note", { member: who }, { sub: "list" }));
    expect((list.flags ?? 0) & 64).toBe(64);
    expect(list.embeds![0]).toMatchObject({ title: "Staff notes (2)" });
    expect(String(list.embeds![0].description)).toContain("Was warned in voice too");
    expect(String(list.embeds![0].description)).toContain("Second thing");
    // Members without the permission cannot read them.
    expect(await said(command("note", { member: who }, { sub: "list", perms: "0", roles: [] }))).toBe("You do not have the permission for that.");
  });

  it("/note-delete removes one note by its number, or all of them, and logs who did it", async () => {
    const list = async () => String((await answer(command("note", { member: who }, { sub: "list" }))).embeds?.[0]?.description ?? "");
    await said(command("note", { member: who, text: "Third thing" }, { sub: "add" }));
    expect(await said(command("note-delete", { member: who }))).toBe("Give the note's number from /note list, or all:True.");
    expect(await said(command("note-delete", { member: who, number: 9 }))).toBe(`<@${who}> has no note #9.`);
    expect(await said(command("note-delete", { member: who, number: 2 }))).toBe(`Note #2 on <@${who}> is deleted (2 left).`);
    expect(logEmbeds()[0]).toMatchObject({ title: "Staff note deleted", description: `<@${who}> · #2 · <@${MOD}>` });
    const left = await list();
    expect(left).not.toContain("Second thing");
    expect(left).toContain("**1.**");
    expect(left).toContain("Was warned in voice too");
    expect(left).toContain("**2.**");
    expect(left).toContain("Third thing");
    // Not for members without the permission.
    expect(await said(command("note-delete", { member: who, all: true }, { perms: "0", roles: [] }))).toBe("You do not have the permission for that.");
    expect(await said(command("note-delete", { member: who, all: true }))).toBe(`All 2 notes on <@${who}> are deleted.`);
    expect(logEmbeds()[0]).toMatchObject({ title: "Staff notes deleted", description: `<@${who}> · 2 · <@${MOD}>` });
    expect(await said(command("note", { member: who }, { sub: "list" }))).toBe(`<@${who}> has no notes.`);
    expect(await said(command("note-delete", { member: who, number: 1 }))).toBe(`<@${who}> has no notes.`);
    // A new note after that starts the list again.
    expect(await said(command("note", { member: who, text: "Fresh start" }, { sub: "add" }))).toBe(`Note saved on <@${who}> (1 in all). Only the staff sees it.`);
  });

  it("evidence is kept with the case, shown by /case view, and the reason can be edited (and is logged)", async () => {
    const url = "https://cdn.discordapp.com/ephemeral-attachments/1/2/shot.png";
    const warned = await said(command("warn", { member: who, reason: "insults", evidence: url }));
    const n = Number(/^Case #(\d+):/.exec(warned)![1]);
    expect(logEmbeds()[0].description).toContain(`**Evidence:** ${url}`);

    const view = await answer(command("case", { number: n }, { sub: "view" }));
    expect(view.embeds![0]).toMatchObject({ title: `Case #${n} · warn`, image: { url } });
    expect(String(view.embeds![0].description)).toContain(`<@${who}>`);
    expect(String(view.embeds![0].description)).toContain("insults");

    expect(await said(command("case", { number: n, text: "insults in #general" }, { sub: "reason" }))).toBe(`Case #${n}: the reason is now: insults in #general`);
    expect(logEmbeds()[0]).toMatchObject({ title: `Case #${n} · reason edited`, description: expect.stringContaining("**Before:** insults") });
    const after = await answer(command("case", { number: n }, { sub: "view" }));
    expect(String(after.embeds![0].description)).toContain("insults in #general");
    expect(String(after.embeds![0].description)).toContain(`Reason changed by <@${MOD}>`);
    expect(await said(command("case", { number: 9999 }, { sub: "view" }))).toBe("There is no case #9999.");

    // A bare attachment id (what the engine passes today) is not a URL: nothing is stored.
    const bare = await said(command("kick", { member: who, evidence: "1234567890123456789" }));
    const k = Number(/^Case #(\d+):/.exec(bare)![1]);
    const kicked = await answer(command("case", { number: k }, { sub: "view" }));
    expect(kicked.embeds![0].image).toBeUndefined();
  });
});

describe("kon-dc moderation: purge filters and channel locks", () => {
  const ts = () => new Date(Date.now() + clockOffsetMs - 60_000).toISOString();
  const msg = (n: number, m: Partial<TranscriptMessage>): TranscriptMessage => ({
    id: String(810000000000000000n + BigInt(n)),
    authorId: "530000000000000001",
    authorName: "x",
    bot: false,
    timestamp: ts(),
    content: "",
    attachments: [],
    embeds: 0,
    ...m,
  });

  it("/purge reads full messages for bots, links, text and files", async () => {
    page = [
      msg(1, { bot: true, content: "beep" }),
      msg(2, { content: "see https://Example.test" }),
      msg(3, { content: "Buy CHEAP gold" }),
      msg(4, { attachments: ["https://cdn.discordapp.com/a.png"] }),
      msg(5, { content: "hello" }),
    ];
    const deleted = async (opts: Record<string, unknown>) => {
      await said(command("purge", { count: 10, ...opts }));
      return calls.find((c) => c.fn === "bulkDelete")!.args[1] as string[];
    };
    expect(await deleted({ bots: true })).toEqual([page[0].id]);
    expect(await deleted({ links: true })).toEqual([page[1].id]);
    expect(await deleted({ contains: "cheap" })).toEqual([page[2].id]);
    expect(await deleted({ attachments: true })).toEqual([page[3].id]);
    expect(await deleted({ contains: "o", bots: true })).toEqual([]);
    expect(calls.some((c) => c.fn === "recentMessages")).toBe(false);
    // Without the new filters, the light read stays.
    expect(await said(command("purge", { count: 2 }))).toBe("Deleted 2 messages.");
    expect(calls.some((c) => c.fn === "recentMessages")).toBe(true);
  });

  it("/lock denies @everyone and /unlock puts back exactly the overwrite it had", async () => {
    const allow = String(1n << 10n);
    const deny = String(1n << 15n);
    overwrites = [{ id: GUILD, type: 0, allow, deny }];
    expect(await said(command("lock", { reason: "heated" }))).toBe(`<#${CHANNEL}> is locked.`);
    const set = calls.find((c) => c.fn === "setChannelPermission")!;
    expect(set.args).toEqual([CHANNEL, GUILD, 0, allow, String((1n << 15n) | LOCK_BITS)]);
    expect(calls.find((c) => c.fn === "sendMessage" && c.args[0] === CHANNEL)!.args[1]).toBe("🔒 This channel is locked. heated");
    expect(await said(command("lock"))).toBe(`<#${CHANNEL}> is already locked.`);

    overwrites = [{ id: GUILD, type: 0, allow, deny: String((1n << 15n) | LOCK_BITS) }];
    expect(await said(command("unlock"))).toBe(`<#${CHANNEL}> is unlocked.`);
    expect(calls.find((c) => c.fn === "setChannelPermission")!.args).toEqual([CHANNEL, GUILD, 0, allow, deny]);
    expect(await said(command("unlock"))).toBe(`<#${CHANNEL}> is not locked.`);

    // Another channel, given as an option; Manage Channels is needed.
    const other = "250000000000000001";
    overwrites = [];
    expect(await said(command("lock", { channel: other }))).toBe(`<#${other}> is locked.`);
    expect(calls.find((c) => c.fn === "setChannelPermission")!.args).toEqual([other, GUILD, 0, "0", String(LOCK_BITS)]);
    expect(await said(command("unlock", { channel: other }, { perms: String(1n << 40n) }))).toBe("You do not have the permission for that.");
    // That channel had no overwrite for @everyone: /unlock removes the one the lock made.
    expect(await said(command("unlock", { channel: other }))).toBe(`<#${other}> is unlocked.`);
    expect(calls.find((c) => c.fn === "deleteChannelPermission")!.args).toEqual([other, GUILD]);
    expect(calls.some((c) => c.fn === "setChannelPermission")).toBe(false);
  });
});

describe("kon-dc moderation: moderator roles and warning points", () => {
  it("a moderator role works without the Discord permission, and the commands are shown to everyone", async () => {
    const module = registeredModule("moderation")!;
    const withRoles = module.commands!(module.config.parse({ modRoleIds: [HELPER_ROLE] }) as never);
    const without = module.commands!(module.config.parse({}) as never);
    expect(withRoles.every((c) => c.default_member_permissions === undefined)).toBe(true);
    expect(without.every((c) => typeof c.default_member_permissions === "string")).toBe(true);

    await enable("moderation", { logChannelId: LOG, dmMember: false });
    const target = "540000000000000001";
    expect(await said(command("warn", { member: target, reason: "x" }, { perms: "0", roles: [HELPER_ROLE] }))).toBe("You do not have the permission for that.");
    await enable("moderation", { logChannelId: LOG, dmMember: false, modRoleIds: [HELPER_ROLE] });
    expect(await said(command("warn", { member: target, reason: "x" }, { perms: "0", roles: [HELPER_ROLE] }))).toMatch(/^Case #\d+: <@540000000000000001> warned \(1 so far\)\.$/);
    // Outrank rules still apply: the helper's role is not above a member with the Mod role.
    memberRoles.set("540000000000000002", [MOD_ROLE]);
    expect(await said(command("ban", { member: "540000000000000002" }, { perms: "0", roles: [HELPER_ROLE] }))).toBe("Their highest role is not below yours.");
  });

  it("points add up, old warnings expire, and the steps run on the active total", async () => {
    await enable("moderation", { logChannelId: LOG, dmMember: false, warningsExpireDays: 7, escalation: [{ warnings: 3, action: "timeout", minutes: 10 }] });
    const who = "550000000000000001";
    expect(await said(command("warn", { member: who, reason: "a", points: 2 }))).toMatch(/warned with 2 points \(2 so far\)\.$/);
    expect(await said(command("warnings", { member: who }))).toBe(`<@${who}> has 2 warnings.`);

    clockOffsetMs += 8 * 86_400_000;
    expect(await said(command("warnings", { member: who }))).toBe(`<@${who}> has 0 warnings.`);
    expect(await said(command("warn", { member: who, reason: "b" }))).toMatch(/warned \(1 so far\)\.$/);
    expect(calls.some((c) => c.fn === "editMember")).toBe(false);
    // 1 → 3: the step at 3 runs (it would also run when points jump over it).
    expect(await said(command("warn", { member: who, reason: "c", points: 2 }))).toMatch(/warned with 2 points \(3 so far\)\. They reached 3 warnings: timeout 10 min\.$/);
    expect((calls.find((c) => c.fn === "editMember")!.args as string[])[1]).toBe(who);

    expect(await said(command("clearwarnings", { member: who }))).toBe(`<@${who}>'s warnings are cleared.`);
    expect(await said(command("warnings", { member: who }))).toBe(`<@${who}> has 0 warnings.`);
  });
});

describe("kon-dc automod: Discord's keyword presets", () => {
  it("one KEYWORD_PRESET rule with the chosen lists, named so the cleanup finds it", async () => {
    const parsed = registeredModule("automod")!.config.parse({ presets: ["slurs", "profanity"], blockInvites: false, mentionLimit: 0, blockSpam: false, timeoutSeconds: 60 });
    const rules = automodRules(parsed as never);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ name: "kitsuden: word lists", trigger_type: 4, trigger_metadata: { presets: [1, 3] } });
    // No timeout action: Discord refuses it on preset rules.
    expect((rules[0].actions as Array<{ type: number }>).map((a) => a.type)).toEqual([1]);

    calls.length = 0;
    await enable("automod", { presets: ["profanity", "sexual_content", "slurs"], blockInvites: false, mentionLimit: 0, blockSpam: false });
    const created = await until(async () => calls.find((c) => c.fn === "createAutoModRule"));
    expect(created.args[1]).toMatchObject({ name: "kitsuden: word lists", trigger_type: 4, trigger_metadata: { presets: [1, 2, 3] } });
    // Default: none, as before.
    expect(automodRules(registeredModule("automod")!.config.parse({}) as never).some((r) => r.trigger_type === 4)).toBe(false);
  });
});

describe("kon-dc logs: audit log entries and voice", () => {
  const audit = (action: number, extra: Record<string, unknown> = {}) =>
    gatewayEvent("GUILD_AUDIT_LOG_ENTRY_CREATE", { action_type: action, user_id: MOD, target_id: "560000000000000001", ...extra });
  const titles = () => logEmbeds(LOGS_CHANNEL).map((e) => e.title);

  it("roles, channels, nicknames, unbans, timeouts and bulk deletes, with who did it and old → new", async () => {
    await enable("logs", { channelId: LOGS_CHANNEL });
    calls.length = 0;
    await audit(10, { target_id: "570000000000000001", changes: [{ key: "name", new_value: "news" }] });
    await audit(11, { target_id: "570000000000000001", changes: [{ key: "name", old_value: "news", new_value: "updates" }, { key: "id", new_value: "1" }] });
    await audit(12, { target_id: "570000000000000001", changes: [{ key: "name", old_value: "updates" }] });
    await audit(23, { reason: "appeal" });
    await audit(24, { changes: [{ key: "nick", old_value: "old name", new_value: "new name" }] });
    const until = new Date(Date.now() + clockOffsetMs + 3_600_000).toISOString();
    await audit(24, { changes: [{ key: "communication_disabled_until", new_value: until }], reason: "spam" });
    await audit(24, { changes: [{ key: "communication_disabled_until", old_value: until, new_value: null }] });
    await audit(25, { changes: [{ key: "$add", new_value: [{ id: LOW_ROLE, name: "Member" }] }, { key: "$remove", new_value: [{ id: HELPER_ROLE, name: "Helper" }] }] });
    await audit(30, { target_id: "580000000000000001", changes: [{ key: "name", new_value: "VIP" }] });
    await audit(31, { target_id: "580000000000000001", changes: [{ key: "color", old_value: 0, new_value: 255 }] });
    await audit(32, { target_id: "580000000000000001", changes: [{ key: "name", old_value: "VIP" }] });
    await audit(73, { target_id: CHANNEL, options: { count: "12" } });
    expect(titles()).toEqual([
      "Channel created",
      "Channel edited",
      "Channel deleted",
      "Unbanned",
      "Nickname changed",
      "Timed out",
      "Timeout lifted",
      "Roles changed",
      "Role created",
      "Role edited",
      "Role deleted",
      "Messages bulk-deleted",
    ]);
    const all = logEmbeds(LOGS_CHANNEL);
    expect(all[0].description).toBe(`<#570000000000000001> (#news) by <@${MOD}>`);
    expect(all[1].description).toBe(`<#570000000000000001> by <@${MOD}>\n**name:** news → updates`);
    expect(all[2].description).toBe(`#updates by <@${MOD}>`);
    expect(all[3].description).toContain("**Reason:** appeal");
    expect(all[4].description).toBe(`<@560000000000000001>: old name → new name\nBy <@${MOD}>`);
    expect(all[5].description).toContain(`Until <t:${Math.floor(Date.parse(until) / 1000)}:f>`);
    expect(all[7].description).toBe(`<@560000000000000001> by <@${MOD}>\n+ <@&${LOW_ROLE}>\n− <@&${HELPER_ROLE}>`);
    expect(all[9].description).toContain("**color:** 0 → 255");
    expect(all[11].description).toBe(`12 messages in <#${CHANNEL}> by <@${MOD}>`);
  });

  it("each kind has its toggle", async () => {
    await enable("logs", { channelId: LOGS_CHANNEL, roles: false, channels: false, nicknames: false, unbans: false, timeouts: false, bulkDeletes: false });
    calls.length = 0;
    await audit(10, { changes: [{ key: "name", new_value: "x" }] });
    await audit(23);
    await audit(24, { changes: [{ key: "nick", old_value: "a", new_value: "b" }] });
    await audit(25, { changes: [{ key: "$add", new_value: [{ id: LOW_ROLE, name: "Member" }] }] });
    await audit(30);
    await audit(73, { target_id: CHANNEL, options: { count: "3" } });
    expect(titles()).toEqual([]);
  });

  it("voice is off by default: no intent, no entries; on, joins, moves and leaves are logged", async () => {
    await enable("logs", { channelId: LOGS_CHANNEL });
    const intents = async () => (await (await request(WORKER, "GET", "/gateway/config")).json()).intents as number;
    expect((await intents()) & INTENTS.GUILD_VOICE_STATES).toBe(0);
    const voice = (channel: string | null) =>
      gatewayEvent("VOICE_STATE_UPDATE", { user_id: "590000000000000001", channel_id: channel, member: { user: { id: "590000000000000001", username: "vo" }, roles: [] } });
    calls.length = 0;
    await voice("260000000000000001");
    await voice(null);
    expect(titles()).toEqual([]);

    await enable("logs", { channelId: LOGS_CHANNEL, voice: true });
    expect((await intents()) & INTENTS.GUILD_VOICE_STATES).toBe(INTENTS.GUILD_VOICE_STATES);
    calls.length = 0;
    await voice("260000000000000001");
    await voice("260000000000000002");
    await voice(null);
    expect(titles()).toEqual(["Joined voice", "Moved voice", "Left voice"]);
    expect(logEmbeds(LOGS_CHANNEL)[1].description).toBe("<@590000000000000001>: <#260000000000000001> → <#260000000000000002>");
  });
});
