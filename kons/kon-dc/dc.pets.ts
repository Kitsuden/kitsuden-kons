/**
 * kon-dc — pets: a Tatsugotchi for each member
 * ============================================================================
 *
 *   /pet adopt <species> [name]   from the server's species list (name, emoji, image)
 *   /pet feed | play | walk       fullness, happiness and energy go up; each has a cooldown.
 *                                 Feeding uses one of the catalog's food item when the member has
 *                                 it, or costs coins
 *   /pet status [member]          an embed with the bars, the level and the mood
 *   /pet rename <name>            /pet release (with a confirm button)
 *   /pet capsule                  hatches a species from the built-in capsule table (common …
 *                                 legendary), paid with the capsule item (a catalog item of kind
 *                                 `pet`) or coins. A member has ONE pet: with a pet already, the
 *                                 capsule stays shut and nothing is taken
 *   /pet prestige                 at the prestige level: back to level 1, one more star, coins once
 *                                 and, for good, more XP per action for each star
 *
 * The three bars fall with time, computed from timestamps when the pet is read: no timers. The
 * pet's XP is the shared economy's `pet-xp` balance (levels like members' XP: `levelOf`), so the
 * Achievements module can read a pet's level. The rest is this module's state, one JSON per
 * member, written under a short per-member lock (dc.fun.ts); coins and items are taken in one write.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { LocalId } from "./dc.contract";
import { COINS, ME, PET_XP, bar, idOf, nowSec, number, plainName, readJson, withLock } from "./dc.fun";
import { randomInt } from "node:crypto";

import { RARITY_WEIGHT, clip, customId, defineDcModule, levelOf, registerDcModule, xpFor, type CatalogItem, type DcModule, type ModuleRuntime, type Reply } from "./dc.modules";

const ID = "pets";
const ACTIONS = ["feed", "play", "walk"] as const;
type Action = (typeof ACTIONS)[number];

const HttpsUrl = z.string().max(500).regex(/^https:\/\/\S+$/, "An https:// address");

const Species = z
  .object({
    id: LocalId.meta({ title: "Id", description: "Lowercase, e.g. cat" }),
    name: z.string().min(1).max(40).meta({ title: "Name" }),
    emoji: z.string().min(1).max(64).meta({ title: "Emoji" }),
    imageUrl: HttpsUrl.optional().meta({ title: "Image URL", description: "https; shown in the status embed" }),
  })
  .strict();

const PetsConfig = z
  .object({
    species: z
      .array(Species)
      .min(1)
      .max(25)
      .default([
        { id: "cat", name: "Cat", emoji: "🐱" },
        { id: "dog", name: "Dog", emoji: "🐶" },
        { id: "bunny", name: "Bunny", emoji: "🐰" },
        { id: "dragon", name: "Dragon", emoji: "🐉" },
      ])
      .refine((s) => new Set(s.map((x) => x.id)).size === s.length, { message: "Two species with the same id" })
      .meta({ title: "Species" }),
    adoptCost: z.number().int().min(0).max(1_000_000_000).default(0).meta({ title: "Adoption cost (coins)" }),
    feedCost: z.number().int().min(0).max(1_000_000).default(5).meta({ title: "Feeding cost (coins)", description: "When the member has no food item" }),
    foodItem: z.string().regex(/^[a-z0-9_-]{1,64}$/).optional().meta({ title: "Food item id", description: "A catalog item used up to feed, before coins" }),
    feedCooldownMinutes: z.number().int().min(0).max(10_080).default(30).meta({ title: "Feed cooldown (minutes)" }),
    playCooldownMinutes: z.number().int().min(0).max(10_080).default(30).meta({ title: "Play cooldown (minutes)" }),
    walkCooldownMinutes: z.number().int().min(0).max(10_080).default(60).meta({ title: "Walk cooldown (minutes)" }),
    hungerPerHour: z.number().min(0).max(100).default(4).meta({ title: "Fullness lost per hour" }),
    happinessPerHour: z.number().min(0).max(100).default(3).meta({ title: "Happiness lost per hour" }),
    energyPerHour: z.number().min(0).max(100).default(2).meta({ title: "Energy lost per hour" }),
    xpPerAction: z.number().int().min(0).max(10_000).default(10).meta({ title: "Pet XP per action" }),
    levelUpCoins: z.number().int().min(0).max(1_000_000).default(0).meta({ title: "Coins per new pet level" }),
    capsuleCost: z.number().int().min(0).max(1_000_000_000).default(250).meta({ title: "Capsule price (coins)", description: "When the member has no capsule item; 0 = free, unless a capsule item is set" }),
    capsuleItem: z.string().regex(/^[a-z0-9_-]{1,64}$/).optional().meta({ title: "Capsule item id", description: "A catalog item of kind pet, used up before coins" }),
    prestigeLevel: z.number().int().min(1).max(100).default(10).meta({ title: "Prestige level", description: "The pet level /pet prestige needs" }),
    prestigeCoins: z.number().int().min(0).max(1_000_000_000).default(500).meta({ title: "Coins per prestige" }),
    prestigeXpPercent: z.number().int().min(0).max(1000).default(10).meta({ title: "Extra pet XP per star (%)", description: "For good, on every action" }),
    maxStars: z.number().int().min(1).max(100).default(10).meta({ title: "Most prestige stars" }),
    symbol: z.string().min(1).max(64).default("🪙").meta({ title: "Coin symbol" }),
  })
  .strict();
type PetsConfig = z.output<typeof PetsConfig>;

export interface Pet {
  species: string;
  name: string;
  adopted: number;
  food: number;
  happiness: number;
  energy: number;
  /** When the bars were last worked out (seconds). */
  at: number;
  last: Partial<Record<Action, number>>;
  /** Prestige stars. */
  stars?: number;
  /** The rarity it hatched with, for a capsule pet. */
  rarity?: CatalogItem["rarity"];
}

/** The dice capsules roll: `int(n)` is 0 … n-1. Tests swap `int` for a fixed sequence. */
export const petsRandom = { int: (max: number): number => randomInt(0, Math.max(1, Math.floor(max))) };

/** The species a capsule can hatch. Ids are stored on pets: never rename one. */
export const CAPSULE_SPECIES: ReadonlyArray<{ id: string; name: string; emoji: string; rarity: CatalogItem["rarity"] }> = [
  { id: "hamster", name: "Hamster", emoji: "🐹", rarity: "common" },
  { id: "chick", name: "Chick", emoji: "🐤", rarity: "common" },
  { id: "frog", name: "Frog", emoji: "🐸", rarity: "common" },
  { id: "fox", name: "Fox", emoji: "🦊", rarity: "uncommon" },
  { id: "owl", name: "Owl", emoji: "🦉", rarity: "uncommon" },
  { id: "raccoon", name: "Raccoon", emoji: "🦝", rarity: "uncommon" },
  { id: "penguin", name: "Penguin", emoji: "🐧", rarity: "rare" },
  { id: "panda", name: "Panda", emoji: "🐼", rarity: "rare" },
  { id: "otter", name: "Otter", emoji: "🦦", rarity: "rare" },
  { id: "unicorn", name: "Unicorn", emoji: "🦄", rarity: "epic" },
  { id: "tiger", name: "Tiger", emoji: "🐯", rarity: "epic" },
  { id: "golden-dragon", name: "Golden dragon", emoji: "🐲", rarity: "legendary" },
  { id: "phoenix", name: "Phoenix", emoji: "🔥", rarity: "legendary" },
];
const CAPSULE_RARITIES = ["common", "uncommon", "rare", "epic", "legendary"] as const;

/** A capsule's species for two rolls: the rarity (by RARITY_WEIGHT), then one of its species. */
export function hatch(dice: { int(max: number): number }) {
  const weights = CAPSULE_RARITIES.map((r) => RARITY_WEIGHT[r]);
  let roll = dice.int(weights.reduce((a, b) => a + b, 0));
  let rarity: CatalogItem["rarity"] = "common";
  for (let i = 0; i < weights.length; i++) {
    if (roll < weights[i]) {
      rarity = CAPSULE_RARITIES[i];
      break;
    }
    roll -= weights[i];
  }
  const pool = CAPSULE_SPECIES.filter((s) => s.rarity === rarity);
  return pool[Math.min(pool.length - 1, dice.int(pool.length))];
}

/** The server's species, or a capsule one (its name translated). */
function speciesOf(id: string, config: Pick<PetsConfig, "species">, rt: ModuleRuntime): { name: string; emoji: string; imageUrl?: string } | null {
  const own = config.species.find((s) => s.id === id);
  if (own) return own;
  const capsule = CAPSULE_SPECIES.find((s) => s.id === id);
  return capsule ? { name: rt.t(capsule.name), emoji: capsule.emoji } : null;
}

/** XP an action gives: the setting, plus the stars' bonus. */
export const xpPerAction = (base: number, stars: number, percent: number) => Math.round((base * (100 + Math.max(0, stars) * percent)) / 100);

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** The pet's bars now: each falls by its rate per hour since `at`. */
export function decayed(p: Pet, now: number, config: Pick<PetsConfig, "hungerPerHour" | "happinessPerHour" | "energyPerHour">): Pet {
  const hours = Math.max(0, now - p.at) / 3600;
  return {
    ...p,
    food: clamp(p.food - config.hungerPerHour * hours),
    happiness: clamp(p.happiness - config.happinessPerHour * hours),
    energy: clamp(p.energy - config.energyPerHour * hours),
    at: now,
  };
}

const petKey = (userId: string) => `pet:${userId}`;
const readPet = (rt: ModuleRuntime, userId: string) => readJson<Pet>(rt.kv, petKey(userId));
const savePet = (rt: ModuleRuntime, userId: string, p: Pet | null) => rt.kv.set(petKey(userId), p ? JSON.stringify(p) : "");

function moodOf(p: Pet, rt: ModuleRuntime): string {
  const avg = (p.food + p.happiness + p.energy) / 3;
  if (avg >= 70) return `😊 ${rt.t("Happy")}`;
  if (avg >= 40) return `🙂 ${rt.t("Fine")}`;
  if (avg >= 15) return `😟 ${rt.t("Sad")}`;
  return `😢 ${rt.t("Neglected")}`;
}

async function statusEmbed(userId: string, p: Pet, config: PetsConfig, rt: ModuleRuntime): Promise<Reply> {
  const species = speciesOf(p.species, config, rt);
  const xp = (await rt.economy.get(userId, PET_XP)).balance;
  const level = levelOf(xp);
  const stars = p.stars ?? 0;
  return {
    embeds: [
      {
        title: clip(`${species?.emoji ?? "🐾"} ${p.name}${stars ? ` ${"⭐".repeat(Math.min(stars, 10))}` : ""}`, 256),
        description: rt.t("<@{who}>'s {species} · level {level}", { who: userId, species: species?.name ?? p.species, level }),
        fields: [
          { name: rt.t("Fullness"), value: bar(p.food), inline: false },
          { name: rt.t("Happiness"), value: bar(p.happiness), inline: false },
          { name: rt.t("Energy"), value: bar(p.energy), inline: false },
          { name: "XP", value: `${number(xp)} / ${number(xpFor(level + 1))}`, inline: true },
          { name: rt.t("Mood"), value: moodOf(p, rt), inline: true },
          ...(p.rarity ? [{ name: rt.t("Rarity"), value: rt.t(p.rarity), inline: true }] : []),
          ...(stars ? [{ name: rt.t("Prestige"), value: rt.t("⭐ {stars} · +{percent}% XP", { stars, percent: stars * config.prestigeXpPercent }), inline: true }] : []),
        ],
        ...(species?.imageUrl ? { thumbnail: { url: species.imageUrl } } : {}),
        color: 0x57f287,
      },
    ],
  };
}

const cooldownOf = (a: Action, c: PetsConfig) => (a === "feed" ? c.feedCooldownMinutes : a === "play" ? c.playCooldownMinutes : c.walkCooldownMinutes) * 60;

/** Pays for a meal: one food item if the member has it, else coins. Text = refused. */
async function payForFood(userId: string, config: PetsConfig, rt: ModuleRuntime): Promise<{ refused: string | null; used: string | null }> {
  if (config.foodItem) {
    const item = await rt.catalog.get(config.foodItem);
    if ((await rt.economy.takeItem(userId, config.foodItem, 1, item?.global ?? false)) !== null) return { refused: null, used: item?.name ?? config.foodItem };
  }
  if (config.feedCost <= 0) return { refused: null, used: null };
  if ((await rt.economy.take(userId, COINS, config.feedCost)) !== null) return { refused: null, used: `${config.symbol} ${number(config.feedCost)}` };
  return { refused: rt.t("Feeding costs {symbol} {amount}.", { symbol: config.symbol, amount: number(config.feedCost) }), used: null };
}

async function act(action: Action, config: PetsConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const done = await withLock(rt, user.id, async (): Promise<Reply> => {
    const stored = await readPet(rt, user.id);
    if (!stored) return ME(rt.t("You have no pet. Adopt one with /pet adopt."));
    const now = nowSec(rt);
    const wait = (stored.last[action] ?? 0) + cooldownOf(action, config) - now;
    if (wait > 0) return ME(rt.t("{name} needs a break. Try again <t:{at}:R>.", { name: stored.name, at: now + wait }));
    const p = decayed(stored, now, config);
    let paid: string | null = null;
    if (action === "feed") {
      const pay = await payForFood(user.id, config, rt);
      if (pay.refused) return ME(pay.refused);
      paid = pay.used;
      p.food = clamp(p.food + 35);
    } else if (action === "play") p.happiness = clamp(p.happiness + 30);
    else {
      p.energy = clamp(p.energy + 30);
      p.food = clamp(p.food - 5);
    }
    p.last = { ...p.last, [action]: now };
    await savePet(rt, user.id, p);
    const before = levelOf((await rt.economy.get(user.id, PET_XP)).balance);
    const gain = xpPerAction(config.xpPerAction, p.stars ?? 0, config.prestigeXpPercent);
    const xp = gain ? await rt.economy.add(user.id, PET_XP, gain) : (await rt.economy.get(user.id, PET_XP)).balance;
    const after = levelOf(xp);
    const lines = [
      action === "feed"
        ? rt.t("You fed {name}.", { name: p.name })
        : action === "play"
          ? rt.t("You played with {name}.", { name: p.name })
          : rt.t("You took {name} for a walk.", { name: p.name }),
    ];
    if (paid) lines.push(rt.t("Paid with {what}.", { what: paid }));
    if (after > before) {
      lines.push(`🎉 ${rt.t("{name} reached level {level}!", { name: p.name, level: after })}`);
      if (config.levelUpCoins > 0) {
        await rt.economy.add(user.id, COINS, config.levelUpCoins * (after - before));
        lines.push(`+${config.symbol} ${number(config.levelUpCoins * (after - before))}`);
      }
      rt.emit("dc:pet:level", { guildId: rt.guildId, userId: user.id, level: after });
    }
    const status = await statusEmbed(user.id, p, config, rt);
    return { ...status, content: clip(lines.join(" ")) };
  });
  return done ?? ME(rt.t("Busy: try again in a moment."));
}

/** Pays for a capsule: the capsule item when the member has one, else coins. Text = refused. */
async function payForCapsule(userId: string, config: PetsConfig, rt: ModuleRuntime): Promise<{ refused: string | null; refund: () => Promise<void> }> {
  const none = async () => undefined;
  const item = config.capsuleItem ? await rt.catalog.get(config.capsuleItem) : null;
  if (item?.kind === "pet" && (await rt.economy.takeItem(userId, item.item, 1, item.global)) !== null) {
    return { refused: null, refund: async () => void (await rt.economy.addItem(userId, item.item, 1, item.global)) };
  }
  if (config.capsuleCost > 0) {
    if ((await rt.economy.take(userId, COINS, config.capsuleCost)) !== null) return { refused: null, refund: async () => void (await rt.economy.add(userId, COINS, config.capsuleCost)) };
    return { refused: rt.t("A pet capsule costs {symbol} {amount}.", { symbol: config.symbol, amount: number(config.capsuleCost) }), refund: none };
  }
  if (config.capsuleItem) return { refused: rt.t("You need a {item} to open a pet capsule.", { item: item?.name ?? config.capsuleItem }), refund: none };
  return { refused: null, refund: none };
}

async function openCapsule(config: PetsConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const done = await withLock(rt, user.id, async (): Promise<Reply> => {
    // One pet per member: with one already, the capsule stays shut and nothing is taken.
    const p = await readPet(rt, user.id);
    if (p) return ME(rt.t("You already have **{name}**: a capsule hatches only for a member with no pet. Nothing was taken.", { name: p.name }));
    const pay = await payForCapsule(user.id, config, rt);
    if (pay.refused) return ME(pay.refused);
    const species = hatch(petsRandom);
    const now = nowSec(rt);
    const pet: Pet = { species: species.id, name: rt.t(species.name), adopted: now, food: 80, happiness: 80, energy: 80, at: now, last: {}, rarity: species.rarity };
    try {
      await savePet(rt, user.id, pet);
    } catch (err) {
      await pay.refund();
      throw err;
    }
    const xp = (await rt.economy.get(user.id, PET_XP)).balance;
    if (xp > 0) await rt.economy.add(user.id, PET_XP, -xp);
    rt.emit("dc:pet:adopted", { guildId: rt.guildId, userId: user.id, species: species.id, rarity: species.rarity, capsule: true });
    const hatched = rt.t("The capsule hatched a {rarity} {species}!", { rarity: rt.t(species.rarity), species: `${species.emoji} **${rt.t(species.name)}**` });
    return { ...(await statusEmbed(user.id, pet, config, rt)), content: `🎁 ${hatched} ${rt.t("Welcome home, **{name}**!", { name: pet.name })}` };
  });
  return done ?? ME(rt.t("Busy: try again in a moment."));
}

async function prestige(config: PetsConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const done = await withLock(rt, user.id, async (): Promise<Reply> => {
    const stored = await readPet(rt, user.id);
    if (!stored) return ME(rt.t("You have no pet. Adopt one with /pet adopt."));
    const stars = stored.stars ?? 0;
    if (stars >= config.maxStars) return ME(rt.t("**{name}** has every prestige star there is.", { name: stored.name }));
    const xp = (await rt.economy.get(user.id, PET_XP)).balance;
    if (levelOf(xp) < config.prestigeLevel) {
      return ME(rt.t("**{name}** needs level {level} to prestige (it is level {now}).", { name: stored.name, level: config.prestigeLevel, now: levelOf(xp) }));
    }
    const p: Pet = { ...decayed(stored, nowSec(rt), config), stars: stars + 1 };
    await savePet(rt, user.id, p);
    // Back to the start of level 1.
    await rt.economy.add(user.id, PET_XP, xpFor(1) - xp);
    const lines = [`🌟 ${rt.t("**{name}** earned prestige star {stars}! Back to level 1, with +{percent}% XP for good.", { name: p.name, stars: stars + 1, percent: (stars + 1) * config.prestigeXpPercent })}`];
    if (config.prestigeCoins > 0) {
      await rt.economy.add(user.id, COINS, config.prestigeCoins);
      lines.push(`+${config.symbol} ${number(config.prestigeCoins)}`);
    }
    rt.emit("dc:pet:prestige", { guildId: rt.guildId, userId: user.id, stars: stars + 1 });
    return { ...(await statusEmbed(user.id, p, config, rt)), content: clip(lines.join(" ")) };
  });
  return done ?? ME(rt.t("Busy: try again in a moment."));
}

export const petsModule = defineDcModule({
  id: ID,
  name: "Pets",
  description: "A pet for each member (Tatsugotchi): adopt or hatch one from a capsule, feed, play, walk; its bars fall with time, it levels up and can prestige for stars.",
  config: PetsConfig,
  intents: 0,
  events: [],
  commands: (config) => [
    {
      name: "pet",
      description: "Your pet",
      type: 1,
      options: [
        {
          name: "adopt",
          description: "Adopt a pet",
          type: 1,
          options: [
            { name: "species", description: "Which one", type: 3, required: true, choices: config.species.map((s) => ({ name: clip(s.name, 100), value: s.id })) },
            { name: "name", description: "Its name", type: 3, max_length: 32 },
          ],
        },
        { name: "feed", description: "Feed your pet", type: 1 },
        { name: "play", description: "Play with your pet", type: 1 },
        { name: "walk", description: "Take your pet for a walk", type: 1 },
        { name: "status", description: "How a pet is doing", type: 1, options: [{ name: "member", description: "Someone else's", type: 6 }] },
        { name: "rename", description: "Give your pet a new name", type: 1, options: [{ name: "name", description: "The new name", type: 3, required: true, max_length: 32 }] },
        { name: "release", description: "Let your pet go", type: 1 },
        { name: "capsule", description: "Open a pet capsule: a random species, from common to legendary", type: 1 },
        { name: "prestige", description: "Start your pet again at level 1 for a star and a bonus", type: 1 },
      ],
    },
  ],
  plan: (target) => (target.kind === "command" ? { reply: true, ephemeral: target.subcommand === "release" } : {}),

  async onCommand(invocation, config, rt) {
    const user = rt.user;
    if (invocation.name !== "pet" || !user) return null;
    const sub = invocation.subcommand;
    if (sub === "feed" || sub === "play" || sub === "walk") return act(sub, config, rt);
    if (sub === "status") {
      const who = idOf(invocation.options.member) ?? user.id;
      const p = await readPet(rt, who);
      if (!p) return ME(who === user.id ? rt.t("You have no pet. Adopt one with /pet adopt.") : rt.t("<@{who}> has no pet.", { who }));
      return statusEmbed(who, decayed(p, nowSec(rt), config), config, rt);
    }
    if (sub === "capsule") return openCapsule(config, rt);
    if (sub === "prestige") return prestige(config, rt);
    if (sub === "release") {
      const p = await readPet(rt, user.id);
      if (!p) return ME(rt.t("You have no pet. Adopt one with /pet adopt."));
      return {
        content: rt.t("Release **{name}**? This cannot be undone.", { name: p.name }),
        components: [{ type: 1, components: [{ type: 2, style: 4, label: rt.t("Release"), custom_id: customId(ID, `release-${user.id}`) }] }],
        ephemeral: true,
      };
    }
    const done = await withLock(rt, user.id, async (): Promise<Reply> => {
      const p = await readPet(rt, user.id);
      if (sub === "rename") {
        if (!p) return ME(rt.t("You have no pet. Adopt one with /pet adopt."));
        const name = plainName(String(invocation.options.name ?? ""));
        if (!name) return ME(rt.t("Give it a name."));
        await savePet(rt, user.id, { ...p, name });
        return ME(rt.t("Your pet is now called **{name}**.", { name }));
      }
      // adopt
      if (p) return ME(rt.t("You already have **{name}**.", { name: p.name }));
      const species = config.species.find((s) => s.id === invocation.options.species);
      if (!species) return ME(rt.t("There is no such species here."));
      if (config.adoptCost > 0 && (await rt.economy.take(user.id, COINS, config.adoptCost)) === null) {
        return ME(rt.t("Adopting costs {symbol} {amount}.", { symbol: config.symbol, amount: number(config.adoptCost) }));
      }
      const now = nowSec(rt);
      const pet: Pet = { species: species.id, name: plainName(String(invocation.options.name ?? "")) || species.name, adopted: now, food: 80, happiness: 80, energy: 80, at: now, last: {} };
      await savePet(rt, user.id, pet);
      const xp = (await rt.economy.get(user.id, PET_XP)).balance;
      if (xp > 0) await rt.economy.add(user.id, PET_XP, -xp);
      rt.emit("dc:pet:adopted", { guildId: rt.guildId, userId: user.id, species: species.id });
      return { ...(await statusEmbed(user.id, pet, config, rt)), content: rt.t("Welcome home, **{name}**!", { name: pet.name }) };
    });
    return done ?? ME(rt.t("Busy: try again in a moment."));
  },

  async onComponent(use, _config, rt) {
    const m = /^release-(\d{15,20})$/.exec(use.id);
    if (!m || !rt.user) return null;
    if (rt.user.id !== m[1]) return ME(rt.t("This is not your pet."));
    const done = await withLock(rt, m[1], async (): Promise<Reply> => {
      const p = await readPet(rt, m[1]);
      if (!p) return ME(rt.t("You have no pet. Adopt one with /pet adopt."));
      await savePet(rt, m[1], null);
      const xp = (await rt.economy.get(m[1], PET_XP)).balance;
      if (xp > 0) await rt.economy.add(m[1], PET_XP, -xp);
      return { content: rt.t("**{name}** went off to a new adventure. Goodbye!", { name: p.name }), components: [], update: true };
    });
    return done ?? ME(rt.t("Busy: try again in a moment."));
  },
});

registerDcModule(petsModule as unknown as DcModule);
