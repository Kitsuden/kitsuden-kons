/**
 * kon-dc — Tatsu-style fun: fishing, daily quests and item mail
 * ============================================================================
 *
 *   fishing   /fish cast                a catch from the built-in table (junk … legendary), with a
 *                                       cooldown; better rods tilt the odds toward rarer fish
 *             /fish bag                 what you caught and what it is worth
 *             /fish sell [fish] [n]     fish into coins (no fish = everything)
 *             /fish rod [upgrade]       your rod; `upgrade` buys the next one with coins
 *   quests    /quests show              today's quests (3 by default) with progress bars
 *             /quests claim             pays every finished quest once, and a bonus for all of them
 *   mail      /mail send <member> <item> [quantity] [note]
 *             /mail inbox | claim [id|all] | return <id>
 *
 * WHERE A CATCH GOES. The table of fish is built in. A fish goes to the member's inventory (the
 * shared economy, so /items, trades and /mail see it) when the server's catalog has an item of kind
 * `item` with the id `fish-<fish id>` (`fish-salmon`); otherwise it is counted in this module's own
 * kv (`bag:<member>:<fish>`). Per fish, so a server can promote only the rare ones to real items.
 * Both are taken all-or-nothing when sold (`takeItem`, or a `kv.incr` taken back when it went
 * below zero).
 *
 * HOW QUESTS SEE WHAT A MEMBER DID. A module never reads another module's kv, and the engine does not
 * hand `dc:*` events to modules (it skips them when it subscribes), so `dc:fishing:caught` cannot
 * reach Quests. What IS shared on purpose is the economy (pets keep their XP there for the same
 * reason): Fishing counts today's catches in two balances (`bumpToday`: `fish-today` and the day it
 * is for, `fish-today-day`), and Quests reads them. Messages and voice minutes come from activity
 * (`rt.activity.of(member, 0)`), which counts by UTC day, so the quest day is the UTC day too.
 * A "give reputation" quest reads `rep-given-today` the same way: the Profile module's /rep counts
 * it (`bumpToday(rt, user.id, REP_TODAY, …)`). It is not in the default pool, so the default picks
 * stay as they were; a server adds `{ kind: "rep" }` to its pool. The economy's /daily tells
 * nobody it was claimed, so there is no /daily quest.
 *
 * MAIL. The item leaves the sender at once (`takeItem`) and waits in the recipient's mailbox (kv).
 * Claiming, returning and expiring each close a mail once (`kv.incr` on `mc:<id>` → 1) under the
 * mailbox's lock, so an item is never paid out twice; an expired mail goes back to its sender from
 * a schedule.
 */

import { createHash, randomInt, randomUUID } from "node:crypto";

import { z } from "@kitsuden/kon-sdk/zod";

import { INTENTS, LocalId, type Choice } from "./dc.contract";
import { COINS, ME, bar, claimCooldown, idOf, nowSec, number, plainName, readJson, withLock } from "./dc.fun";
import {
  RARITY_COLOR,
  clip,
  customId,
  defineDcModule,
  registerDcModule,
  type CatalogItem,
  type DcModule,
  type ModuleRuntime,
  type Reply,
} from "./dc.modules";

/** The dice these modules roll: `int(n)` is 0 … n-1. Tests swap `int` for a fixed sequence. */
export const questsRandom = { int: (max: number): number => randomInt(0, Math.max(1, Math.floor(max))) };

/** Days since 1970, UTC: the day activity counts in. */
export const dayOf = (d: Date) => Math.floor(d.getTime() / 86_400_000);

const XP = "xp";
/** Today's catches, in the shared economy (see the header). */
export const FISH_TODAY = "fish-today";
/** Reputation given today, once Profile's /rep counts it with `bumpToday`. */
export const REP_TODAY = "rep-given-today";

/**
 * Adds to a member's count for `day`: `<name>` holds the count and `<name>-day` the day it is for;
 * a new day starts it again. Called from the member's own command after its cooldown or lock, so
 * two writes for one member do not race.
 */
export async function bumpToday(rt: Pick<ModuleRuntime, "economy">, userId: string, name: string, day: number, by = 1): Promise<number> {
  const stamp = (await rt.economy.get(userId, `${name}-day`)).balance;
  if (stamp === day) return rt.economy.add(userId, name, by);
  await rt.economy.add(userId, `${name}-day`, day - stamp);
  const old = (await rt.economy.get(userId, name)).balance;
  return rt.economy.add(userId, name, by - old);
}

/** A member's count for `day` (0 when the last one written is for another day). */
export async function readToday(rt: Pick<ModuleRuntime, "economy">, userId: string, name: string, day: number): Promise<number> {
  if ((await rt.economy.get(userId, `${name}-day`)).balance !== day) return 0;
  return (await rt.economy.get(userId, name)).balance;
}

const scaled = (weights: number[]) => weights.map((w) => Math.max(0, Math.round(w * 1000)));
/** What to roll for `pickWeighted`: the weights in thousandths, summed. */
export const totalOf = (weights: number[]) => scaled(weights).reduce((n, w) => n + w, 0);

/** An index into `weights` for a roll 0 … totalOf(weights) - 1. */
export function pickWeighted(weights: number[], roll: number): number {
  const s = scaled(weights);
  let left = roll;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] <= 0) continue;
    if (left < s[i]) return i;
    left -= s[i];
    last = i;
  }
  return last;
}

// ── Fishing ─────────────────────────────────────────────────────────────────────────────────────

export const FISH_RARITIES = ["junk", "common", "uncommon", "rare", "epic", "legendary"] as const;
export type FishRarity = (typeof FISH_RARITIES)[number];

export interface Fish {
  id: string;
  name: string;
  emoji: string;
  rarity: FishRarity;
  /** Kilograms. */
  min: number;
  max: number;
  /** Coins one is worth. */
  value: number;
}

/** The built-in table. Ids are stored (kv counters, catalog `fish-<id>`): never rename one. */
export const FISH: readonly Fish[] = [
  { id: "boot", name: "Old boot", emoji: "👢", rarity: "junk", min: 0.3, max: 1.2, value: 1 },
  { id: "can", name: "Tin can", emoji: "🥫", rarity: "junk", min: 0.1, max: 0.4, value: 1 },
  { id: "seaweed", name: "Seaweed", emoji: "🌿", rarity: "junk", min: 0.1, max: 0.8, value: 2 },
  { id: "sardine", name: "Sardine", emoji: "🐟", rarity: "common", min: 0.05, max: 0.2, value: 5 },
  { id: "carp", name: "Carp", emoji: "🎏", rarity: "common", min: 1, max: 8, value: 8 },
  { id: "trout", name: "Trout", emoji: "🐟", rarity: "common", min: 0.5, max: 4, value: 10 },
  { id: "salmon", name: "Salmon", emoji: "🐟", rarity: "uncommon", min: 2, max: 15, value: 25 },
  { id: "pufferfish", name: "Pufferfish", emoji: "🐡", rarity: "uncommon", min: 0.5, max: 3, value: 30 },
  { id: "crab", name: "Crab", emoji: "🦀", rarity: "uncommon", min: 0.3, max: 2, value: 20 },
  { id: "tropical", name: "Tropical fish", emoji: "🐠", rarity: "rare", min: 0.1, max: 1, value: 70 },
  { id: "squid", name: "Squid", emoji: "🦑", rarity: "rare", min: 1, max: 12, value: 60 },
  { id: "lobster", name: "Lobster", emoji: "🦞", rarity: "rare", min: 0.5, max: 6, value: 90 },
  { id: "shark", name: "Shark", emoji: "🦈", rarity: "epic", min: 60, max: 900, value: 250 },
  { id: "octopus", name: "Octopus", emoji: "🐙", rarity: "epic", min: 3, max: 50, value: 200 },
  { id: "marlin", name: "Blue marlin", emoji: "🐟", rarity: "epic", min: 90, max: 600, value: 300 },
  { id: "whale", name: "Whale", emoji: "🐋", rarity: "legendary", min: 5000, max: 40000, value: 2500 },
  { id: "koi", name: "Golden koi", emoji: "✨", rarity: "legendary", min: 2, max: 15, value: 1500 },
  { id: "serpent", name: "Sea serpent", emoji: "🐉", rarity: "legendary", min: 300, max: 2000, value: 2000 },
];
const fishById = new Map(FISH.map((f) => [f.id, f]));

const hex = (c: string) => parseInt(c.slice(1), 16);
const FISH_COLOR: Record<FishRarity, number> = {
  junk: 0x7f8c8d,
  common: hex(RARITY_COLOR.common),
  uncommon: hex(RARITY_COLOR.uncommon),
  rare: hex(RARITY_COLOR.rare),
  epic: hex(RARITY_COLOR.epic),
  legendary: hex(RARITY_COLOR.legendary),
};

const weight = (n: number) => z.number().min(0).max(1000).default(n);

const Rod = z
  .object({
    name: z.string().min(1).max(40).meta({ title: "Name" }),
    emoji: z.string().min(1).max(64).default("🎣").meta({ title: "Emoji" }),
    price: z.number().int().min(0).max(1_000_000_000).meta({ title: "Price (coins)", description: "The first rod is everyone's and is never bought" }),
    luck: z.number().min(0).max(10).meta({ title: "Luck", description: "0 = the plain odds; 1 doubles each step toward legendary and halves junk" }),
  })
  .strict();

const FishingConfig = z
  .object({
    cooldownSeconds: z.number().int().min(0).max(86_400).default(60).meta({ title: "Cooldown (seconds)", description: "Between two casts of one member" }),
    weights: z
      .object({ junk: weight(15), common: weight(45), uncommon: weight(25), rare: weight(10), epic: weight(4), legendary: weight(1) })
      .strict()
      .default({ junk: 15, common: 45, uncommon: 25, rare: 10, epic: 4, legendary: 1 })
      .refine((w) => Object.values(w).some((n) => n > 0), { message: "At least one rarity must be able to bite" })
      .meta({ title: "Rarity weights", description: "How often each rarity bites with the first rod" }),
    rods: z
      .array(Rod)
      .min(1)
      .max(10)
      .default([
        { name: "Twig rod", emoji: "🎣", price: 0, luck: 0 },
        { name: "Bamboo rod", emoji: "🎣", price: 500, luck: 0.25 },
        { name: "Fiberglass rod", emoji: "🎣", price: 2000, luck: 0.5 },
        { name: "Carbon rod", emoji: "🎣", price: 8000, luck: 1 },
        { name: "Mythril rod", emoji: "🎣", price: 30_000, luck: 1.75 },
      ])
      .meta({ title: "Rods", description: "In order: members start with the first and buy the next" }),
    symbol: z.string().min(1).max(64).default("🪙").meta({ title: "Coin symbol" }),
  })
  .strict();
type FishingConfig = z.output<typeof FishingConfig>;

/** The weights a rod with `luck` fishes with: each step toward legendary × (1 + luck), junk ÷ (1 + luck). */
export function catchWeights(weights: Record<FishRarity, number>, luck: number): number[] {
  return FISH_RARITIES.map((r, i) => weights[r] * Math.pow(1 + Math.max(0, luck), i - 1));
}

/** A catch: the rarity, the fish within it and its weight in kg, from three rolls of the dice. */
export function rollCatch(weights: Record<FishRarity, number>, luck: number, dice: { int(max: number): number }): { fish: Fish; kg: number } {
  const w = catchWeights(weights, luck);
  const rarity = FISH_RARITIES[pickWeighted(w, dice.int(totalOf(w)))];
  const pool = FISH.filter((f) => f.rarity === rarity);
  const fish = pool[Math.min(pool.length - 1, dice.int(pool.length))];
  const steps = Math.round((fish.max - fish.min) * 100);
  const kg = Math.round((fish.min + Math.min(steps, dice.int(steps + 1)) / 100) * 100) / 100;
  return { fish, kg };
}

const bagKey = (userId: string, fishId: string) => `bag:${userId}:${fishId}`;
const rodKey = (userId: string) => `rod:${userId}`;
const fishName = (f: Fish, rt: ModuleRuntime) => `${f.emoji} ${rt.t(f.name)}`;

/** The catalog items that stand for fish here: `fish-<id>` of kind `item`, by fish id. */
async function catalogFish(rt: ModuleRuntime): Promise<Map<string, CatalogItem>> {
  const items = await rt.catalog.list({ kind: "item" });
  const out = new Map<string, CatalogItem>();
  for (const i of items) if (i.kind === "item" && i.item.startsWith("fish-") && fishById.has(i.item.slice(5))) out.set(i.item.slice(5), i);
  return out;
}

/** How many of each fish the member has (inventory for catalog fish, kv for the rest). */
async function bagOf(userId: string, rt: ModuleRuntime, cat: Map<string, CatalogItem>): Promise<Map<string, number>> {
  const anyGlobal = [...cat.values()].some((i) => i.global);
  const [here, everywhere] = await Promise.all([cat.size ? rt.economy.items(userId) : [], anyGlobal ? rt.economy.items(userId, true) : []]);
  const out = new Map<string, number>();
  for (const f of FISH) {
    const c = cat.get(f.id);
    const n = c ? ((c.global ? everywhere : here).find((x) => x.item === c.item)?.quantity ?? 0) : Number(await rt.kv.get(bagKey(userId, f.id))) || 0;
    if (n > 0) out.set(f.id, n);
  }
  return out;
}

/** Takes `n` of one fish, all or nothing. */
async function takeFish(userId: string, f: Fish, n: number, rt: ModuleRuntime, cat: Map<string, CatalogItem>): Promise<boolean> {
  const c = cat.get(f.id);
  if (c) return (await rt.economy.takeItem(userId, c.item, n, c.global)) !== null;
  const left = await rt.kv.incr(bagKey(userId, f.id), -n);
  if (left >= 0) return true;
  await rt.kv.incr(bagKey(userId, f.id), n);
  return false;
}

const rodTier = async (userId: string, config: FishingConfig, rt: ModuleRuntime) =>
  Math.max(0, Math.min(config.rods.length - 1, Math.trunc(Number(await rt.kv.get(rodKey(userId))) || 0)));
const priceOf = (f: Fish, cat: Map<string, CatalogItem>) => cat.get(f.id)?.sellPrice ?? f.value;

async function cast(config: FishingConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const wait = await claimCooldown(rt.kv, `cd:${user.id}`, config.cooldownSeconds, nowSec(rt));
  if (wait > 0) return ME(rt.t("The fish need a rest. Cast again <t:{at}:R>.", { at: nowSec(rt) + wait }));
  const rod = config.rods[await rodTier(user.id, config, rt)];
  const { fish, kg } = rollCatch(config.weights, rod.luck, questsRandom);
  const cat = await catalogFish(rt);
  const c = cat.get(fish.id);
  if (c) await rt.economy.addItem(user.id, c.item, 1, c.global);
  else await rt.kv.incr(bagKey(user.id, fish.id), 1);
  await bumpToday(rt, user.id, FISH_TODAY, dayOf(rt.now()));
  rt.emit("dc:fishing:caught", { guildId: rt.guildId, userId: user.id, fish: fish.id, rarity: fish.rarity });
  return {
    embeds: [
      {
        title: clip(`🎣 ${rt.t("{name} reeled in {fish}!", { name: user.name, fish: fishName(fish, rt) })}`, 256),
        description: clip(
          [
            rt.t("{kg} kg · {rarity} · worth {symbol} {value}", { kg: kg.toLocaleString("en-US"), rarity: rt.t(fish.rarity), symbol: config.symbol, value: number(priceOf(fish, cat)) }),
            rt.t("With your {rod}.", { rod: `${rod.emoji} ${rod.name}` }),
          ].join("\n"),
          4000
        ),
        color: FISH_COLOR[fish.rarity],
      },
    ],
  };
}

async function bag(config: FishingConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const cat = await catalogFish(rt);
  const have = await bagOf(user.id, rt, cat);
  const rod = config.rods[await rodTier(user.id, config, rt)];
  let worth = 0;
  const lines: string[] = [];
  for (const f of FISH) {
    const n = have.get(f.id);
    if (!n) continue;
    worth += priceOf(f, cat) * n;
    lines.push(`${fishName(f, rt)} × ${number(n)} · ${rt.t(f.rarity)} · ${config.symbol} ${number(priceOf(f, cat))}`);
  }
  return {
    embeds: [
      {
        title: clip(`🪣 ${rt.t("{name}'s fish bag", { name: user.name })}`, 256),
        description: clip(lines.length ? lines.join("\n") : rt.t("No fish yet: cast with /fish cast."), 4000),
        fields: [
          { name: rt.t("Worth"), value: `${config.symbol} ${number(worth)}`, inline: true },
          { name: rt.t("Rod"), value: clip(`${rod.emoji} ${rod.name}`, 1024), inline: true },
        ],
        color: 0x3498db,
      },
    ],
  };
}

async function sell(which: string, quantity: number | null, config: FishingConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const one = which === "all" ? null : fishById.get(which);
  if (one === undefined) return ME(rt.t("There is no such fish."));
  const cat = await catalogFish(rt);
  const have = await bagOf(user.id, rt, cat);
  let coins = 0;
  let sold = 0;
  for (const f of one ? [one] : FISH.filter((x) => have.has(x.id))) {
    const n = one && quantity !== null ? quantity : (have.get(f.id) ?? 0);
    if (n <= 0) continue;
    if (!(await takeFish(user.id, f, n, rt, cat))) {
      if (one) return ME(rt.t("You do not have {n} × {item}.", { n, item: rt.t(f.name) }));
      continue;
    }
    coins += priceOf(f, cat) * n;
    sold += n;
  }
  if (!sold) return ME(rt.t("You have no fish to sell."));
  const balance = await rt.economy.add(user.id, COINS, coins);
  return ME(rt.t("You sold {n} fish for {symbol} {amount}. You have {symbol} {balance}.", { n: number(sold), symbol: config.symbol, amount: number(coins), balance: number(balance) }));
}

async function rodCommand(upgrade: boolean, config: FishingConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const describe = (i: number) => `${config.rods[i].emoji} **${config.rods[i].name}**`;
  if (!upgrade) {
    const tier = await rodTier(user.id, config, rt);
    const next = config.rods[tier + 1];
    return ME(
      [
        rt.t("You fish with {rod}.", { rod: describe(tier) }),
        next ? rt.t("Next: {rod} for {symbol} {price} (/fish rod upgrade).", { rod: describe(tier + 1), symbol: config.symbol, price: number(next.price) }) : rt.t("It is the best rod there is."),
      ].join(" ")
    );
  }
  const done = await withLock(rt, rodKey(user.id), async (): Promise<Reply> => {
    const tier = await rodTier(user.id, config, rt);
    const next = config.rods[tier + 1];
    if (!next) return ME(rt.t("It is the best rod there is."));
    if (next.price > 0 && (await rt.economy.take(user.id, COINS, next.price)) === null) {
      return ME(rt.t("The {rod} costs {symbol} {price}.", { rod: next.name, symbol: config.symbol, price: number(next.price) }));
    }
    await rt.kv.set(rodKey(user.id), tier + 1);
    rt.emit("dc:fishing:rod", { guildId: rt.guildId, userId: user.id, tier: tier + 1 });
    return ME(rt.t("You now fish with {rod}.", { rod: describe(tier + 1) }));
  });
  return done ?? ME(rt.t("Busy: try again in a moment."));
}

export const fishingModule = defineDcModule({
  id: "fishing",
  name: "Fishing",
  description: "/fish: catch fish from junk to legendary, sell them for coins, and buy better rods for better odds.",
  config: FishingConfig,
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "fish",
      description: "Go fishing",
      type: 1,
      options: [
        { name: "cast", description: "Cast your line", type: 1 },
        { name: "bag", description: "The fish you caught", type: 1 },
        {
          name: "sell",
          description: "Sell fish for coins",
          type: 1,
          options: [
            {
              name: "fish",
              description: "Which fish (all by default)",
              type: 3,
              choices: [{ name: "All", value: "all" }, ...FISH.map((f) => ({ name: clip(f.name, 100), value: f.id }))],
            },
            { name: "quantity", description: "How many", type: 4, min_value: 1, max_value: 100_000 },
          ],
        },
        {
          name: "rod",
          description: "Your fishing rod",
          type: 1,
          options: [{ name: "action", description: "Show it, or buy the next one", type: 3, choices: [{ name: "Show", value: "show" }, { name: "Upgrade", value: "upgrade" }] }],
        },
      ],
    },
  ],
  plan: (target) => (target.kind === "command" ? { reply: true, ephemeral: target.subcommand === "sell" || target.subcommand === "rod" } : {}),

  async onCommand(invocation, config, rt) {
    if (invocation.name !== "fish" || !rt.user) return null;
    const o = invocation.options;
    switch (invocation.subcommand) {
      case "cast":
        return cast(config, rt);
      case "bag":
        return bag(config, rt);
      case "sell": {
        const n = o.quantity === undefined ? null : Math.max(1, Math.min(100_000, Math.trunc(Number(o.quantity)) || 1));
        return sell(String(o.fish ?? "all"), n, config, rt);
      }
      case "rod":
        return rodCommand(o.action === "upgrade", config, rt);
    }
    return null;
  },
});

// ── Daily quests ────────────────────────────────────────────────────────────────────────────────

export const QUEST_KINDS = ["messages", "voice", "fish", "rep"] as const;
type QuestKind = (typeof QUEST_KINDS)[number];

const Quest = z
  .object({
    id: LocalId.meta({ title: "Id", description: "Stored with the claims: keep it" }),
    kind: z.enum(QUEST_KINDS).meta({ title: "Kind", description: "messages, voice (minutes), fish (Fishing module) or rep (counts only when Profile's /rep reports it)" }),
    goal: z.number().int().min(1).max(100_000).meta({ title: "Goal" }),
    rewardCoins: z.number().int().min(0).max(1_000_000_000).default(50).meta({ title: "Coins" }),
    rewardXp: z.number().int().min(0).max(1_000_000).default(25).meta({ title: "XP" }),
  })
  .strict();
type Quest = z.output<typeof Quest>;

const QuestsConfig = z
  .object({
    pool: z
      .array(Quest)
      .min(1)
      .max(50)
      .default([
        { id: "chat-10", kind: "messages", goal: 10, rewardCoins: 40, rewardXp: 20 },
        { id: "chat-50", kind: "messages", goal: 50, rewardCoins: 120, rewardXp: 60 },
        { id: "voice-15", kind: "voice", goal: 15, rewardCoins: 60, rewardXp: 30 },
        { id: "voice-60", kind: "voice", goal: 60, rewardCoins: 150, rewardXp: 80 },
        { id: "fish-3", kind: "fish", goal: 3, rewardCoins: 50, rewardXp: 25 },
        { id: "fish-10", kind: "fish", goal: 10, rewardCoins: 150, rewardXp: 60 },
      ])
      .refine((p) => new Set(p.map((q) => q.id)).size === p.length, { message: "Two quests with the same id" })
      .meta({ title: "Quest pool", description: "Each member gets some of these every day, picked from their id and the day" }),
    perDay: z.number().int().min(1).max(5).default(3).meta({ title: "Quests per day" }),
    bonusCoins: z.number().int().min(0).max(1_000_000_000).default(150).meta({ title: "Bonus coins", description: "For finishing all of the day's quests" }),
    bonusXp: z.number().int().min(0).max(1_000_000).default(50).meta({ title: "Bonus XP" }),
    symbol: z.string().min(1).max(64).default("🪙").meta({ title: "Coin symbol" }),
  })
  .strict();
type QuestsConfig = z.output<typeof QuestsConfig>;

/** `count` distinct indexes of a pool of `size`, always the same for the same seed (server, member, day). */
export function pickQuests(size: number, count: number, seed: string): number[] {
  const order = Array.from({ length: size }, (_, i) => i);
  const k = Math.min(size, count);
  const digest = createHash("sha256").update(seed).digest();
  for (let i = 0; i < k; i++) {
    const j = i + (digest.readUInt32BE((i * 4) % 32) % (size - i));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order.slice(0, k);
}

interface QuestState {
  day: number;
  claimed: string[];
  bonus: boolean;
}

const stateKey = (userId: string) => `q:${userId}`;

async function todayOf(userId: string, config: QuestsConfig, rt: ModuleRuntime) {
  const day = dayOf(rt.now());
  const quests = pickQuests(config.pool.length, config.perDay, `${rt.guildId}:${userId}:${day}`).map((i) => config.pool[i]);
  const kinds = new Set(quests.map((q) => q.kind));
  const activity = kinds.has("messages") || kinds.has("voice") ? await rt.activity.of(userId, 0) : { messages: 0, voiceMinutes: 0 };
  const value: Record<QuestKind, number> = {
    messages: activity.messages,
    voice: activity.voiceMinutes,
    fish: kinds.has("fish") ? await readToday(rt, userId, FISH_TODAY, day) : 0,
    rep: kinds.has("rep") ? await readToday(rt, userId, REP_TODAY, day) : 0,
  };
  const stored = await readJson<QuestState>(rt.kv, stateKey(userId));
  const state: QuestState = stored && stored.day === day ? stored : { day, claimed: [], bonus: false };
  return { day, state, quests: quests.map((q) => ({ q, now: Math.min(q.goal, value[q.kind]), done: value[q.kind] >= q.goal, claimed: state.claimed.includes(q.id) })) };
}

function questLabel(q: Quest, rt: ModuleRuntime): string {
  switch (q.kind) {
    case "messages":
      return rt.t("Send {n} messages", { n: number(q.goal) });
    case "voice":
      return rt.t("Spend {n} minutes in voice", { n: number(q.goal) });
    case "fish":
      return rt.t("Catch {n} fish", { n: number(q.goal) });
    case "rep":
      return rt.t("Give {n} reputation points", { n: number(q.goal) });
  }
}

async function showQuests(config: QuestsConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const { day, quests } = await todayOf(user.id, config, rt);
  const sym = config.symbol;
  const reward = (coins: number, xp: number) => [coins ? `${sym} ${number(coins)}` : "", xp ? `${number(xp)} XP` : ""].filter(Boolean).join(" + ");
  const lines = quests.map(({ q, now, done, claimed }) => {
    const mark = claimed ? "✅" : done ? "🎁" : "⬜";
    return `${mark} **${questLabel(q, rt)}** · ${reward(q.rewardCoins, q.rewardXp)}\n\`${bar((now / q.goal) * 100)}\` ${number(now)}/${number(q.goal)}`;
  });
  const bonus = reward(config.bonusCoins, config.bonusXp);
  if (bonus) lines.push("", rt.t("Finish all of them for a bonus of {reward}.", { reward: bonus }));
  lines.push(rt.t("New quests <t:{at}:R>.", { at: (day + 1) * 86_400 }));
  const ready = quests.some((x) => x.done && !x.claimed);
  return {
    embeds: [{ title: clip(`📜 ${rt.t("{name}'s daily quests", { name: user.name })}`, 256), description: clip(lines.join("\n"), 4000), color: 0xe67e22 }],
    components: ready ? [{ type: 1, components: [{ type: 2, style: 3, label: rt.t("Claim"), custom_id: customId("quests", `claim-${user.id}`) }] }] : [],
  };
}

async function claimQuests(config: QuestsConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const done = await withLock(rt, stateKey(user.id), async (): Promise<Reply> => {
    const { state, quests } = await todayOf(user.id, config, rt);
    const paying = quests.filter((x) => x.done && !x.claimed).map((x) => x.q);
    const bonus = !state.bonus && quests.length > 0 && quests.every((x) => x.done);
    if (!paying.length && !bonus) return ME(rt.t("Nothing to claim yet: finish a quest first."));
    const coins = paying.reduce((n, q) => n + q.rewardCoins, 0) + (bonus ? config.bonusCoins : 0);
    const xp = paying.reduce((n, q) => n + q.rewardXp, 0) + (bonus ? config.bonusXp : 0);
    // Written before paying: a crash in between loses a reward, never pays one twice.
    const next: QuestState = { day: state.day, claimed: [...state.claimed, ...paying.map((q) => q.id)], bonus: state.bonus || bonus };
    await rt.kv.set(stateKey(user.id), JSON.stringify(next));
    if (coins) await rt.economy.add(user.id, COINS, coins);
    if (xp) await rt.economy.add(user.id, XP, xp);
    rt.emit("dc:quests:claimed", { guildId: rt.guildId, userId: user.id, quests: paying.map((q) => q.id), bonus });
    const lines = [rt.t("Quests claimed: {n}. +{symbol} {coins} and +{xp} XP.", { n: paying.length, symbol: config.symbol, coins: number(coins), xp: number(xp) })];
    if (bonus) lines.push(`🎉 ${rt.t("Every quest of the day is done: the bonus is yours.")}`);
    return ME(lines.join(" "));
  });
  return done ?? ME(rt.t("Busy: try again in a moment."));
}

export const questsModule = defineDcModule({
  id: "quests",
  name: "Daily quests",
  description: "Three quests a day for each member (messages, voice minutes, fish caught): /quests show and /quests claim for coins and XP, with a bonus for all of them.",
  config: QuestsConfig,
  // Not read here: they make the gateway send messages and voice, which the engine counts as activity.
  intents: INTENTS.GUILD_MESSAGES | INTENTS.GUILD_VOICE_STATES,
  events: ["MESSAGE_CREATE", "VOICE_STATE_UPDATE"],
  commands: () => [
    {
      name: "quests",
      description: "Your daily quests",
      type: 1,
      options: [
        { name: "show", description: "Today's quests and your progress", type: 1 },
        { name: "claim", description: "Collect the rewards of finished quests", type: 1 },
      ],
    },
  ],
  plan: (target) => (target.kind === "command" ? { reply: true, ephemeral: target.subcommand === "claim" } : target.kind === "component" ? { reply: true, ephemeral: true } : {}),

  async onCommand(invocation, config, rt) {
    if (invocation.name !== "quests" || !rt.user) return null;
    if (invocation.subcommand === "claim") return claimQuests(config, rt);
    if (invocation.subcommand === "show") return showQuests(config, rt);
    return null;
  },

  async onComponent(use, config, rt) {
    const m = /^claim-(\d{15,20})$/.exec(use.id);
    if (!m || !rt.user) return null;
    if (rt.user.id !== m[1]) return ME(rt.t("These are not your quests: see yours with /quests show."));
    return claimQuests(config, rt);
  },
});

// ── Item mail ───────────────────────────────────────────────────────────────────────────────────

const MailConfig = z
  .object({
    expireDays: z.number().int().min(1).max(90).default(7).meta({ title: "Days before unclaimed mail goes back" }),
    maxInbox: z.number().int().min(1).max(50).default(20).meta({ title: "Mail a mailbox holds" }),
    dm: z.boolean().default(true).meta({ title: "Tell the recipient by DM" }),
  })
  .strict();
type MailConfig = z.output<typeof MailConfig>;

interface Mail {
  id: string;
  from: string;
  to: string;
  item: string;
  qty: number;
  global: boolean;
  note: string;
  sent: number;
  expires: number;
}

const mailKey = (id: string) => `mail:${id}`;
const boxKey = (userId: string) => `box:${userId}`;
const MAIL_ID = /^[a-f0-9]{10}$/;
const itemLabel = (i: CatalogItem | null, id: string) => (i ? `${i.emoji ? `${i.emoji} ` : ""}${i.name}` : id);

/** Closes a mail once: the claim, the return and the expiry race for it; one wins. */
const closeMail = async (rt: ModuleRuntime, id: string) => (await rt.kv.incr(`mc:${id}`, 1)) === 1;
const readBox = async (rt: ModuleRuntime, userId: string) => (await readJson<string[]>(rt.kv, boxKey(userId))) ?? [];
const saveBox = (rt: ModuleRuntime, userId: string, ids: string[]) => rt.kv.set(boxKey(userId), JSON.stringify(ids));

/** Hands a closed mail's item to `userId` and forgets the mail. The caller saves the box. */
async function settleMail(m: Mail, userId: string, rt: ModuleRuntime): Promise<void> {
  await rt.economy.addItem(userId, m.item, m.qty, m.global);
  await rt.schedule.cancel(`mail-${m.id}`);
  await rt.kv.set(mailKey(m.id), "");
}

async function sendMail(o: Record<string, unknown>, config: MailConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const to = idOf(o.member);
  if (!to || to === user.id) return ME(rt.t("Mail it to someone else."));
  const item = await rt.catalog.get(String(o.item ?? "").toLowerCase());
  if (!item) return ME(rt.t("There is no such item."));
  if (!item.tradeable) return ME(rt.t("**{item}** cannot be mailed.", { item: item.name }));
  const n = Math.max(1, Math.min(1000, Math.trunc(Number(o.quantity ?? 1)) || 1));
  const note = plainName(String(o.note ?? ""), 200);
  if ((await rt.economy.takeItem(user.id, item.item, n, item.global)) === null) return ME(rt.t("You do not have {n} × {item}.", { n, item: item.name }));
  const id = randomUUID().replace(/-/g, "").slice(0, 10);
  const nowMs = rt.now().getTime();
  const m: Mail = { id, from: user.id, to, item: item.item, qty: n, global: item.global, note, sent: nowMs, expires: nowMs + config.expireDays * 86_400_000 };
  await rt.kv.set(mailKey(id), JSON.stringify(m));
  const placed = await withLock(rt, boxKey(to), async () => {
    const box = await readBox(rt, to);
    if (box.length >= config.maxInbox) return false;
    await saveBox(rt, to, [...box, id]);
    return true;
  });
  if (!placed) {
    // Nothing was delivered: the item goes straight back.
    await rt.kv.set(mailKey(id), "");
    await rt.economy.addItem(user.id, item.item, n, item.global);
    return ME(placed === null ? rt.t("Busy: try again in a moment.") : rt.t("<@{who}>'s mailbox is full.", { who: to }));
  }
  await rt.schedule.at(new Date(m.expires), { id }, `mail-${id}`);
  rt.emit("dc:mail:sent", { guildId: rt.guildId, from: user.id, to, item: item.item, quantity: n });
  if (config.dm) {
    try {
      const dm = await rt.rest.openDm(to);
      await rt.rest.sendMessage(dm, clip(`📬 ${rt.t("{name} sent you {n} × {item}. Collect it with /mail claim.", { name: user.name, n, item: itemLabel(item, item.item) })}`));
    } catch {
      // Closed DMs: the mail still waits in the mailbox.
    }
  }
  return ME(rt.t("You mailed {n} × {item} to <@{to}> (mail `{id}`). Unclaimed, it comes back to you <t:{at}:R>.", { n, item: itemLabel(item, item.item), to, id, at: Math.floor(m.expires / 1000) }));
}

async function inbox(rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const lines: string[] = [];
  for (const id of await readBox(rt, user.id)) {
    const m = await readJson<Mail>(rt.kv, mailKey(id));
    if (!m) continue;
    const item = await rt.catalog.get(m.item);
    lines.push(`\`${id}\` · ${m.qty} × ${itemLabel(item, m.item)} · ${rt.t("from <@{who}>", { who: m.from })} · <t:${Math.floor(m.expires / 1000)}:R>${m.note ? `\n> ${m.note}` : ""}`);
  }
  return {
    embeds: [{ title: `📬 ${rt.t("Mailbox")}`, description: clip(lines.length ? lines.join("\n") : rt.t("Your mailbox is empty."), 4000), color: 0x5865f2 }],
    ephemeral: true,
  };
}

async function claimMail(which: string, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const done = await withLock(rt, boxKey(user.id), async (): Promise<Reply> => {
    const box = await readBox(rt, user.id);
    if (!box.length) return ME(rt.t("Your mailbox is empty."));
    const targets = which === "all" ? box : box.filter((id) => id === which);
    if (!targets.length) return ME(rt.t("There is no mail `{id}` in your mailbox.", { id: clip(which, 20) }));
    const got: string[] = [];
    for (const id of targets) {
      const m = await readJson<Mail>(rt.kv, mailKey(id));
      if (!m || m.to !== user.id || !(await closeMail(rt, id))) continue;
      await settleMail(m, user.id, rt);
      got.push(`${m.qty} × ${itemLabel(await rt.catalog.get(m.item), m.item)}`);
      rt.emit("dc:mail:claimed", { guildId: rt.guildId, from: m.from, to: m.to, item: m.item, quantity: m.qty });
    }
    const gone = new Set(targets);
    await saveBox(rt, user.id, box.filter((id) => !gone.has(id)));
    if (!got.length) return ME(rt.t("That mail is gone."));
    return ME(rt.t("You claimed {items}.", { items: clip(got.join(", "), 1500) }));
  });
  return done ?? ME(rt.t("Busy: try again in a moment."));
}

/** Gives a mail back to its sender (asked, or expired): false when it was already closed, null when the box was busy. */
async function sendBack(m: Mail, rt: ModuleRuntime, expired: boolean): Promise<boolean | null> {
  return withLock(rt, boxKey(m.to), async () => {
    if (!(await closeMail(rt, m.id))) return false;
    await settleMail(m, m.from, rt);
    await saveBox(rt, m.to, (await readBox(rt, m.to)).filter((id) => id !== m.id));
    rt.emit("dc:mail:returned", { guildId: rt.guildId, from: m.from, to: m.to, item: m.item, quantity: m.qty, expired });
    return true;
  });
}

async function returnMail(id: string, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const m = MAIL_ID.test(id) ? await readJson<Mail>(rt.kv, mailKey(id)) : null;
  if (!m || m.from !== user.id) return ME(rt.t("You have no mail `{id}` waiting to be claimed.", { id: clip(id, 20) }));
  const back = await sendBack(m, rt, false);
  if (back === null) return ME(rt.t("Busy: try again in a moment."));
  if (!back) return ME(rt.t("That mail is gone."));
  return ME(rt.t("{n} × {item} is back in your inventory.", { n: m.qty, item: itemLabel(await rt.catalog.get(m.item), m.item) }));
}

export const mailModule = defineDcModule({
  id: "mail",
  name: "Mail",
  description: "Item mail: /mail send an item with a note; it waits in the recipient's mailbox until claimed, or goes back to the sender after some days.",
  config: MailConfig,
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "mail",
      description: "Send items by mail",
      type: 1,
      options: [
        {
          name: "send",
          description: "Mail an item to a member",
          type: 1,
          options: [
            { name: "member", description: "Who gets it", type: 6, required: true },
            { name: "item", description: "Which item", type: 3, required: true, autocomplete: true },
            { name: "quantity", description: "How many", type: 4, min_value: 1, max_value: 1000 },
            { name: "note", description: "A short note", type: 3, max_length: 200 },
          ],
        },
        { name: "inbox", description: "Your mailbox", type: 1 },
        { name: "claim", description: "Take mail out of your mailbox", type: 1, options: [{ name: "id", description: "A mail id (all by default)", type: 3, max_length: 20 }] },
        { name: "return", description: "Take back mail nobody claimed", type: 1, options: [{ name: "id", description: "The mail id", type: 3, required: true, max_length: 20 }] },
      ],
    },
  ],
  plan: (target) => (target.kind === "command" ? { reply: true, ephemeral: true } : {}),

  async onAutocomplete(request, _config, rt) {
    if (!rt.user || request.option !== "item") return [];
    const typed = request.focused.toLowerCase();
    const [here, everywhere, catalog] = await Promise.all([rt.economy.items(rt.user.id), rt.economy.items(rt.user.id, true), rt.catalog.list()]);
    const owned = new Map<string, number>();
    for (const x of here) owned.set(`l:${x.item}`, x.quantity);
    for (const x of everywhere) owned.set(`g:${x.item}`, x.quantity);
    const have = (i: CatalogItem) => owned.get(`${i.global ? "g" : "l"}:${i.item}`) ?? 0;
    return catalog
      .filter((i) => i.tradeable && have(i) > 0 && (i.item.includes(typed) || i.name.toLowerCase().includes(typed)))
      .slice(0, 25)
      .map((i): Choice => ({ name: clip(`${i.name} × ${have(i)}`, 100), value: i.item }));
  },

  async onCommand(invocation, config, rt) {
    if (invocation.name !== "mail" || !rt.user) return null;
    const o = invocation.options;
    switch (invocation.subcommand) {
      case "send":
        return sendMail(o, config, rt);
      case "inbox":
        return inbox(rt);
      case "claim":
        return claimMail(String(o.id ?? "all").trim().toLowerCase() || "all", rt);
      case "return":
        return returnMail(String(o.id ?? "").trim().toLowerCase(), rt);
    }
    return null;
  },

  async onSchedule(key, payload, _config, rt) {
    // Unclaimed mail goes back to its sender; a busy mailbox tries again a minute later.
    const id = typeof payload.id === "string" ? payload.id : null;
    if (!key.startsWith("mail-") || !id) return;
    const m = await readJson<Mail>(rt.kv, mailKey(id));
    if (!m) return;
    if ((await sendBack(m, rt, true)) === null) await rt.schedule.at(new Date(rt.now().getTime() + 60_000), { id }, `mail-${id}`);
  },
});

export const QUEST_MODULES: DcModule[] = [fishingModule as unknown as DcModule, questsModule as unknown as DcModule, mailModule as unknown as DcModule];
for (const m of QUEST_MODULES) registerDcModule(m);
