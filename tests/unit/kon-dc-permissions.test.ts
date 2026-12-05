/**
 * kon-dc (command permissions): per-command overrides of roles and channels, checked by the engine
 * before a command runs. Real Postgres (PGlite) with row security and a fake Discord.
 *
 *   · without the module, or without an override, nothing changes;
 *   · denied roles, allowed roles, allowed and denied channels (a category covers its channels);
 *   · Administrators and the server's owner are never refused;
 *   · blueprint commands can be restricted; an override never grants what a module refuses;
 *   · unknown command names and bare configs are harmless; bad names are refused when saved.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { translate } from "../../kons/kon-dc/dc.i18n";
import { TEXTS_PERMISSIONS } from "../../kons/kon-dc/dc.i18n.permissions";
import { isCommandName, overrideRefusal } from "../../kons/kon-dc/dc.permissions";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import { snowflakeTime, type DiscordRest, type DiscordSettings } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 900_000 });

const GUILD = "181818181818181818";
const CHANNEL = "222222222222222222";
const OTHER_CHANNEL = "222222222222222299";
const CATEGORY = "222222222222222200";
const ROLE = "333333333333333333";
const MUTED = "333333333333333339";
const MEMBER = "444444444444444444";
const OWNER = "101010101010101010";
const ADMIN = String(1n << 3n);
const MODERATE = String(1n << 40n);

const keys = generateKeyPairSync("ed25519");
const settings: DiscordSettings & Record<string, unknown> = {
  applicationId: "999999999999999999",
  publicKey: Buffer.from(keys.publicKey.export({ format: "der", type: "spki" })).subarray(-32).toString("hex"),
  botToken: "test-token",
  disabledModules: new Set(),
  apiBase: "http://discord.invalid",
};

const calls: Array<{ fn: string; args: unknown[] }> = [];
let messageSeq = 920000000000000000n;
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
        case "getGuildOwner":
          return OWNER;
        case "getGuild":
          return { id: GUILD, name: "Gate Land", icon: null, ownerId: OWNER, createdAt: snowflakeTime(GUILD), members: 10, online: 1, roles: 2, emojis: 0, verificationLevel: 0, boostTier: 0, boosts: 0 };
        case "getMember":
          return { roles: [], nick: null, user: { id: String(args[1]), name: "x", avatar: null } };
        case "listRoles":
          return [{ id: GUILD, name: "@everyone", permissions: "0", position: 0, managed: false }];
        default:
          return undefined;
      }
    };
  },
});

const bus = new EventEmitter();
const events = { emit: (e: string, d: unknown) => void bus.emit(e, d), on: (e: string, h: (d: unknown) => void) => void bus.on(e, h) };

let client: PGlite;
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
  parent?: string;
  locale?: string;
}

function command(name: string, options: Record<string, unknown> = {}, who: Who = {}) {
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: who.channel ?? CHANNEL,
    ...(who.parent ? { channel: { id: who.channel ?? CHANNEL, type: 0, parent_id: who.parent } } : {}),
    ...(who.locale ? { locale: who.locale } : {}),
    member: { user: { id: who.id ?? MEMBER, username: "ana", global_name: "Ana" }, roles: who.roles ?? [], permissions: who.permissions ?? "0" },
    data: { name, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) },
  };
}

/** What the member reads: the direct answer, or the deferred edit. */
async function said(body: unknown): Promise<{ text: string; ephemeral: boolean }> {
  calls.length = 0;
  const r = (await (await signed(body)).json()) as { type: number; data?: Record<string, unknown> };
  let data = r.data ?? {};
  let ephemeral = ((Number(data.flags) || 0) & 64) !== 0;
  if (r.type === 5 || r.type === 6) {
    const edit = await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"), 10_000);
    data = typeof edit.args[1] === "string" ? { content: edit.args[1] } : (edit.args[1] as Record<string, unknown>);
    if (edit.fn === "followup") ephemeral = edit.args[2] === true;
  }
  const embeds = (data.embeds as Array<{ title?: string; description?: string }> | undefined) ?? [];
  return { text: [data.content, ...embeds.flatMap((e) => [e.title, e.description])].filter(Boolean).join("\n"), ephemeral };
}

async function put(moduleId: string, enabled: boolean, config?: Record<string, unknown>) {
  return request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled, ...(config ? { config } : {}) });
}

async function gate(overrides: unknown[]) {
  const r = await put("command-permissions", true, { overrides });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

const ROLE_REFUSAL = (c: string) => `Your roles do not let you use ${c} here.`;
const CHANNEL_REFUSAL = (c: string) => `${c} cannot be used in this channel.`;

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
    })
  );
  mounted.onError((err) =>
    err instanceof AppError ? Response.json({ error: err.message, details: err.details }, { status: err.status }) : Response.json({ error: String(err) }, { status: 500 })
  );
  app = mounted;
  request = requestAs(mounted);
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Gate Land" })).status).toBe(200);

  const created = await request("staff", "POST", "/blueprints", {
    name: "gate-ping",
    status: "published",
    definition: { commands: [{ name: "ping", description: "Ping", steps: [{ do: "reply", content: "pong", ephemeral: true }] }] },
  });
  expect(created.status, JSON.stringify(await created.clone().json())).toBe(201);
  expect((await put(`blueprint-${(await created.json()).id}`, true)).status).toBe(200);
  expect((await put("info", true, {})).status).toBe(200);
  expect((await put("moderation", true, {})).status).toBe(200);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => {
  registerDcPolicy();
});

describe("kon-dc command permissions", () => {
  it("without the module, commands answer as before", async () => {
    expect((await said(command("ping", {}, { roles: [MUTED] }))).text).toBe("pong");
    expect((await said(command("serverinfo"))).text).toContain("Gate Land");
    expect((await said(command("nope"))).text).toBe("This command is not active on this server.");
  });

  it("a denied role is refused, privately, naming the reason; the others still run", async () => {
    await gate([{ command: "ping", deniedRoleIds: [MUTED] }]);
    const refused = await said(command("ping", {}, { roles: [ROLE, MUTED] }));
    expect(refused).toEqual({ text: ROLE_REFUSAL("/ping"), ephemeral: true });
    expect((await said(command("ping", {}, { roles: [ROLE] }))).text).toBe("pong");
  });

  it("allowed roles refuse everyone else; a denied role beats an allowed one", async () => {
    await gate([{ command: "/PING", allowedRoleIds: [ROLE], deniedRoleIds: [MUTED] }]);
    expect((await said(command("ping"))).text).toBe(ROLE_REFUSAL("/ping"));
    expect((await said(command("ping", {}, { roles: [ROLE] }))).text).toBe("pong");
    expect((await said(command("ping", {}, { roles: [ROLE, MUTED] }))).text).toBe(ROLE_REFUSAL("/ping"));
  });

  it("allowed and denied channels; a category covers its channels; a custom message replaces the default", async () => {
    await gate([{ command: "serverinfo", allowedChannelIds: [CHANNEL] }]);
    expect((await said(command("serverinfo", {}, { channel: OTHER_CHANNEL }))).text).toBe(CHANNEL_REFUSAL("/serverinfo"));
    expect((await said(command("serverinfo"))).text).toContain("Gate Land");

    await gate([{ command: "serverinfo", allowedChannelIds: [CATEGORY] }]);
    expect((await said(command("serverinfo", {}, { channel: OTHER_CHANNEL, parent: CATEGORY }))).text).toContain("Gate Land");
    expect((await said(command("serverinfo", {}, { channel: OTHER_CHANNEL }))).text).toBe(CHANNEL_REFUSAL("/serverinfo"));

    await gate([{ command: "serverinfo", deniedChannelIds: [CHANNEL], message: "Use #bots for that." }]);
    expect((await said(command("serverinfo"))).text).toBe("Use #bots for that.");
    expect((await said(command("serverinfo", {}, { channel: OTHER_CHANNEL }))).text).toContain("Gate Land");
  });

  it("speaks the member's language", async () => {
    await gate([{ command: "ping", deniedRoleIds: [MUTED], deniedChannelIds: [OTHER_CHANNEL] }]);
    expect((await said(command("ping", {}, { roles: [MUTED], locale: "es-ES" }))).text).toBe("Tus roles no te permiten usar /ping aquí.");
    expect((await said(command("ping", {}, { channel: OTHER_CHANNEL, locale: "pt-BR" }))).text).toBe("/ping não pode ser usado neste canal.");
    for (const [en, es, pt] of TEXTS_PERMISSIONS) {
      expect(translate("es", en)).toBe(es);
      expect(translate("pt", en)).toBe(pt);
      expect(es).not.toBe(en);
      expect(pt).not.toBe(en);
    }
  });

  it("never refuses an Administrator or the server's owner", async () => {
    await gate([{ command: "ping", allowedRoleIds: [ROLE], deniedRoleIds: [MUTED], allowedChannelIds: [CHANNEL] }]);
    expect((await said(command("ping", {}, { roles: [MUTED], channel: OTHER_CHANNEL, permissions: ADMIN }))).text).toBe("pong");
    expect((await said(command("ping", {}, { id: OWNER, roles: [MUTED], channel: OTHER_CHANNEL }))).text).toBe("pong");
    // The owner is read from Discord once, then remembered.
    calls.length = 0;
    expect((await said(command("ping", {}, { id: OWNER, roles: [MUTED] }))).text).toBe("pong");
    expect(calls.some((c) => c.fn === "getGuildOwner")).toBe(false);
  });

  it("never grants: a moderation command still needs its permission", async () => {
    await gate([{ command: "warn", allowedRoleIds: [ROLE] }]);
    const warn = { member: MEMBER, reason: "spam" };
    expect((await said(command("warn", warn, { roles: [ROLE] }))).text).toBe("You do not have the permission for that.");
    expect((await said(command("warn", warn, { permissions: MODERATE }))).text).toBe(ROLE_REFUSAL("/warn"));
  });

  it("unknown command names and bare settings are harmless; switched off, nothing is checked", async () => {
    await gate([{ command: "does-not-exist", deniedRoleIds: [MUTED] }, { command: "ping" }]);
    expect((await said(command("ping", {}, { roles: [MUTED] }))).text).toBe("pong");
    expect((await said(command("nope", {}, { roles: [MUTED] }))).text).toBe("This command is not active on this server.");
    expect((await put("command-permissions", true, {})).status).toBe(200);
    expect((await said(command("ping", {}, { roles: [MUTED] }))).text).toBe("pong");

    await gate([{ command: "ping", deniedRoleIds: [MUTED] }]);
    expect((await put("command-permissions", false)).status).toBe(200);
    expect((await said(command("ping", {}, { roles: [MUTED] }))).text).toBe("pong");
  });

  it("refuses bad names, two overrides for one command and more than 100 overrides", async () => {
    expect((await put("command-permissions", true, { overrides: [{ command: " ping" }] })).status).toBe(422);
    expect((await put("command-permissions", true, { overrides: [{ command: "a".repeat(33) }] })).status).toBe(422);
    expect((await put("command-permissions", true, { overrides: [{ command: "ping" }, { command: "/Ping" }] })).status).toBe(422);
    expect((await put("command-permissions", true, { overrides: Array.from({ length: 101 }, (_, n) => ({ command: `c${n}` })) })).status).toBe(422);
    expect((await put("command-permissions", true, { overrides: [{ command: "ping", wat: 1 }] })).status).toBe(422);
    expect(isCommandName("Give a cookie")).toBe(true);
    expect(isCommandName("/rank")).toBe(true);
    expect(isCommandName("")).toBe(false);
  });

  it("context menus are matched by name, and the check is pure", () => {
    const config = { overrides: [{ command: "Report message", allowedRoleIds: [ROLE], deniedRoleIds: [], allowedChannelIds: [], deniedChannelIds: [] }] };
    const use = { name: "Report message", type: 3, roles: [], permissions: "0", channelId: CHANNEL, parentId: null };
    expect(overrideRefusal(config, use)).toEqual({ reason: "role", message: null });
    expect(overrideRefusal(config, { ...use, roles: [ROLE] })).toBeNull();
    expect(overrideRefusal(config, { ...use, permissions: ADMIN })).toBeNull();
  });
});
