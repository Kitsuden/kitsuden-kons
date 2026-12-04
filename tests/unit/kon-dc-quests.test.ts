/**
 * kon-dc's Tatsu-style fun: fishing, daily quests, item mail, and pet capsules and prestige.
 * Real Postgres (PGlite) with row security, a fake Discord, scripted dice and a movable clock.
 */

import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";

import type { PGlite } from "@electric-sql/pglite";
import { AppError } from "@kitsuden/engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import type { DcEngine } from "../../kons/kon-dc/dc.engine";
import { TEXTS_QUESTS } from "../../kons/kon-dc/dc.i18n.quests";
import { TEXTS } from "../../kons/kon-dc/dc.i18n.texts";
import type { Economy } from "../../kons/kon-dc/dc.modules";
import { hatch, petsRandom, xpPerAction } from "../../kons/kon-dc/dc.pets";
import { registerDcPolicy } from "../../kons/kon-dc/dc.policy";
import { FISH, FISH_TODAY, bumpToday, catchWeights, pickQuests, pickWeighted, questsRandom, readToday, rollCatch, totalOf } from "../../kons/kon-dc/dc.quests";
import type { DiscordRest, DiscordSettings } from "../../kons/kon-dc/dc.rest";
import { createDcRouter } from "../../kons/kon-dc/dc.routes";

import { dropToAppRole, migratedBase, requestAs, sqlAs, testAuth } from "./helpers/safe-kons-bench";

// Each interaction is a dozen queries on PGlite: the longer flows take a while, and migrating the
// base can take minutes on a busy machine.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 600_000 });

const GUILD = "181818181818181818";
const CHANNEL = "222222222222222222";
const MEMBER = "444444444444444444";
const OTHER = "777777777777777777";
const THIRD = "888888888888888881";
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
      if (fn === "openDm") return "555555555555555555";
      if (fn === "syncGuildCommands") return [];
      if (fn === "getMember") return { roles: [], nick: null };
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

const NAMES: Record<string, string> = { [MEMBER]: "Ana", [OTHER]: "Beto", [THIRD]: "Caro" };
const member = (id: string) => ({ user: { id, username: NAMES[id].toLowerCase(), global_name: NAMES[id] }, roles: [] });

function sub(name: string, subcommand: string, options: Record<string, unknown> = {}, who = MEMBER) {
  return {
    type: 2,
    id: "1",
    token: "interaction-token",
    guild_id: GUILD,
    channel_id: CHANNEL,
    member: member(who),
    data: { name, options: [{ type: 1, name: subcommand, options: Object.entries(options).map(([n, value]) => ({ name: n, value })) }] },
  };
}

function component(customId: string, who = MEMBER) {
  return { type: 3, id: "2", token: "component-token", guild_id: GUILD, channel_id: CHANNEL, message: { id: "800000000000000001" }, member: member(who), data: { custom_id: customId, component_type: 2 } };
}

interface Seen {
  text: string;
  components: Array<{ components: Array<{ custom_id: string }> }>;
  ephemeral: boolean;
}

function seen(data: Record<string, unknown> | string): Seen {
  if (typeof data === "string") return { text: data, components: [], ephemeral: true };
  const embeds = (data.embeds as Array<{ title?: string; description?: string; fields?: Array<{ name: string; value: string }> }> | undefined) ?? [];
  const parts = [data.content as string | undefined, ...embeds.flatMap((e) => [e.title, e.description, ...(e.fields ?? []).map((f) => `${f.name}: ${f.value}`)])];
  return { text: parts.filter(Boolean).join("\n"), components: (data.components as Seen["components"]) ?? [], ephemeral: ((Number(data.flags) || 0) & 64) !== 0 };
}

/** What the member sees after an interaction: the direct answer, or the deferred edit / follow-up. */
async function run(body: unknown): Promise<Seen> {
  calls.length = 0;
  const r = await (await signed(body)).json();
  if (r.type === 4 || r.type === 7) return seen(r.data);
  const edit = await until(async () => calls.find((c) => c.fn === "editOriginal" || c.fn === "followup"));
  return seen(edit.args[1] as Record<string, unknown> | string);
}

async function enable(moduleId: string, config: Record<string, unknown> = {}) {
  const r = await request("staff", "PUT", `/guilds/${GUILD}/modules/${moduleId}`, { enabled: true, config });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

async function setCoins(userId: string, amount: number, currency = "coins") {
  expect((await request("staff", "PUT", `/guilds/${GUILD}/economy/${userId}`, { currency, set: amount })).status).toBe(200);
}

async function balance(userId: string, currency = "coins"): Promise<number> {
  const rows = await sqlAs<{ balance: string }>(client, "staff", `SELECT balance FROM dc_wallets WHERE guild_id = $1 AND user_id = $2 AND currency = $3`, [GUILD, userId, currency]);
  return Number(rows[0]?.balance ?? 0);
}

async function quantity(userId: string, item: string): Promise<number> {
  const rows = await sqlAs<{ quantity: number }>(client, "staff", `SELECT quantity FROM dc_inventory WHERE guild_id = $1 AND user_id = $2 AND item = $3`, [GUILD, userId, item]);
  return Number(rows[0]?.quantity ?? 0);
}

async function giveItem(userId: string, item: string, n: number) {
  await sqlAs(client, "staff", `INSERT INTO dc_inventory (guild_id, user_id, item, quantity) VALUES ($1, $2, $3, $4) ON CONFLICT (guild_id, user_id, item) DO UPDATE SET quantity = dc_inventory.quantity + $4`, [GUILD, userId, item, n]);
}

async function putItem(item: Record<string, unknown>) {
  const r = await request("staff", "PUT", "/items", { guildId: GUILD, ...item });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
}

async function gatewayEvent(t: string, d: Record<string, unknown>) {
  const r = await request(WORKER, "POST", "/gateway/events", { contract: 1, events: [{ t, s: 9, shard: [0, 1], receivedAt: new Date().toISOString(), d: { guild_id: GUILD, ...d } }] });
  expect(r.status).toBe(202);
  await engine.idle();
}

let msgSeq = 870000000000000000n;
const message = (userId: string, content: string) =>
  gatewayEvent("MESSAGE_CREATE", { channel_id: CHANNEL, id: String(++msgSeq), content, author: { id: userId, username: "x" }, member: { roles: [] } });

const minutes = (n: number) => {
  clockOffsetMs += n * 60_000;
};

/** The next rolls of a module's dice (each clipped to its range); 0 once the script runs out. */
function script(dice: { int: (max: number) => number }, rolls: number[]) {
  const left = [...rolls];
  dice.int = (max: number) => Math.max(0, Math.min(Math.max(1, Math.floor(max)) - 1, left.shift() ?? 0));
}

const DAY_MS = 86_400_000;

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
  // The engine's clock starts at 01:00 UTC two days ahead: the flows below never cross midnight by accident.
  clockOffsetMs = (Math.floor(Date.now() / DAY_MS) + 2) * DAY_MS + 3_600_000 - Date.now();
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
  expect((await request("staff", "PUT", `/guilds/${GUILD}`, { name: "Tatsu server" })).status).toBe(200);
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

describe("kon-dc quests block: the pure parts", () => {
  it("weighted picks, rod luck and catches from scripted dice", () => {
    expect(pickWeighted([1, 2, 0, 1], 0)).toBe(0);
    expect(pickWeighted([1, 2, 0, 1], 999)).toBe(0);
    expect(pickWeighted([1, 2, 0, 1], 1000)).toBe(1);
    expect(pickWeighted([1, 2, 0, 1], 3000)).toBe(3);
    const plain = { junk: 15, common: 45, uncommon: 25, rare: 10, epic: 4, legendary: 1 };
    expect(catchWeights(plain, 0)).toEqual([15, 45, 25, 10, 4, 1]);
    // Luck 1: junk halves, each step up doubles.
    expect(catchWeights(plain, 1)).toEqual([7.5, 45, 50, 40, 32, 16]);
    expect(totalOf(catchWeights(plain, 0))).toBe(100_000);
    const legendary = { left: [99_999, 0, 0], int: (max: number) => Math.min(max - 1, legendary.left.shift() ?? 0) };
    expect(rollCatch(plain, 0, legendary)).toEqual({ fish: FISH.find((f) => f.id === "whale"), kg: 5000 });
    const junk = { left: [0, 2, 70], int: (max: number) => Math.min(max - 1, junk.left.shift() ?? 0) };
    expect(rollCatch(plain, 0, junk)).toEqual({ fish: FISH.find((f) => f.id === "seaweed"), kg: 0.8 });
    expect(new Set(FISH.map((f) => f.id)).size).toBe(FISH.length);
  });

  it("quests are picked from the member and the day, distinct and repeatable", () => {
    const a = pickQuests(6, 3, "g:u:100");
    expect(a).toHaveLength(3);
    expect(new Set(a).size).toBe(3);
    expect(a.every((i) => i >= 0 && i < 6)).toBe(true);
    expect(pickQuests(6, 3, "g:u:100")).toEqual(a);
    const days = new Set(Array.from({ length: 20 }, (_, d) => pickQuests(6, 3, `g:u:${d}`).join(",")));
    expect(days.size).toBeGreaterThan(1);
    expect(pickQuests(2, 3, "x").sort()).toEqual([0, 1]);
  });

  it("today's counts live in the shared economy and start again each day", async () => {
    const wallets = new Map<string, number>();
    const economy = {
      add: async (u: string, c: string, n: number) => {
        const v = Math.max(0, (wallets.get(`${u}|${c}`) ?? 0) + n);
        wallets.set(`${u}|${c}`, v);
        return v;
      },
      get: async (u: string, c: string) => ({ balance: wallets.get(`${u}|${c}`) ?? 0, rank: 1 }),
    } as unknown as Economy;
    const rt = { economy };
    expect(await readToday(rt, "u", FISH_TODAY, 10)).toBe(0);
    await bumpToday(rt, "u", FISH_TODAY, 10);
    await bumpToday(rt, "u", FISH_TODAY, 10);
    expect(await readToday(rt, "u", FISH_TODAY, 10)).toBe(2);
    expect(await readToday(rt, "u", FISH_TODAY, 11)).toBe(0);
    expect(await bumpToday(rt, "u", FISH_TODAY, 11)).toBe(1);
    expect(await readToday(rt, "u", FISH_TODAY, 11)).toBe(1);
  });

  it("capsules hatch by rarity; prestige stars add XP", () => {
    const d = (rolls: number[]) => ({ int: (max: number) => Math.min(max - 1, rolls.shift() ?? 0) });
    expect(hatch(d([0, 0]))).toMatchObject({ id: "hamster", rarity: "common" });
    expect(hatch(d([60, 1]))).toMatchObject({ id: "owl", rarity: "uncommon" });
    expect(hatch(d([99, 1]))).toMatchObject({ id: "phoenix", rarity: "legendary" });
    expect(xpPerAction(60, 0, 50)).toBe(60);
    expect(xpPerAction(60, 2, 50)).toBe(120);
  });

  it("every new text has Spanish and Portuguese with the same placeholders, and no key is new twice", () => {
    const holes = (t: string) => [...t.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(",");
    for (const [en, es, pt] of TEXTS_QUESTS) {
      expect(holes(es), `es: ${en}`).toBe(holes(en));
      expect(holes(pt), `pt: ${en}`).toBe(holes(en));
    }
    const seenKeys = new Set<string>();
    for (const [en] of TEXTS) {
      expect(seenKeys.has(en), `twice: ${en}`).toBe(false);
      seenKeys.add(en);
    }
  });
});

// ── Fishing ─────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc quests block: fishing", () => {
  beforeAll(async () => {
    await enable("fishing", { cooldownSeconds: 60 });
  });

  it("a cast catches from the table, waits for the cooldown and tells the bus", async () => {
    script(questsRandom, [99_999, 0, 0]);
    const whale = await run(sub("fish", "cast"));
    expect(whale.text).toContain("Ana reeled in 🐋 Whale!");
    expect(whale.text).toContain("5,000 kg · legendary · worth 🪙 2,500");
    expect(emitted.find((e) => e.event === "dc:fishing:caught")?.data).toEqual({ guildId: GUILD, userId: MEMBER, fish: "whale", rarity: "legendary" });
    expect((await run(sub("fish", "cast"))).text).toMatch(/^The fish need a rest\. Cast again <t:\d+:R>\.$/);

    minutes(2);
    script(questsRandom, [15_000, 0, 0]); // the first common: a sardine
    expect((await run(sub("fish", "cast"))).text).toContain("reeled in 🐟 Sardine!");
    const bag = await run(sub("fish", "bag"));
    expect(bag.text).toContain("🐋 Whale × 1 · legendary · 🪙 2,500");
    expect(bag.text).toContain("🐟 Sardine × 1 · common · 🪙 5");
    expect(bag.text).toContain("Worth: 🪙 2,505");
  });

  it("sells one kind, then everything, all or nothing", async () => {
    await setCoins(MEMBER, 0);
    expect((await run(sub("fish", "sell", { fish: "sardine", quantity: 2 }))).text).toBe("You do not have 2 × Sardine.");
    expect((await run(sub("fish", "sell", { fish: "sardine" }))).text).toBe("You sold 1 fish for 🪙 5. You have 🪙 5.");
    expect((await run(sub("fish", "sell", { fish: "all" }))).text).toBe("You sold 1 fish for 🪙 2,500. You have 🪙 2,505.");
    expect((await run(sub("fish", "sell"))).text).toBe("You have no fish to sell.");
    expect((await run(sub("fish", "bag"))).text).toContain("No fish yet: cast with /fish cast.");
    expect(await balance(MEMBER)).toBe(2505);
  });

  it("a fish the catalog has as fish-<id> goes to the inventory and sells at its price", async () => {
    await putItem({ item: "fish-salmon", name: "Salmon", emoji: "🐟", kind: "item", sellPrice: 40 });
    minutes(2);
    script(questsRandom, [60_000, 0, 500]); // the first uncommon: a salmon
    expect((await run(sub("fish", "cast"))).text).toContain("worth 🪙 40");
    expect(await quantity(MEMBER, "fish-salmon")).toBe(1);
    expect((await run(sub("fish", "bag"))).text).toContain("Salmon × 1 · uncommon · 🪙 40");
    await setCoins(MEMBER, 0);
    expect((await run(sub("fish", "sell", { fish: "salmon" }))).text).toBe("You sold 1 fish for 🪙 40. You have 🪙 40.");
    expect(await quantity(MEMBER, "fish-salmon")).toBe(0);
  });

  it("rods: show, refuse without coins, upgrade for coins", async () => {
    expect((await run(sub("fish", "rod"))).text).toBe("You fish with 🎣 **Twig rod**. Next: 🎣 **Bamboo rod** for 🪙 500 (/fish rod upgrade).");
    await setCoins(MEMBER, 100);
    expect((await run(sub("fish", "rod", { action: "upgrade" }))).text).toBe("The Bamboo rod costs 🪙 500.");
    await setCoins(MEMBER, 600);
    expect((await run(sub("fish", "rod", { action: "upgrade" }))).text).toBe("You now fish with 🎣 **Bamboo rod**.");
    expect(await balance(MEMBER)).toBe(100);
    minutes(2);
    script(questsRandom, [0, 0, 0]);
    expect((await run(sub("fish", "cast"))).text).toContain("With your 🎣 Bamboo rod.");
  });
});

// ── Daily quests ────────────────────────────────────────────────────────────────────────────────

describe("kon-dc quests block: daily quests", () => {
  beforeAll(async () => {
    await enable("quests", {
      pool: [
        { id: "chat-2", kind: "messages", goal: 2, rewardCoins: 10, rewardXp: 5 },
        { id: "chat-3", kind: "messages", goal: 3, rewardCoins: 20, rewardXp: 10 },
        { id: "fish-1", kind: "fish", goal: 1, rewardCoins: 30, rewardXp: 15 },
      ],
      bonusCoins: 100,
      bonusXp: 50,
    });
    // A fresh day, so the casts above do not count.
    minutes(24 * 60);
  });

  it("shows progress bars, pays each finished quest once, and the bonus when all are done", async () => {
    const first = await run(sub("quests", "show", {}, OTHER));
    expect(first.text).toContain("Beto's daily quests");
    expect(first.text).toContain("⬜ **Send 2 messages** · 🪙 10 + 5 XP");
    expect(first.text).toContain("░░░░░░░░░░ 0%` 0/2");
    expect(first.text).toContain("Finish all of them for a bonus of 🪙 100 + 50 XP.");
    expect(first.components).toEqual([]);
    expect((await run(sub("quests", "claim", {}, OTHER))).text).toBe("Nothing to claim yet: finish a quest first.");

    await message(OTHER, "hello");
    await message(OTHER, "again");
    const two = await run(sub("quests", "show", {}, OTHER));
    expect(two.text).toContain("🎁 **Send 2 messages**");
    expect(two.text).toContain("██████████ 100%` 2/2");
    expect(two.text).toContain("███████░░░ 67%` 2/3");
    const button = two.components[0].components[0].custom_id;
    expect((await run(component(button, MEMBER))).text).toBe("These are not your quests: see yours with /quests show.");

    await setCoins(OTHER, 0);
    expect((await run(component(button, OTHER))).text).toBe("Quests claimed: 1. +🪙 10 and +5 XP.");
    expect((await run(sub("quests", "claim", {}, OTHER))).text).toBe("Nothing to claim yet: finish a quest first.");
    expect(await balance(OTHER)).toBe(10);

    // The third message and a fish: both quests and the bonus.
    await message(OTHER, "three");
    script(questsRandom, [0, 0, 0]);
    expect((await run(sub("fish", "cast", {}, OTHER))).text).toContain("reeled in");
    const all = await run(sub("quests", "claim", {}, OTHER));
    expect(all.text).toBe("Quests claimed: 2. +🪙 150 and +75 XP. 🎉 Every quest of the day is done: the bonus is yours.");
    const claimed = emitted.filter((e) => e.event === "dc:quests:claimed").at(-1)?.data as { quests: string[]; bonus: boolean };
    expect([...claimed.quests].sort()).toEqual(["chat-3", "fish-1"]);
    expect(claimed.bonus).toBe(true);
    expect(await balance(OTHER)).toBe(160);
    expect(await balance(OTHER, "xp")).toBe(80);
    expect((await run(sub("quests", "claim", {}, OTHER))).text).toBe("Nothing to claim yet: finish a quest first.");
    expect((await run(sub("quests", "show", {}, OTHER))).text).toContain("✅ **Catch 1 fish**");
  });

  it("a new UTC day starts every quest again", async () => {
    minutes(24 * 60);
    const fresh = await run(sub("quests", "show", {}, OTHER));
    expect(fresh.text).toContain("⬜ **Send 2 messages**");
    expect(fresh.text).toContain("0/1");
    expect(fresh.text).not.toContain("✅");
  });
});

// ── Mail ────────────────────────────────────────────────────────────────────────────────────────

describe("kon-dc quests block: item mail", () => {
  beforeAll(async () => {
    await putItem({ item: "gem", name: "Gem", emoji: "💎", kind: "item" });
    await putItem({ item: "bound-ring", name: "Bound ring", kind: "item", tradeable: false });
    await enable("mail", { expireDays: 1, maxInbox: 2, dm: true });
    await giveItem(MEMBER, "gem", 5);
    await giveItem(MEMBER, "bound-ring", 1);
  });

  it("sends at once, tells the recipient by DM, refuses what cannot go", async () => {
    expect((await run(sub("mail", "send", { member: MEMBER, item: "gem" }))).text).toBe("Mail it to someone else.");
    expect((await run(sub("mail", "send", { member: OTHER, item: "bound-ring" }))).text).toBe("**Bound ring** cannot be mailed.");
    expect((await run(sub("mail", "send", { member: OTHER, item: "gem", quantity: 9 }))).text).toBe("You do not have 9 × Gem.");
    const sent = await run(sub("mail", "send", { member: OTHER, item: "gem", quantity: 2, note: "for you @everyone" }));
    expect(sent.text).toMatch(new RegExp(`^You mailed 2 × 💎 Gem to <@${OTHER}> \\(mail \`[a-f0-9]{10}\`\\)\\. Unclaimed, it comes back to you <t:\\d+:R>\\.$`));
    expect(await quantity(MEMBER, "gem")).toBe(3);
    expect(calls.some((c) => c.fn === "openDm" && c.args[0] === OTHER)).toBe(true);
    expect(calls.find((c) => c.fn === "sendMessage")?.args[1]).toBe("📬 Ana sent you 2 × 💎 Gem. Collect it with /mail claim.");
    expect(emitted.find((e) => e.event === "dc:mail:sent")?.data).toEqual({ guildId: GUILD, from: MEMBER, to: OTHER, item: "gem", quantity: 2 });

    const box = await run(sub("mail", "inbox", {}, OTHER));
    expect(box.text).toContain(`2 × 💎 Gem · from <@${MEMBER}>`);
    expect(box.text).toContain("> for you everyone");
  });

  it("a full mailbox sends the item straight back; claim one by id, then all", async () => {
    await run(sub("mail", "send", { member: OTHER, item: "gem" }));
    expect((await run(sub("mail", "send", { member: OTHER, item: "gem" }))).text).toBe(`<@${OTHER}>'s mailbox is full.`);
    expect(await quantity(MEMBER, "gem")).toBe(2);

    expect((await run(sub("mail", "claim", { id: "0123456789" }, OTHER))).text).toBe("There is no mail `0123456789` in your mailbox.");
    const ids = [...(await run(sub("mail", "inbox", {}, OTHER))).text.matchAll(/`([a-f0-9]{10})`/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect((await run(sub("mail", "claim", { id: ids[1] }, OTHER))).text).toBe("You claimed 1 × 💎 Gem.");
    expect((await run(sub("mail", "claim", {}, OTHER))).text).toBe("You claimed 2 × 💎 Gem.");
    expect(await quantity(OTHER, "gem")).toBe(3);
    expect((await run(sub("mail", "inbox", {}, OTHER))).text).toContain("Your mailbox is empty.");
    expect((await run(sub("mail", "return", { id: ids[0] }))).text).toBe(`You have no mail \`${ids[0]}\` waiting to be claimed.`);
  });

  it("the sender takes back unclaimed mail; nobody else can", async () => {
    const sent = await run(sub("mail", "send", { member: THIRD, item: "gem" }));
    const id = /`([a-f0-9]{10})`/.exec(sent.text)![1];
    expect(await quantity(MEMBER, "gem")).toBe(1);
    expect((await run(sub("mail", "return", { id }, OTHER))).text).toBe(`You have no mail \`${id}\` waiting to be claimed.`);
    expect((await run(sub("mail", "return", { id }))).text).toBe("1 × 💎 Gem is back in your inventory.");
    expect(await quantity(MEMBER, "gem")).toBe(2);
    expect((await run(sub("mail", "return", { id }))).text).toBe(`You have no mail \`${id}\` waiting to be claimed.`);
    expect((await run(sub("mail", "claim", {}, THIRD))).text).toBe("Your mailbox is empty.");
  });

  it("mail nobody claims goes back to its sender when it expires", async () => {
    await run(sub("mail", "send", { member: THIRD, item: "gem", quantity: 2 }));
    expect(await quantity(MEMBER, "gem")).toBe(0);
    await engine.tick();
    expect(await quantity(MEMBER, "gem")).toBe(0);
    minutes(24 * 60 + 1);
    await engine.tick();
    await engine.idle();
    expect(await quantity(MEMBER, "gem")).toBe(2);
    expect(emitted.find((e) => e.event === "dc:mail:returned")?.data).toMatchObject({ from: MEMBER, to: THIRD, item: "gem", quantity: 2, expired: true });
    expect((await run(sub("mail", "inbox", {}, THIRD))).text).toContain("Your mailbox is empty.");
    expect(await quantity(THIRD, "gem")).toBe(0);
  });
});

// ── Pets: capsules and prestige ─────────────────────────────────────────────────────────────────

describe("kon-dc quests block: pet capsules and prestige", () => {
  beforeAll(async () => {
    await enable("pets", { capsuleCost: 100, prestigeLevel: 2, prestigeCoins: 50, prestigeXpPercent: 50, xpPerAction: 60, feedCost: 0, feedCooldownMinutes: 0 });
  });

  it("a capsule costs coins, hatches a species by rarity, and never replaces a pet", async () => {
    await setCoins(MEMBER, 50);
    expect((await run(sub("pet", "capsule"))).text).toBe("A pet capsule costs 🪙 100.");
    await setCoins(MEMBER, 150);
    script(petsRandom, [99, 1]);
    const hatched = await run(sub("pet", "capsule"));
    expect(hatched.text).toContain("🎁 The capsule hatched a legendary 🔥 **Phoenix**! Welcome home, **Phoenix**!");
    expect(hatched.text).toContain("Rarity: legendary");
    expect(await balance(MEMBER)).toBe(50);
    expect(emitted.find((e) => e.event === "dc:pet:adopted")?.data).toEqual({ guildId: GUILD, userId: MEMBER, species: "phoenix", rarity: "legendary", capsule: true });

    expect((await run(sub("pet", "capsule"))).text).toBe("You already have **Phoenix**: a capsule hatches only for a member with no pet. Nothing was taken.");
    expect(await balance(MEMBER)).toBe(50);
    expect((await run(sub("pet", "status"))).text).toContain(`<@${MEMBER}>'s Phoenix · level 0`);
  });

  it("prestige at the level: back to level 1, a star, coins, and more XP for good", async () => {
    expect((await run(sub("pet", "prestige"))).text).toBe("**Phoenix** needs level 2 to prestige (it is level 0).");
    await setCoins(MEMBER, 400, "pet-xp");
    const up = await run(sub("pet", "prestige"));
    expect(up.text).toContain("🌟 **Phoenix** earned prestige star 1! Back to level 1, with +50% XP for good. +🪙 50");
    expect(up.text).toContain("🔥 Phoenix ⭐");
    expect(up.text).toContain("Prestige: ⭐ 1 · +50% XP");
    expect(await balance(MEMBER, "pet-xp")).toBe(100);
    expect(await balance(MEMBER)).toBe(100);
    expect(emitted.find((e) => e.event === "dc:pet:prestige")?.data).toEqual({ guildId: GUILD, userId: MEMBER, stars: 1 });
    // 60 XP per action, +50% for the star.
    expect((await run(sub("pet", "feed"))).text).toContain("You fed Phoenix.");
    expect(await balance(MEMBER, "pet-xp")).toBe(190);
  });

  it("the capsule item is used before coins", async () => {
    await putItem({ item: "pet-egg", name: "Pet egg", emoji: "🥚", kind: "pet" });
    await enable("pets", { capsuleCost: 0, capsuleItem: "pet-egg" });
    expect((await run(sub("pet", "capsule", {}, OTHER))).text).toBe("You need a Pet egg to open a pet capsule.");
    await giveItem(OTHER, "pet-egg", 1);
    await setCoins(OTHER, 500);
    script(petsRandom, [0, 0]);
    const hatched = await run(sub("pet", "capsule", {}, OTHER));
    expect(hatched.text).toContain("The capsule hatched a common 🐹 **Hamster**!");
    expect(await quantity(OTHER, "pet-egg")).toBe(0);
    expect(await balance(OTHER)).toBe(500);
  });
});
