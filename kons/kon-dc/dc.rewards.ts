/**
 * kon-dc — built-in modules for rewards and interactivity
 * ============================================================================
 *
 *   economy             coins: /balance /daily (streaks) /work /pay /shop (a select to buy) /buy
 *                       /inventory /leaderboard, and /economy give|take for the staff
 *   leveling            XP for chatting, reacting and voice, level-up messages, role rewards per level,
 *                       coins per level, XP multipliers by role and by channel, channels that give
 *                       none; /rank (with members' own card colours) and /levels (all time, this week,
 *                       this month, and a winners post); /levels-import from MEE6; /xp and
 *                       /xp-reset; an XP reset when a member leaves
 *   giveaways           /giveaway start|end|reroll: an Enter button with a live count, a timer, fair
 *                       random winners, entry requirements (a role, account age, messages, roles
 *                       that may not enter) and coins for the winners
 *   role-menus          panels of buttons or a select that give and take roles (toggle or one-of)
 *   reminders           /remind: a DM (or a message here) after a while
 *   scheduled-messages  messages posted every N minutes or at a time of day
 *   suggestions         /suggest: a card with 👍 👎 and a thread to discuss it; /suggestion
 *                       approve|deny|consider|implemented for the staff
 *   polls               /poll: Discord's own poll
 *
 * Coins and XP live in the server's shared economy (`rt.economy`): the currency `coins` the
 * Economy module shows is the one blueprints give with `wallet_add`, and `xp` is the one Levels
 * counts. Each module reads only its own state (`rt.kv`, `rt.lists`).
 */

import { randomInt, randomUUID } from "node:crypto";

import { z } from "@kitsuden/kon-sdk/zod";

import { INTENTS, LocalId, Snowflake, WEEKDAYS, type Choice, type Schedule } from "./dc.contract";
import {
  baseVars,
  cardImageRefusal,
  clip,
  customId,
  defineDcModule,
  duration,
  hasPermissions,
  levelOf,
  xpFor,
  messageOf,
  permissionBits,
  registerDcModule,
  render,
  type DcModule,
  type ModuleRuntime,
  type Reply,
} from "./dc.modules";
import { fetchJson, type TextFetcher } from "./dc.http";
import { CARD_BACKDROP_NAMES, CARD_BACKDROPS, cardStyleOf, cardStyleSettings, cardThemeOf, isAvatarShape, isBackdrop, type CardStyleInput } from "./dc.cards";
import type { MessagePayload } from "./dc.rest";

// ── Shared helpers ──────────────────────────────────────────────────────────────────────────────

const ME = (text: string): Reply => ({ content: clip(text), ephemeral: true });
const number = (n: number) => new Intl.NumberFormat("en-US").format(n);
const BLURPLE = 0x5865f2;
const GOLD = 0xf1c40f;
const GREEN = 0x57f287;

/** A user option's id (Discord sends the id as the value). */
const idOf = (v: unknown) => (typeof v === "string" && /^\d{15,20}$/.test(v) ? v : null);

const ItemIdSchema = z.string().regex(/^[a-z0-9_-]{1,64}$/, "Lowercase letters, digits, _ and - (up to 64)");
const Emoji = z.string().min(1).max(64);

const MANAGE_GUILD = permissionBits(["manage_guild"]);

const dayOf = (d: Date) => Math.floor(d.getTime() / 86_400_000);

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "A colour as #rrggbb");
/** Card colours a module lets the server choose. */
const cardSettings = {
  cardAccent: Hex.optional().meta({ title: "Card accent colour", description: "#rrggbb: the bar, the highlights" }),
  cardBackground: Hex.optional().meta({ title: "Card background colour", description: "#rrggbb" }),
};
const themeOf = (c: { cardAccent?: string; cardBackground?: string }) => ({ accent: c.cardAccent, background: c.cardBackground });

// ── Economy ─────────────────────────────────────────────────────────────────────────────────────

const ShopItem = z
  .object({
    id: ItemIdSchema.meta({ title: "Item id", description: "Lowercase, e.g. vip-pass; what inventories count" }),
    name: z.string().min(1).max(80).meta({ title: "Name" }),
    price: z.number().int().min(0).max(1_000_000_000).meta({ title: "Price" }),
    description: z.string().max(100).optional().meta({ title: "Description" }),
    emoji: Emoji.optional().meta({ title: "Emoji" }),
    roleId: Snowflake.optional().meta({ title: "Role it gives", description: "Optional; the bot's role must be above it" }),
    stock: z.number().int().min(1).max(1_000_000).optional().meta({ title: "Stock", description: "How many can be sold; empty = unlimited" }),
    oncePerMember: z.boolean().default(false).meta({ title: "One per member" }),
  })
  .strict();

const EconomyConfig = z
  .object({
    currencyName: z.string().min(1).max(32).default("coins").meta({ title: "Currency name", description: "What members read: coins, gems, tickets…" }),
    symbol: Emoji.default("🪙").meta({ title: "Symbol" }),
    dailyAmount: z.number().int().min(0).max(1_000_000).default(100).meta({ title: "Daily amount", description: "What /daily gives; 0 switches /daily off" }),
    streakBonus: z.number().int().min(0).max(1_000_000).default(10).meta({ title: "Streak bonus", description: "Extra per day in a row" }),
    streakMax: z.number().int().min(1).max(365).default(7).meta({ title: "Longest streak counted (days)" }),
    workMin: z.number().int().min(0).max(1_000_000).default(10).meta({ title: "Work: least" }),
    workMax: z.number().int().min(0).max(1_000_000).default(50).meta({ title: "Work: most", description: "0 switches /work off" }),
    workCooldownMinutes: z.number().int().min(1).max(10_080).default(60).meta({ title: "Work cooldown (minutes)" }),
    workMessages: z
      .array(z.string().min(1).max(200))
      .max(20)
      .default(["You streamed for a while and earned {{amount}}.", "You coached a newcomer: +{{amount}}.", "You won a casual bracket: +{{amount}}."])
      .meta({ title: "Work messages", description: "{{amount}} is what they earned" }),
    transfers: z.boolean().default(true).meta({ title: "Members can /pay each other" }),
    shop: z.array(ShopItem).max(25).default([]).meta({ title: "Shop", description: "What /shop sells" }),
    ...cardSettings,
  })
  .strict();
type EconomyConfig = z.output<typeof EconomyConfig>;

const COINS = "coins";

/** Takes a slot (a day, a cooldown) once: false when another request got there first. */
async function claim(rt: ModuleRuntime, key: string, expected: unknown, next: string | number): Promise<boolean> {
  if (!rt.kv.swap) {
    await rt.kv.set(key, next);
    return true;
  }
  return rt.kv.swap(key, expected, next);
}

async function buy(item: z.output<typeof ShopItem>, config: EconomyConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  if (item.oncePerMember && (await rt.economy.items(user.id)).some((i) => i.item === item.id)) {
    return ME(rt.t("You already have **{item}**.", { item: item.name }));
  }
  // The unit is reserved BEFORE the coins move: counting after the sale let two buyers racing for
  // the last one both pay and both get it.
  if (item.stock !== undefined) {
    const sold = await rt.kv.incr(`sold:${item.id}`, 1);
    if (sold > item.stock) {
      await rt.kv.incr(`sold:${item.id}`, -1);
      return ME(rt.t("**{item}** is sold out.", { item: item.name }));
    }
  }
  const left = await rt.economy.take(user.id, COINS, item.price);
  if (left === null) {
    if (item.stock !== undefined) await rt.kv.incr(`sold:${item.id}`, -1);
    const { balance } = await rt.economy.get(user.id, COINS);
    return ME(rt.t("**{item}** costs {symbol} {price}; you have {balance}.", { item: item.name, symbol: config.symbol, price: number(item.price), balance: number(balance) }));
  }
  await rt.economy.addItem(user.id, item.id, 1);
  if (item.roleId) {
    try {
      await rt.rest.addRole(rt.guildId, user.id, item.roleId);
    } catch (err) {
      rt.logger.warn("Economy: the shop could not give a role", { item: item.id, message: messageOf(err) });
    }
  }
  return ME(rt.t("You bought **{item}** for {symbol} {price}. {symbol} {left} left.", { item: item.name, symbol: config.symbol, price: number(item.price), left: number(left) }));
}

function shopMessage(config: EconomyConfig, rt: Pick<ModuleRuntime, "t">): MessagePayload {
  const lines = config.shop.map((i) => `${i.emoji ?? "•"} **${i.name}** — ${config.symbol} ${number(i.price)}${i.description ? `\n   ${i.description}` : ""}`);
  return {
    embeds: [{ title: `🛒 ${rt.t("Shop")}`, description: clip(lines.join("\n") || rt.t("Nothing for sale yet."), 4000), color: GOLD }],
    components: config.shop.length
      ? [
          {
            type: 1,
            components: [
              {
                type: 3,
                custom_id: customId("economy", "buy"),
                placeholder: rt.t("Buy something"),
                options: config.shop.map((i) => ({
                  label: clip(`${i.name} — ${number(i.price)}`, 100),
                  value: i.id,
                  ...(i.description ? { description: clip(i.description, 100) } : {}),
                  ...(i.emoji ? { emoji: { name: i.emoji } } : {}),
                })),
              },
            ],
          },
        ]
      : [],
  };
}

export const economyModule = defineDcModule({
  id: "economy",
  name: "Economy",
  description: "Coins with /daily (streaks), /work, /pay, a /shop that sells items and roles, /inventory and a /leaderboard.",
  config: EconomyConfig,
  intents: 0,
  events: [],
  commands: (config) => [
    { name: "balance", description: `Your ${config.currencyName}`, type: 1, options: [{ name: "member", description: "Someone else", type: 6 }] },
    ...(config.dailyAmount > 0 ? [{ name: "daily", description: `Collect your daily ${config.currencyName}`, type: 1 as const }] : []),
    ...(config.workMax > 0 ? [{ name: "work", description: `Work for ${config.currencyName}`, type: 1 as const }] : []),
    ...(config.transfers
      ? [
          {
            name: "pay",
            description: `Give ${config.currencyName} to a member`,
            type: 1 as const,
            options: [
              { name: "member", description: "Who", type: 6, required: true },
              { name: "amount", description: "How many", type: 4, required: true, min_value: 1 },
            ],
          },
        ]
      : []),
    { name: "shop", description: "What you can buy", type: 1 },
    {
      name: "buy",
      description: "Buy from the shop",
      type: 1,
      options: [{ name: "item", description: "What", type: 3, required: true, autocomplete: true }],
    },
    { name: "inventory", description: "What you own", type: 1, options: [{ name: "member", description: "Someone else", type: 6 }] },
    { name: "leaderboard", description: `Who has the most ${config.currencyName}`, type: 1 },
    {
      name: "economy",
      description: "Staff: give or take coins",
      type: 1,
      default_member_permissions: MANAGE_GUILD,
      options: ["give", "take"].map((name) => ({
        name,
        description: `${name === "give" ? "Give" : "Take"} ${config.currencyName}`,
        type: 1,
        options: [
          { name: "member", description: "Who", type: 6, required: true },
          { name: "amount", description: "How many", type: 4, required: true, min_value: 1 },
        ],
      })),
    },
  ],
  plan: (target) => ({ reply: true, ephemeral: target.kind !== "command" || !["leaderboard", "shop", "pay"].includes(target.name) }),

  async onAutocomplete(request, config) {
    const typed = request.focused.toLowerCase();
    return config.shop
      .filter((i) => i.name.toLowerCase().includes(typed) || i.id.includes(typed))
      .slice(0, 25)
      .map((i): Choice => ({ name: clip(`${i.name} — ${number(i.price)}`, 100), value: i.id }));
  },

  async onComponent(use, config, rt) {
    if (use.id !== "buy" || !rt.user) return null;
    const item = config.shop.find((i) => i.id === use.values[0]);
    return item ? buy(item, config, rt) : ME(rt.t("That item is not sold any more."));
  },

  async onCommand(invocation, config, rt) {
    const user = rt.user;
    if (!user) return null;
    const sym = config.symbol;
    switch (invocation.name) {
      case "balance": {
        const who = idOf(invocation.options.member) ?? user.id;
        const { balance, rank } = await rt.economy.get(who, COINS);
        const text = rt.t("<@{who}> has {symbol} **{balance}** {currency} (#{rank} in the server).", { who, symbol: sym, balance: number(balance), currency: config.currencyName, rank });
        const streak = Number((await rt.kv.get(`streak:${who}`)) ?? 0);
        const items = (await rt.economy.items(who)).reduce((n, i) => n + i.quantity, 0);
        const lines = [streak > 1 ? rt.t("{n}-day streak", { n: streak }) : "", items ? rt.t(items === 1 ? "{n} item" : "{n} items", { n: number(items) }) : ""].filter(Boolean);
        const card = await rt.cards.wallet({ user: who, currencyName: config.currencyName, balance, rank, lines, theme: themeOf(config) });
        return card ? { content: text, files: [card], ephemeral: true } : ME(text);
      }
      case "daily": {
        const today = dayOf(rt.now());
        const lastRaw = await rt.kv.get(`daily:${user.id}`);
        const last = Number(lastRaw ?? -1);
        if (last === today) {
          const next = (today + 1) * 86_400;
          return ME(rt.t("You already collected today. Come back <t:{next}:R>.", { next }));
        }
        const streak = last === today - 1 ? Number((await rt.kv.get(`streak:${user.id}`)) ?? 0) + 1 : 1;
        // The day is claimed atomically: two /daily at once pay once.
        if (!(await claim(rt, `daily:${user.id}`, lastRaw, today))) {
          return ME(rt.t("You already collected today. Come back <t:{next}:R>.", { next: (today + 1) * 86_400 }));
        }
        await rt.kv.set(`streak:${user.id}`, streak);
        const amount = config.dailyAmount + config.streakBonus * (Math.min(streak, config.streakMax) - 1);
        const balance = await rt.economy.add(user.id, COINS, amount);
        const fire = streak > 1 ? ` 🔥 ${rt.t("{n}-day streak!", { n: streak })}` : "";
        return ME(`+${sym} **${number(amount)}**${fire} ${rt.t("You have {symbol} {balance}.", { symbol: sym, balance: number(balance) })}`);
      }
      case "work": {
        const key = `work:${user.id}`;
        const lastRaw = await rt.kv.get(key);
        const last = Number(lastRaw ?? 0);
        const now = Math.floor(rt.now().getTime() / 1000);
        const wait = config.workCooldownMinutes * 60 - (now - last);
        if (wait > 0) return ME(rt.t("You are tired. Work again in {time}.", { time: duration(wait) }));
        if (!(await claim(rt, key, lastRaw, now))) return ME(rt.t("You are tired. Work again in {time}.", { time: duration(config.workCooldownMinutes * 60) }));
        const amount = randomInt(Math.min(config.workMin, config.workMax), Math.max(config.workMin, config.workMax) + 1);
        const balance = await rt.economy.add(user.id, COINS, amount);
        const line = config.workMessages[randomInt(0, Math.max(1, config.workMessages.length))] ?? "+{{amount}}";
        return ME(`${render(line, { amount: `${sym} ${number(amount)}` })} ${rt.t("You have {symbol} {balance}.", { symbol: sym, balance: number(balance) })}`);
      }
      case "pay": {
        const to = idOf(invocation.options.member);
        const amount = Math.trunc(Number(invocation.options.amount));
        if (!to || to === user.id) return ME(rt.t("Pick another member."));
        if (!Number.isFinite(amount) || amount < 1) return ME(rt.t("Pay at least 1."));
        const left = await rt.economy.take(user.id, COINS, amount);
        if (left === null) return ME(rt.t("You do not have {symbol} {amount}.", { symbol: sym, amount: number(amount) }));
        await rt.economy.add(to, COINS, amount);
        return { content: rt.t("{name} paid <@{to}> {symbol} **{amount}**.", { name: user.name, to, symbol: sym, amount: number(amount) }) };
      }
      case "shop":
        return { ...shopMessage(config, rt) };
      case "buy": {
        const want = String(invocation.options.item ?? "").toLowerCase();
        const item = config.shop.find((i) => i.id === want || i.name.toLowerCase() === want);
        return item ? buy(item, config, rt) : ME(rt.t("There is no such item in the shop."));
      }
      case "inventory": {
        const who = idOf(invocation.options.member) ?? user.id;
        const items = await rt.economy.items(who);
        const name = (id: string) => config.shop.find((i) => i.id === id)?.name ?? id;
        const lines = items.map((i) => `• ${name(i.item)} × ${number(i.quantity)}`);
        return { embeds: [{ title: `🎒 ${rt.t("Inventory")}`, description: `<@${who}>\n${lines.join("\n") || rt.t("Nothing yet.")}`, color: BLURPLE }], ephemeral: true };
      }
      case "leaderboard": {
        const rows = await rt.economy.top(COINS, 10);
        const card = await rt.cards.leaderboard({
          title: rt.t("Top {currency}", { currency: config.currencyName }),
          unit: config.currencyName,
          rows: rows.map((r) => ({ user: r.userId, value: r.balance })),
          theme: themeOf(config),
        });
        if (card) return { files: [card] };
        const lines = rows.map((r, n) => `**${n + 1}.** <@${r.userId}> — ${sym} ${number(r.balance)}`);
        return { embeds: [{ title: `🏆 ${rt.t("Top {currency}", { currency: config.currencyName })}`, description: lines.join("\n") || rt.t("Nobody yet."), color: GOLD }] };
      }
      case "economy": {
        if (!hasPermissions(rt.memberPermissions, ["manage_guild"])) return ME(rt.t("Only the staff (Manage Server) can do that."));
        const to = idOf(invocation.options.member);
        const amount = Math.abs(Math.trunc(Number(invocation.options.amount)));
        if (!to || !amount) return ME(rt.t("Pick a member and an amount."));
        const balance = invocation.subcommand === "take" ? await rt.economy.add(to, COINS, -amount) : await rt.economy.add(to, COINS, amount);
        return ME(rt.t("<@{to}> now has {symbol} {balance}.", { to, symbol: sym, balance: number(balance) }));
      }
    }
    return null;
  },
});

// ── Levels ──────────────────────────────────────────────────────────────────────────────────────

export { levelOf, xpFor };

const LevelingConfig = z
  .object({
    xpPerMessage: z.number().int().min(1).max(1000).default(10).meta({ title: "XP per message", description: "Or the least, with a most" }),
    xpPerMessageMax: z.number().int().min(1).max(1000).optional().meta({ title: "XP per message: most", description: "Random between the two" }),
    cooldownSeconds: z.number().int().min(0).max(3600).default(60).meta({ title: "Cooldown (seconds)", description: "Between two messages that give XP" }),
    announceChannelId: Snowflake.optional().meta({ title: "Announce channel id", description: "Where to announce a new level; empty = where they wrote" }),
    announce: z.boolean().default(true).meta({ title: "Announce new levels" }),
    levelUpMessage: z
      .string()
      .min(1)
      .max(500)
      .default("{{user.mention}} reached **level {{level}}**! 🎉")
      .meta({ title: "Level-up message", description: "{{user.mention}}, {{level}}, {{reward}}" }),
    rewards: z
      .array(
        z
          .object({
            level: z.number().int().min(1).max(500).meta({ title: "Level" }),
            roleId: Snowflake.meta({ title: "Role id" }),
          })
          .strict()
      )
      .max(25)
      .default([])
      .meta({ title: "Role rewards", description: "A role at a level" }),
    keepOldRewards: z.boolean().default(true).meta({ title: "Keep lower reward roles", description: "Off: only the highest reached" }),
    coinsPerLevel: z.number().int().min(0).max(1_000_000).default(0).meta({ title: "Coins per level up", description: "Paid into the Economy module's coins" }),
    multipliers: z
      .array(
        z
          .object({
            roleId: Snowflake.meta({ title: "Role id" }),
            multiplier: z.number().min(0).max(10).meta({ title: "Multiplier", description: "2 = double XP; 0 = none" }),
          })
          .strict()
      )
      .max(10)
      .default([])
      .meta({ title: "XP multipliers", description: "Boosters, patrons: the highest applies" }),
    ignoredChannelIds: z.array(Snowflake).max(50).default([]).meta({ title: "Channels with no XP" }),
    voiceXpPerMinute: z.number().int().min(0).max(100).default(0).meta({ title: "XP per minute in voice", description: "0 = none; unmuted, and not alone (see below)" }),
    voiceAlone: z.boolean().default(false).meta({ title: "Voice XP when alone in the channel" }),
    globalXp: z.boolean().default(true).meta({ title: "Also give global XP", description: "The profile's global level, the same in every server" }),
    resetOnLeave: z.boolean().default(false).meta({ title: "Reset a member's XP when they leave", description: "Needs the Server Members intent" }),
    channelMultipliers: z
      .array(
        z
          .object({
            channelId: Snowflake.meta({ title: "Channel id" }),
            multiplier: z.number().min(0).max(10).meta({ title: "Multiplier", description: "2 = double XP; 0 = none" }),
          })
          .strict()
      )
      .max(25)
      .default([])
      .meta({ title: "Channel XP multipliers", description: "Times the member's role multiplier, at most ×10 together" }),
    reactionXp: z.number().int().min(0).max(1000).default(0).meta({ title: "XP per reaction", description: "0 = none; asks for the reactions intent when on" }),
    reactionCooldownSeconds: z.number().int().min(0).max(3600).default(60).meta({ title: "Reaction cooldown (seconds)", description: "Between two reactions of a member that give XP" }),
    reactionXpTo: z
      .enum(["reactor", "author"])
      .default("reactor")
      .meta({ title: "Who gets reaction XP", description: "reactor: who reacted; author: who wrote the message (never for reacting to yourself)" }),
    periodWinnersChannelId: Snowflake.optional().meta({
      title: "Weekly and monthly winners channel id",
      description: "Posts the week's top XP each Monday and the month's on the 1st (UTC); empty = never",
    }),
    memberStyles: z.boolean().default(true).meta({ title: "Members choose their rank card colours", description: "/rank-style; off: the server's card colours for everyone" }),
    ...cardSettings,
    // The server's default rank card look (members may change theirs with /rank-theme).
    ...cardStyleSettings,
  })
  .strict();
type LevelingConfig = z.output<typeof LevelingConfig>;

const XP = "xp";

// ── Weekly and monthly XP ───────────────────────────────────────────────────────────────────────
// Every grant also goes into a currency for its ISO week and one for its month, so a period's
// leaderboard is `economy.top` of that currency. Currency names allow only [a-z0-9_-] (the wallet
// table checks it), hence `xp-w-2026-49` and `xp-m-2026-12`. The module has no time zone, so UTC.

/** ISO 8601 week of a date (UTC) as `2026-49`: weeks start on Monday, week 1 holds the first Thursday. */
export function isoWeekOf(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / 86_400_000 + 1) / 7);
  return `${year}-${String(week).padStart(2, "0")}`;
}

/** The currency that counts XP earned in the week or month `d` falls in. */
export function periodCurrency(period: "week" | "month", d: Date): string {
  return period === "week" ? `xp-w-${isoWeekOf(d)}` : `xp-m-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * The multiplier of one grant. Role multipliers keep their rule (the highest of the member's applies);
 * the channel's then MULTIPLIES it, capped at ×10 together: a booster (×2) in an event channel (×3)
 * gets ×6, and a 0 on either side gives no XP.
 */
export function xpMultiplier(config: Pick<LevelingConfig, "multipliers" | "channelMultipliers">, roles: string[], channelId: string | null): number {
  const boost = config.multipliers.filter((m) => roles.includes(m.roleId)).map((m) => m.multiplier);
  const role = boost.length ? Math.max(...boost) : 1;
  const channel = (channelId ? config.channelMultipliers.find((c) => c.channelId === channelId)?.multiplier : undefined) ?? 1;
  return Math.min(10, role * channel);
}

/** `#abc123` or `abc123` → `#abc123`; anything else null. A fixed pattern, never one built from input. */
const HEX_COLOUR = /^#?([0-9a-fA-F]{6})$/;
export const hexColour = (v: unknown) => {
  const m = typeof v === "string" ? HEX_COLOUR.exec(v.trim()) : null;
  return m ? `#${m[1].toLowerCase()}` : null;
};

interface MemberStyle {
  accent?: string;
  background?: string;
}

/** A member's rank card look from `/rank-theme` (colours stay `/rank-style`'s). */
interface MemberTheme {
  /** A gallery background, or null for the plain colour. */
  backdrop?: string | null;
  overlay?: number;
  avatar?: string;
  /** Whether their own picture is in storage (drawn only while the server's plan allows pictures). */
  image?: boolean;
}

async function memberTheme(rt: ModuleRuntime, userId: string): Promise<MemberTheme> {
  const raw = await rt.kv.get(`theme:${userId}`);
  if (typeof raw !== "string") return {};
  try {
    const t = JSON.parse(raw) as MemberTheme;
    return {
      ...(t.backdrop === null || isBackdrop(t.backdrop) ? { backdrop: t.backdrop } : {}),
      ...(Number.isInteger(t.overlay) && t.overlay! >= 0 && t.overlay! <= 100 ? { overlay: t.overlay } : {}),
      ...(isAvatarShape(t.avatar) ? { avatar: t.avatar } : {}),
      ...(t.image === true ? { image: true } : {}),
    };
  } catch {
    return {};
  }
}

/** The rank card's style: the server's default, then the member's own choices over it. */
function rankStyle(config: LevelingConfig, theme: MemberTheme, userId: string): CardStyleInput | undefined {
  const style: CardStyleInput = {
    ...cardStyleOf(config),
    ...(theme.backdrop !== undefined ? { backdrop: isBackdrop(theme.backdrop) ? theme.backdrop : null } : {}),
    ...(theme.overlay !== undefined ? { overlay: theme.overlay } : {}),
    ...(isAvatarShape(theme.avatar) ? { avatar: theme.avatar } : {}),
    ...(theme.image ? { imageSlot: { card: "rank" as const, userId } } : {}),
  };
  return Object.keys(style).length ? style : undefined;
}

async function memberStyle(rt: ModuleRuntime, userId: string): Promise<MemberStyle> {
  const raw = await rt.kv.get(`style:${userId}`);
  if (typeof raw !== "string") return {};
  try {
    const s = JSON.parse(raw) as MemberStyle;
    return { ...(hexColour(s.accent) ? { accent: hexColour(s.accent)! } : {}), ...(hexColour(s.background) ? { background: hexColour(s.background)! } : {}) };
  } catch {
    return {};
  }
}

/** Members whose XP a reset takes back per scheduled run (pages of `economy.top`, which gives ≤ 100). */
const RESET_PAGE = 100;
const RESET_PAGES_PER_RUN = 5;
/** A reset confirm button works this long. */
const RESET_CONFIRM_SECONDS = 300;

// ── Levels from other bots ──────────────────────────────────────────────────────────────────────

/** One member's XP (or level) from another bot's export. */
export interface ImportedLevel {
  userId: string;
  xp: number;
  /** The other bot's level, when it gave one (the "keep the level" mode uses it). */
  level?: number;
}

/** Members read from MEE6 at most: 10 pages of 1000. */
export const MEE6_MAX_PAGES = 10;
const MEE6_PAGE = 1000;

/**
 * MEE6's leaderboard as JSON. NOT an official API: the endpoint MEE6's own leaderboard page reads,
 * which answers only when the server made its leaderboard public, and may change without notice.
 */
export const mee6LeaderboardUrl = (guildId: string, page: number) =>
  `https://mee6.xyz/api/plugins/levels/leaderboard/${guildId}?page=${page}&limit=${MEE6_PAGE}`;

export class ImportRefused extends Error {}

/** Reads every page of a server's MEE6 leaderboard through the checked fetcher (dc.http.ts). */
export async function readMee6(fetchText: TextFetcher, guildId: string, maxPages = MEE6_MAX_PAGES): Promise<ImportedLevel[]> {
  const rows: ImportedLevel[] = [];
  for (let page = 0; page < maxPages; page++) {
    const { status, data } = await fetchJson(fetchText, mee6LeaderboardUrl(guildId, page));
    if (status === 401 || status === 403 || status === 404) {
      throw new ImportRefused("MEE6's leaderboard for this server is not public: make it public in MEE6's dashboard, then try again.");
    }
    if (status !== 200 || !data || typeof data !== "object") throw new ImportRefused("MEE6 did not answer; try again later.");
    const players = (data as { players?: unknown }).players;
    if (!Array.isArray(players)) throw new ImportRefused("MEE6's answer was not a leaderboard.");
    for (const p of players as Array<{ id?: unknown; xp?: unknown; level?: unknown }>) {
      const userId = typeof p.id === "string" && /^\d{15,20}$/.test(p.id) ? p.id : null;
      const xp = Math.trunc(Number(p.xp));
      if (!userId || !Number.isFinite(xp) || xp < 0) continue;
      const level = Math.trunc(Number(p.level));
      rows.push({ userId, xp: Math.min(xp, 1e12), ...(Number.isFinite(level) && level >= 0 ? { level: Math.min(level, 10_000) } : {}) });
    }
    if (players.length < MEE6_PAGE) break;
  }
  return rows;
}

/** The XP a row stands for: its own XP, or (`keep: "level"`) what reaches its level here. */
export const importedXp = (row: ImportedLevel, keep: "xp" | "level") => (keep === "level" && row.level !== undefined ? xpFor(row.level) : row.xp);

/**
 * Sets members' XP from another bot's figures: the higher of the two, or the imported one with
 * `overwrite`. Gives how many members changed. Level roles follow at their next XP.
 */
export async function applyLevels(rt: Pick<ModuleRuntime, "economy">, rows: ImportedLevel[], opts: { overwrite: boolean; keep: "xp" | "level" }): Promise<number> {
  let changed = 0;
  for (const row of rows) {
    const target = importedXp(row, opts.keep);
    const { balance } = await rt.economy.get(row.userId, XP);
    const next = opts.overwrite ? target : Math.max(balance, target);
    if (next === balance) continue;
    await rt.economy.add(row.userId, XP, next - balance);
    changed++;
  }
  return changed;
}

async function grantLevelRewards(level: number, previous: number, config: LevelingConfig, userId: string, rt: ModuleRuntime): Promise<string[]> {
  const earned = config.rewards.filter((r) => r.level > previous && r.level <= level);
  const names: string[] = [];
  for (const r of earned) {
    try {
      await rt.rest.addRole(rt.guildId, userId, r.roleId);
      names.push(`<@&${r.roleId}>`);
    } catch (err) {
      rt.logger.warn("Levels: a reward role could not be given", { roleId: r.roleId, message: messageOf(err) });
    }
  }
  if (!config.keepOldRewards && earned.length) {
    const top = Math.max(...earned.map((r) => r.level));
    for (const r of config.rewards.filter((x) => x.level < top)) {
      await rt.rest.removeRole(rt.guildId, userId, r.roleId).catch(() => undefined);
    }
  }
  if (config.coinsPerLevel > 0) await rt.economy.add(userId, COINS, config.coinsPerLevel * (level - previous));
  return names;
}

/** Adds XP and does what a new level brings. Gives the new total and the level reached (if any). */
async function addXp(amount: number, config: LevelingConfig, rt: ModuleRuntime, userId: string, announceIn: string | null) {
  const xp = await rt.economy.add(userId, XP, amount);
  if (config.globalXp && amount > 0) await rt.economy.add(userId, XP, amount, true);
  // The week's and the month's tallies (a staff take comes off them too; they stop at 0).
  if (amount !== 0) {
    const now = rt.now();
    await rt.economy.add(userId, periodCurrency("week", now), amount);
    await rt.economy.add(userId, periodCurrency("month", now), amount);
  }
  const level = levelOf(xp);
  const before = levelOf(xp - amount);
  if (level > before) {
    const rewards = await grantLevelRewards(level, before, config, userId, rt);
    rt.emit("dc:level:up", { guildId: rt.guildId, userId, level, moduleId: "leveling" });
    const channel = config.announceChannelId ?? announceIn;
    if (config.announce && channel) {
      const text = render(config.levelUpMessage, {
        ...baseVars({ ...rt, user: { id: userId, name: rt.user?.id === userId ? rt.user.name : userId } }),
        level,
        reward: rewards.join(" "),
      });
      await rt.rest.sendMessage(channel, clip(text));
    }
  }
  return { xp, level };
}

export const levelingModule = defineDcModule({
  id: "leveling",
  name: "Levels",
  description: "XP for chatting, level-up messages, role rewards per level, coins per level and multipliers; /rank and /levels. Never reads message text.",
  config: LevelingConfig,
  intents: INTENTS.GUILD_MESSAGES | INTENTS.GUILD_VOICE_STATES,
  intentsFor: (config) =>
    INTENTS.GUILD_MESSAGES |
    INTENTS.GUILD_VOICE_STATES |
    (config.resetOnLeave ? INTENTS.GUILD_MEMBERS : 0) |
    (config.reactionXp > 0 ? INTENTS.GUILD_MESSAGE_REACTIONS : 0),
  // MESSAGE_REACTION_ADD is listed always (a module's events do not depend on its settings), but the
  // reactions intent is asked only with reaction XP on, and with it off the event is ignored.
  events: ["MESSAGE_CREATE", "VOICE_STATE_UPDATE", "GUILD_MEMBER_REMOVE", "MESSAGE_REACTION_ADD"],
  schedules: (config) => [
    // Voice XP also arrives while members stay in voice, not only when they leave.
    ...(config.voiceXpPerMinute > 0 ? [{ key: "voice", schedule: { everyMinutes: 10, timezone: "UTC" } }] : []),
    // Daily; it posts on Mondays (the week) and on the 1st (the month).
    ...(config.periodWinnersChannelId ? [{ key: "winners", schedule: { at: "00:05", timezone: "UTC" } }] : []),
  ],
  async onSchedule(key, payload, config, rt) {
    if (key === "winners") return postPeriodWinners(config, rt);
    if (key === "reset-all") return resetAllXp(payload, rt);
    if (key !== "voice" || config.voiceXpPerMinute <= 0) return;
    const sessions = await rt.voice.sessions();
    const perChannel = new Map<string, number>();
    for (const s of sessions) perChannel.set(s.channelId, (perChannel.get(s.channelId) ?? 0) + 1);
    for (const s of sessions) {
      const minutes = await rt.voice.claimMinutes(s.userId);
      if (!minutes || s.muted || (!config.voiceAlone && (perChannel.get(s.channelId) ?? 0) < 2)) continue;
      if (config.ignoredChannelIds.includes(s.channelId)) continue;
      // Voice has no roles to read: only the channel's multiplier applies, as before none did.
      const multiplier = xpMultiplier({ multipliers: [], channelMultipliers: config.channelMultipliers }, [], s.channelId);
      const amount = Math.round(minutes * config.voiceXpPerMinute * multiplier);
      if (amount > 0) await addXp(amount, config, rt, s.userId, null);
    }
  },
  commands: (config) => [
    // `/rank [member]` keeps its shape: colours are their own command, so turning member styles on or
    // off never changes the command members already use.
    { name: "rank", description: "Your level and XP in this server", type: 1, options: [{ name: "member", description: "Someone else", type: 6 }] },
    ...(config.memberStyles
      ? [
          {
            name: "rank-style",
            description: "Your rank card's colours",
            type: 1 as const,
            options: [
              { name: "color", description: "Accent colour, #rrggbb", type: 3, max_length: 7, min_length: 6 },
              { name: "background", description: "Background colour, #rrggbb", type: 3, max_length: 7, min_length: 6 },
              { name: "reset", description: "Back to the server's colours", type: 5 },
            ],
          },
          // The look beyond colours is its own command: `/rank-style` keeps its shape.
          {
            name: "rank-theme",
            description: "Your rank card's background and avatar shape",
            type: 1 as const,
            options: [
              {
                name: "background",
                description: "A background from the gallery",
                type: 3,
                choices: [...CARD_BACKDROPS.map((id) => ({ name: CARD_BACKDROP_NAMES[id], value: id })), { name: "Plain colour", value: "plain" }],
              },
              { name: "opacity", description: "How solid the panel over the background is, 0-100", type: 4, min_value: 0, max_value: 100 },
              {
                name: "avatar",
                description: "Your avatar's shape",
                type: 3,
                choices: [
                  { name: "Circle", value: "circle" },
                  { name: "Rounded square", value: "rounded" },
                ],
              },
              { name: "image", description: "Your own background picture: PNG, JPEG or WebP, 1 MB at most (Plus and Pro)", type: 11 },
              { name: "reset", description: "Back to the server's rank card", type: 5 },
            ],
          },
        ]
      : []),
    {
      name: "levels",
      description: "The server's top levels",
      type: 1,
      options: [
        {
          name: "period",
          description: "All time (default), this week or this month",
          type: 3,
          choices: [
            { name: "All time", value: "all" },
            { name: "This week", value: "week" },
            { name: "This month", value: "month" },
          ],
        },
      ],
    },
    {
      name: "xp",
      description: "Staff: give or take a member's XP",
      type: 1,
      default_member_permissions: MANAGE_GUILD,
      options: [
        { name: "member", description: "Who", type: 6, required: true },
        { name: "amount", description: "How much (negative takes)", type: 4, required: true },
      ],
    },
    { name: "xp-reset", description: "Staff: take everyone's XP back to 0 (asks to confirm)", type: 1, default_member_permissions: MANAGE_GUILD },
    {
      name: "levels-import",
      description: "Staff: bring members' XP from another bot",
      type: 1,
      default_member_permissions: MANAGE_GUILD,
      options: [
        { name: "source", description: "Which bot", type: 3, required: true, choices: [{ name: "MEE6", value: "mee6" }] },
        { name: "overwrite", description: "Replace XP members already have here (default: keep the higher)", type: 5 },
        { name: "keep", description: "Keep their XP (default) or their level", type: 3, choices: [{ name: "XP", value: "xp" }, { name: "Level", value: "level" }] },
      ],
    },
  ],
  // The reset's confirm and cancel buttons replace the private prompt they are on.
  plan: (target) => (target.kind === "component" ? { update: true } : { reply: true, ephemeral: !(target.kind === "command" && target.name === "levels") }),
  async onEvent(event, config, rt) {
    if (event.type === "MESSAGE_REACTION_ADD") {
      if (config.reactionXp <= 0 || !rt.user || event.isBot || !event.channelId) return;
      if (config.ignoredChannelIds.includes(event.channelId)) return;
      const reactor = rt.user.id;
      let to = reactor;
      let roles = event.memberRoles ?? [];
      if (config.reactionXpTo === "author") {
        if (!event.messageId) return;
        let message: Awaited<ReturnType<typeof rt.rest.getMessage>>;
        try {
          message = await rt.rest.getMessage(event.channelId, event.messageId);
        } catch (err) {
          rt.logger.info("Levels: the reacted message could not be read", { message: messageOf(err) });
          return;
        }
        // Reacting to yourself, or to a bot, gives nothing.
        if (!message.authorId || message.authorBot || message.authorId === reactor) return;
        to = message.authorId;
        roles = (await rt.rest.getMember(rt.guildId, to).catch(() => null))?.roles ?? [];
      }
      const multiplier = xpMultiplier(config, roles, event.channelId);
      if (multiplier === 0) return;
      // The cooldown is the reactor's in both modes: one member cannot farm XP for another.
      if (!(await cooled(rt, `react:${reactor}`, config.reactionCooldownSeconds))) return;
      const amount = Math.round(config.reactionXp * multiplier);
      if (amount > 0) await addXp(amount, config, rt, to, event.channelId);
      return;
    }
    if (event.type === "GUILD_MEMBER_REMOVE") {
      if (!config.resetOnLeave || !rt.user || event.isBot) return;
      const { balance } = await rt.economy.get(rt.user.id, XP);
      if (balance > 0) await rt.economy.add(rt.user.id, XP, -balance);
      return;
    }
    if (event.type === "VOICE_STATE_UPDATE") {
      // Leaving, moving, muting: the minutes so far are settled under the state they were spent in.
      const v = event.voice;
      if (!v?.from || !rt.user || event.isBot || config.voiceXpPerMinute <= 0) return;
      const was = (await rt.voice.sessions()).find((s) => s.userId === rt.user!.id);
      const minutes = await rt.voice.claimMinutes(rt.user.id);
      const company = (await rt.voice.members(v.from)).length;
      if (!minutes || was?.muted || (!config.voiceAlone && company < 2) || config.ignoredChannelIds.includes(v.from)) return;
      const multiplier = xpMultiplier({ multipliers: [], channelMultipliers: config.channelMultipliers }, [], v.from);
      const amount = Math.round(minutes * config.voiceXpPerMinute * multiplier);
      if (amount > 0) await addXp(amount, config, rt, rt.user.id, null);
      return;
    }
    if (event.type !== "MESSAGE_CREATE" || !rt.user || event.isBot) return;
    if (event.channelId && config.ignoredChannelIds.includes(event.channelId)) return;
    const multiplier = xpMultiplier(config, event.memberRoles ?? [], event.channelId);
    if (multiplier === 0) return;
    if (!(await cooled(rt, `last:${rt.user.id}`, config.cooldownSeconds))) return;
    const max = Math.max(config.xpPerMessage, config.xpPerMessageMax ?? config.xpPerMessage);
    const base = max > config.xpPerMessage ? randomInt(config.xpPerMessage, max + 1) : config.xpPerMessage;
    await addXp(Math.round(base * multiplier), config, rt, rt.user.id, event.channelId);
  },
  async onCommand(invocation, config, rt) {
    if (!rt.user) return null;
    // `/rank style` and `/xp reset-all` are read too: a short-lived shape some test servers synced.
    if (invocation.name === "rank-style" || (invocation.name === "rank" && invocation.subcommand === "style")) {
      if (!config.memberStyles) return ME(rt.t("Rank card colours are set by the server here."));
      const key = `style:${rt.user.id}`;
      if (invocation.options.reset === true) {
        await rt.kv.set(key, "{}");
        return ME(rt.t("Your rank card is back to the server's colours."));
      }
      const accent = invocation.options.color === undefined ? undefined : hexColour(invocation.options.color);
      const background = invocation.options.background === undefined ? undefined : hexColour(invocation.options.background);
      if (accent === null || background === null) return ME(rt.t("Write a colour as #rrggbb, e.g. #ff8800."));
      if (!accent && !background) return ME(rt.t("Give a colour, a background, or reset."));
      const next = { ...(await memberStyle(rt, rt.user.id)), ...(accent ? { accent } : {}), ...(background ? { background } : {}) };
      await rt.kv.set(key, JSON.stringify(next));
      return ME(rt.t("Your rank card now uses {colours}.", { colours: [next.accent, next.background].filter(Boolean).join(" · ") }));
    }
    if (invocation.name === "rank-theme") {
      if (!config.memberStyles) return ME(rt.t("Rank card colours are set by the server here."));
      const key = `theme:${rt.user.id}`;
      const slot = { card: "rank" as const, userId: rt.user.id };
      const o = invocation.options;
      if (o.reset === true) {
        await rt.kv.set(key, "{}");
        await rt.cards.removeImage(slot);
        return ME(rt.t("Your rank card is back to the server's look."));
      }
      const backdrop = o.background === undefined ? undefined : o.background === "plain" ? null : isBackdrop(o.background) ? o.background : false;
      if (backdrop === false) return ME(rt.t("Choose a background from the list."));
      const overlay = o.opacity === undefined ? undefined : Number(o.opacity);
      if (overlay !== undefined && !(Number.isInteger(overlay) && overlay >= 0 && overlay <= 100)) return ME(rt.t("The opacity is a whole number from 0 to 100."));
      const avatar = o.avatar === undefined ? undefined : isAvatarShape(o.avatar) ? o.avatar : false;
      if (avatar === false) return ME(rt.t("Choose circle or rounded for the avatar."));
      const image = typeof o.image === "string" && o.image ? o.image : undefined;
      if (backdrop === undefined && overlay === undefined && avatar === undefined && !image) {
        return ME(rt.t("Choose a background, an opacity, an avatar shape or a picture, or reset."));
      }
      // A picture is checked (plan, download, type, size) before anything is saved: a refusal changes nothing.
      if (image) {
        const saved = await rt.cards.saveImage(slot, image);
        if ("refused" in saved) return ME(cardImageRefusal(rt, saved.refused));
      }
      const next: MemberTheme = { ...(await memberTheme(rt, rt.user.id)) };
      if (backdrop !== undefined) next.backdrop = backdrop;
      if (overlay !== undefined) next.overlay = overlay;
      if (avatar !== undefined) next.avatar = avatar;
      if (image) next.image = true;
      else if (backdrop !== undefined && next.image) {
        // Choosing a gallery background (or the plain colour) replaces their picture.
        delete next.image;
        await rt.cards.removeImage(slot);
      }
      await rt.kv.set(key, JSON.stringify(next));
      return ME(rt.t("Your rank card's look is saved: see it with /rank."));
    }
    if (invocation.name === "rank") {
      const who = idOf(invocation.options.member) ?? rt.user.id;
      const { balance: xp, rank } = await rt.economy.get(who, XP);
      const level = levelOf(xp);
      const from = xpFor(level);
      const to = xpFor(level + 1);
      const bar = "▰".repeat(Math.round(((xp - from) / (to - from)) * 10)).padEnd(10, "▱");
      // The member's own colours, where the server lets members choose, over the server's.
      const style = config.memberStyles ? await memberStyle(rt, who) : {};
      const theme = { ...cardThemeOf(config), ...style };
      // The server's look, and the member's own over it where members may choose (none set: the card as always).
      const look = rankStyle(config, config.memberStyles ? await memberTheme(rt, who) : {}, who);
      const card = await rt.cards.rank({ user: who, level, current: xp - from, needed: to - from, totalXp: xp, rank, theme, ...(look ? { style: look } : {}) });
      if (card) return { content: rt.t("Level {level} · {xp} XP", { level, xp: number(xp) }), files: [card], ephemeral: true };
      return {
        content: rt.t("Level {level} · {xp} XP", { level, xp: number(xp) }),
        embeds: [
          {
            title: rt.t("Level {level}", { level }),
            description: `${rt.t("<@{who}> · #{rank} in the server", { who, rank })}\n${bar} ${rt.t("{have} / {need} XP to level {next}", { have: number(xp - from), need: number(to - from), next: level + 1 })}`,
            color: style.accent ? parseInt(style.accent.slice(1), 16) : BLURPLE,
          },
        ],
        ephemeral: true,
      };
    }
    if (invocation.name === "levels" && (invocation.options.period === "week" || invocation.options.period === "month")) {
      const period = invocation.options.period;
      const rows = await rt.economy.top(periodCurrency(period, rt.now()), 10);
      const title = period === "week" ? rt.t("Levels this week") : rt.t("Levels this month");
      const card = await rt.cards.leaderboard({ title, unit: "XP", rows: rows.map((r) => ({ user: r.userId, value: r.balance })), theme: themeOf(config) });
      if (card) return { files: [card] };
      const lines = rows.map((r, n) => `**${n + 1}.** <@${r.userId}> — ${rt.t("{xp} XP earned", { xp: number(r.balance) })}`);
      return { embeds: [{ title: `🏆 ${title}`, description: lines.join("\n") || rt.t("Nobody yet."), color: BLURPLE }] };
    }
    if (invocation.name === "levels") {
      const rows = await rt.economy.top(XP, 10);
      const card = await rt.cards.leaderboard({
        title: rt.t("Levels"),
        unit: "XP",
        rows: rows.map((r) => ({ user: r.userId, value: r.balance, sub: rt.t("XP · lv {level}", { level: levelOf(r.balance) }) })),
        theme: themeOf(config),
      });
      if (card) return { files: [card] };
      const lines = rows.map((r, n) => `**${n + 1}.** <@${r.userId}> — ${rt.t("level {level} ({xp} XP)", { level: levelOf(r.balance), xp: number(r.balance) })}`);
      return { embeds: [{ title: `🏆 ${rt.t("Levels")}`, description: lines.join("\n") || rt.t("Nobody yet."), color: BLURPLE }] };
    }
    if (invocation.name === "levels-import") {
      const owner = await rt.rest.getGuildOwner(rt.guildId).catch(() => null);
      if (owner !== rt.user.id && !hasPermissions(rt.memberPermissions, ["manage_guild"])) return ME(rt.t("Only the staff (Manage Server) can do that."));
      if (invocation.options.source !== "mee6") return ME(rt.t("I can import from MEE6 here; for other bots, the panel takes a file."));
      if (!(await cooled(rt, "import", 300))) return ME(rt.t("An import ran a moment ago: wait five minutes."));
      let rows: ImportedLevel[];
      try {
        rows = await readMee6(rt.fetchText, rt.guildId);
      } catch (err) {
        if (err instanceof ImportRefused) return ME(rt.t(err.message));
        rt.logger.warn("Levels: MEE6 could not be read", { message: messageOf(err) });
        return ME(rt.t("MEE6 did not answer; try again later."));
      }
      const keep = invocation.options.keep === "level" ? "level" : "xp";
      const changed = await applyLevels(rt, rows, { overwrite: invocation.options.overwrite === true, keep });
      rt.emit("dc:levels:imported", { guildId: rt.guildId, source: "mee6", members: rows.length, changed });
      return ME(rt.t("Imported from MEE6: {members} members read, {changed} changed.", { members: rows.length, changed }));
    }
    if (invocation.name === "xp" || invocation.name === "xp-reset") {
      if (!hasPermissions(rt.memberPermissions, ["manage_guild"])) return ME(rt.t("Only the staff (Manage Server) can do that."));
      if (invocation.name === "xp-reset" || invocation.subcommand === "reset-all") {
        const asked = Math.floor(rt.now().getTime() / 1000);
        return {
          content: rt.t("This takes **every member's XP** in this server back to 0 (this week's and this month's too). Level roles stay. It cannot be undone."),
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 4, label: rt.t("Reset all XP"), custom_id: customId("leveling", `reset-yes-${asked}`) },
                { type: 2, style: 2, label: rt.t("Cancel"), custom_id: customId("leveling", "reset-no") },
              ],
            },
          ],
          ephemeral: true,
        };
      }
      // `/xp member amount` (and `/xp give`, the short-lived subcommand shape).
      const who = idOf(invocation.options.member);
      const amount = Math.trunc(Number(invocation.options.amount));
      if (!who || !amount) return ME(rt.t("Pick a member and an amount."));
      const { xp, level } = await addXp(amount, config, rt, who, rt.channelId);
      return ME(rt.t("<@{who}> has {xp} XP (level {level}).", { who, xp: number(xp), level }));
    }
    return null;
  },
  async onComponent(use, _config, rt) {
    if (!rt.user) return null;
    if (use.id === "reset-no") return { content: rt.t("Nothing was reset."), components: [], update: true };
    const asked = /^reset-yes-(\d{1,12})$/.exec(use.id)?.[1];
    if (!asked) return null;
    // Checked again on the click: the prompt is private, but a button is only a request.
    if (!hasPermissions(rt.memberPermissions, ["manage_guild"])) return { content: rt.t("Only the staff (Manage Server) can do that."), components: [], update: true };
    const now = rt.now();
    if (Math.floor(now.getTime() / 1000) - Number(asked) > RESET_CONFIRM_SECONDS) {
      return { content: rt.t("This confirmation expired: run /xp-reset again."), components: [], update: true };
    }
    if (!(await cooled(rt, "reset-all", 60))) return { content: rt.t("A reset started a moment ago."), components: [], update: true };
    // In batches through the scheduler: a big server's members are taken back page by page.
    await rt.schedule.at(now, { channelId: rt.channelId, startedAt: now.getTime(), done: 0, by: rt.user.id }, "reset-all");
    rt.logger.info("Levels: XP reset of the whole server requested", { by: rt.user.id });
    return { content: rt.t("Resetting everyone's XP. I will say here when it is done."), components: [], update: true };
  },
});

/** One batch of `/xp reset-all`: up to RESET_PAGES_PER_RUN pages, then the next batch is scheduled. */
async function resetAllXp(payload: Record<string, unknown>, rt: ModuleRuntime): Promise<void> {
  const startedAt = Number(payload.startedAt) || rt.now().getTime();
  const at = new Date(startedAt);
  let done = Math.max(0, Math.trunc(Number(payload.done) || 0));
  let pages = 0;
  for (const currency of [XP, periodCurrency("week", at), periodCurrency("month", at)]) {
    for (;;) {
      if (pages >= RESET_PAGES_PER_RUN) {
        await rt.schedule.at(rt.now(), { ...payload, done }, "reset-all");
        return;
      }
      // Balances at 0 leave `top`, so each page is the next members still holding some.
      const rows = await rt.economy.top(currency, RESET_PAGE);
      pages++;
      for (const r of rows) await rt.economy.add(r.userId, currency, -r.balance);
      if (currency === XP) done += rows.length;
      if (rows.length < RESET_PAGE) break;
    }
  }
  rt.emit("dc:levels:reset", { guildId: rt.guildId, moduleId: "leveling", members: done, by: typeof payload.by === "string" ? payload.by : null });
  const channel = typeof payload.channelId === "string" ? payload.channelId : null;
  if (channel) {
    await rt.rest.sendMessage(channel, rt.t("XP reset: {n} members are back to 0.", { n: number(done) })).catch((err) => {
      rt.logger.warn("Levels: the reset notice could not be posted", { message: messageOf(err) });
    });
  }
}

/** Posts the week's top XP on Mondays and the month's on the 1st (UTC), once per period. */
async function postPeriodWinners(config: LevelingConfig, rt: ModuleRuntime): Promise<void> {
  const channel = config.periodWinnersChannelId;
  if (!channel) return;
  const now = rt.now();
  // What just ended: the period yesterday was in.
  const yesterday = new Date(now.getTime() - 86_400_000);
  const due: Array<"week" | "month"> = [];
  if (now.getUTCDay() === 1) due.push("week");
  if (now.getUTCDate() === 1) due.push("month");
  const medals = ["🥇", "🥈", "🥉"];
  for (const period of due) {
    const currency = periodCurrency(period, yesterday);
    if (!(await claim(rt, `winners:${currency}`, undefined, 1))) continue;
    const rows = await rt.economy.top(currency, 3);
    if (!rows.length) continue;
    const title = period === "week" ? rt.t("Most XP last week") : rt.t("Most XP last month");
    const lines = rows.map((r, n) => `${medals[n]} <@${r.userId}> — ${rt.t("{xp} XP earned", { xp: number(r.balance) })}`);
    try {
      await rt.rest.sendMessage(channel, { embeds: [{ title: `🏆 ${title}`, description: clip(lines.join("\n"), 4000), color: GOLD }] });
    } catch (err) {
      rt.logger.warn("Levels: the winners could not be posted", { channelId: channel, message: messageOf(err) });
    }
  }
}

async function cooled(rt: ModuleRuntime, key: string, seconds: number) {
  if (seconds <= 0) return true;
  const now = Math.floor(rt.now().getTime() / 1000);
  const lastRaw = await rt.kv.get(key);
  const last = Number(lastRaw ?? 0);
  if (now - last < seconds) return false;
  return claim(rt, key, lastRaw, now);
}

// ── Giveaways ───────────────────────────────────────────────────────────────────────────────────

interface Giveaway {
  prize: string;
  ends: number;
  winners: number;
  channelId: string;
  messageId: string | null;
  hostId: string;
  roleId: string | null;
  coins: number;
  ended: boolean;
  picked: string[];
  /** Entry requirements, fixed when it starts (absent on giveaways from before them: none). */
  minAccountAgeDays?: number;
  minMessages?: number;
  /** Messages counted over the last N days; 0 or absent = all time. */
  messagesDays?: number;
  /** A role that may not enter, besides the module's blacklist. */
  blockedRoleId?: string | null;
}

const GiveawaysConfig = z
  .object({
    emoji: Emoji.default("🎉").meta({ title: "Emoji" }),
    color: z.number().int().min(0).max(0xffffff).default(0xeb459e).meta({ title: "Color", description: "As a number (0xEB459E = 15418782)" }),
    hostRoleIds: z.array(Snowflake).max(10).default([]).meta({ title: "Host role ids", description: "Who may start giveaways besides the staff (Manage Server)" }),
    minAccountAgeDays: z
      .number()
      .int()
      .min(0)
      .max(3650)
      .default(0)
      .meta({ title: "Default least account age (days)", description: "For giveaways that do not set their own; 0 = any" }),
    minMessages: z
      .number()
      .int()
      .min(0)
      .max(1_000_000)
      .default(0)
      .meta({ title: "Default least messages", description: "Messages in this server, for giveaways that do not set their own; 0 = any" }),
    minMessagesDays: z
      .number()
      .int()
      .min(0)
      .max(365)
      .default(0)
      .meta({ title: "Count messages over the last N days", description: "0 = since the bot started counting" }),
    blacklistRoleIds: z.array(Snowflake).max(25).default([]).meta({ title: "Roles that may never enter", description: "In every giveaway" }),
  })
  .strict();
type GiveawaysConfig = z.output<typeof GiveawaysConfig>;

/** When a Discord account was made, from its id (a snowflake carries its creation time). */
export const accountCreatedAt = (userId: string) => (/^\d{15,20}$/.test(userId) ? Number((BigInt(userId) >> 22n) + 1420070400000n) : 0);

/** Why a member may not enter, or null when they may. */
async function entryRefusal(g: Giveaway, config: GiveawaysConfig, rt: ModuleRuntime, userId: string): Promise<string | null> {
  if (g.roleId && !rt.memberRoles.includes(g.roleId)) return rt.t("Only members with <@&{role}> may enter.", { role: g.roleId });
  const blocked = [...config.blacklistRoleIds, ...(g.blockedRoleId ? [g.blockedRoleId] : [])].find((r) => rt.memberRoles.includes(r));
  if (blocked) return rt.t("Members with <@&{role}> cannot enter this giveaway.", { role: blocked });
  const minAge = g.minAccountAgeDays ?? 0;
  if (minAge > 0) {
    const ageDays = Math.floor((rt.now().getTime() - accountCreatedAt(userId)) / 86_400_000);
    if (ageDays < minAge) return rt.t("Your account must be at least {days} days old to enter; it is {age} days old.", { days: minAge, age: Math.max(0, ageDays) });
  }
  const minMessages = g.minMessages ?? 0;
  if (minMessages > 0) {
    const days = g.messagesDays ?? 0;
    const { messages } = await rt.activity.of(userId, days > 0 ? days : null, "messages");
    if (messages < minMessages) {
      return days > 0
        ? rt.t("You need {n} messages in the last {days} days to enter; you have {have}.", { n: number(minMessages), days, have: number(messages) })
        : rt.t("You need {n} messages in this server to enter; you have {have}.", { n: number(minMessages), have: number(messages) });
    }
  }
  return null;
}

const gaKey = (id: string) => `ga:${id}`;
const gaList = (id: string) => `ga-${id}`;

async function loadGiveaway(rt: ModuleRuntime, id: string): Promise<Giveaway | null> {
  const raw = await rt.kv.get(gaKey(id));
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as Giveaway;
  } catch {
    return null;
  }
}
const saveGiveaway = (rt: ModuleRuntime, id: string, g: Giveaway) => rt.kv.set(gaKey(id), JSON.stringify(g));

async function giveawayMessage(id: string, g: Giveaway, config: GiveawaysConfig, rt: ModuleRuntime): Promise<MessagePayload> {
  const entries = await rt.lists.count(gaList(id));
  const lines = g.ended
    ? [
        rt.t("Ended <t:{at}:R>", { at: Math.floor(g.ends / 1000) }),
        g.picked.length
          ? rt.t(g.picked.length > 1 ? "Winners: {who}" : "Winner: {who}", { who: g.picked.map((u) => `<@${u}>`).join(", ") })
          : rt.t("No valid entries."),
      ]
    : [
        rt.t("Ends <t:{at}:R> (<t:{at}:f>)", { at: Math.floor(g.ends / 1000) }),
        rt.t(g.winners > 1 ? "{n} winners" : "{n} winner", { n: g.winners }),
      ];
  if (g.roleId) lines.push(rt.t("Only for <@&{role}>", { role: g.roleId }));
  if (g.blockedRoleId) lines.push(rt.t("Not for <@&{role}>", { role: g.blockedRoleId }));
  if (g.minAccountAgeDays) lines.push(rt.t("Accounts at least {days} days old", { days: g.minAccountAgeDays }));
  if (g.minMessages) {
    lines.push(
      g.messagesDays
        ? rt.t("At least {n} messages in the last {days} days", { n: number(g.minMessages), days: g.messagesDays })
        : rt.t("At least {n} messages in this server", { n: number(g.minMessages) })
    );
  }
  if (g.coins) lines.push(rt.t("Each winner also gets 🪙 {coins}", { coins: number(g.coins) }));
  lines.push(rt.t("Hosted by <@{host}> · id `{id}`", { host: g.hostId, id }));
  return {
    embeds: [{ title: `${config.emoji} ${clip(g.prize, 240)}`, description: lines.join("\n"), color: g.ended ? 0x99aab5 : config.color, footer: { text: rt.t(entries === 1 ? "{n} entry" : "{n} entries", { n: entries }) } }],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: g.ended ? 2 : 1,
            label: g.ended ? rt.t("Ended") : rt.t("Enter ({n})", { n: entries }),
            emoji: { name: config.emoji },
            custom_id: customId("giveaways", `enter-${id}`),
            disabled: g.ended,
          },
        ],
      },
    ],
  };
}

async function endGiveaway(id: string, config: GiveawaysConfig, rt: ModuleRuntime, reroll = false): Promise<Giveaway | null> {
  const g = await loadGiveaway(rt, id);
  if (!g || (g.ended && !reroll)) return g;
  // Ending claims the giveaway atomically: the timer and /giveaway end firing together draw and pay once.
  if (!reroll && !(await claim(rt, `ga-end:${id}`, undefined, 1))) return g;
  const pool = gaList(id);
  // A reroll draws among those who did not win before.
  if (reroll) for (const w of g.picked) await rt.lists.leave(pool, w);
  g.picked = await rt.lists.pick(pool, g.winners);
  g.ended = true;
  await saveGiveaway(rt, id, g);
  // The coins are paid when the giveaway ends, not again on every reroll.
  if (g.coins && !reroll) for (const w of g.picked) await rt.economy.add(w, COINS, g.coins);
  if (g.messageId) {
    await rt.rest.editMessage(g.channelId, g.messageId, await giveawayMessage(id, g, config, rt)).catch(() => undefined);
  }
  const text = g.picked.length
    ? `${config.emoji} ${rt.t("{who} won **{prize}**!", { who: g.picked.map((u) => `<@${u}>`).join(", "), prize: clip(g.prize, 200) })}${reroll ? ` ${rt.t("(reroll)")}` : ""}`
    : rt.t("Nobody entered **{prize}**.", { prize: clip(g.prize, 200) });
  await rt.rest.sendMessage(g.channelId, text);
  rt.emit("dc:giveaway:ended", { guildId: rt.guildId, moduleId: "giveaways", giveawayId: id, winners: g.picked });
  return g;
}

export const giveawaysModule = defineDcModule({
  id: "giveaways",
  name: "Giveaways",
  description: "/giveaway start|end|reroll: an Enter button with a live count, a timer, fair random winners, a role requirement and coins for the winners.",
  config: GiveawaysConfig,
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "giveaway",
      description: "Run a giveaway",
      type: 1,
      options: [
        {
          name: "start",
          description: "Start one here",
          type: 1,
          options: [
            { name: "prize", description: "What they win", type: 3, required: true, max_length: 200 },
            { name: "minutes", description: "How long it runs", type: 4, required: true, min_value: 1, max_value: 43_200 },
            { name: "winners", description: "How many win (default 1)", type: 4, min_value: 1, max_value: 20 },
            { name: "role", description: "Only members with this role may enter", type: 8 },
            { name: "coins", description: "Coins each winner also gets", type: 4, min_value: 1, max_value: 1_000_000_000 },
            { name: "account_age", description: "Least account age to enter, in days", type: 4, min_value: 0, max_value: 3650 },
            { name: "min_messages", description: "Least messages in this server to enter", type: 4, min_value: 0, max_value: 1_000_000 },
            { name: "messages_days", description: "Count those messages over the last N days", type: 4, min_value: 0, max_value: 365 },
            { name: "exclude_role", description: "Members with this role may not enter", type: 8 },
          ],
        },
        { name: "end", description: "End one now", type: 1, options: [{ name: "id", description: "Its id (in the card)", type: 3, required: true }] },
        { name: "reroll", description: "Draw again", type: 1, options: [{ name: "id", description: "Its id (in the card)", type: 3, required: true }] },
      ],
    },
  ],
  plan: () => ({ reply: true, ephemeral: true }),

  async onCommand(invocation, config, rt) {
    if (invocation.name !== "giveaway" || !rt.user) return null;
    const staff = hasPermissions(rt.memberPermissions, ["manage_guild"]);
    const host = config.hostRoleIds.some((r) => rt.memberRoles.includes(r));
    if (!staff && !host) return ME(rt.t("Only the staff (Manage Server) and giveaway hosts can run giveaways."));
    if (invocation.subcommand === "start") {
      if (!rt.channelId) return ME(rt.t("Run it in a channel."));
      const id = randomUUID().replace(/-/g, "").slice(0, 8);
      const minutes = Math.min(43_200, Math.max(1, Math.trunc(Number(invocation.options.minutes))));
      /** A per-giveaway number, or the module's default when the option was not given. */
      const req = (option: string, fallback: number, max: number) => {
        const v = invocation.options[option];
        return v === undefined ? fallback : Math.min(max, Math.max(0, Math.trunc(Number(v)) || 0));
      };
      const g: Giveaway = {
        minAccountAgeDays: req("account_age", config.minAccountAgeDays, 3650),
        minMessages: req("min_messages", config.minMessages, 1_000_000),
        messagesDays: req("messages_days", config.minMessagesDays, 365),
        blockedRoleId: idOf(invocation.options.exclude_role),
        prize: String(invocation.options.prize ?? "A prize").slice(0, 200),
        ends: rt.now().getTime() + minutes * 60_000,
        winners: Math.min(20, Math.max(1, Math.trunc(Number(invocation.options.winners ?? 1)))),
        channelId: rt.channelId,
        messageId: null,
        hostId: rt.user.id,
        roleId: idOf(invocation.options.role),
        coins: Math.max(0, Math.trunc(Number(invocation.options.coins ?? 0))),
        ended: false,
        picked: [],
      };
      const sent = await rt.rest.sendMessage(g.channelId, await giveawayMessage(id, g, config, rt));
      g.messageId = sent.id;
      await saveGiveaway(rt, id, g);
      await rt.schedule.at(new Date(g.ends), { id }, `end-${id}`);
      return ME(rt.t("Giveaway `{id}` started; it ends <t:{ends}:R>.", { id, ends: Math.floor(g.ends / 1000) }));
    }
    const id = String(invocation.options.id ?? "").trim().toLowerCase();
    if (!(await loadGiveaway(rt, id))) return ME(rt.t("No giveaway with that id."));
    if (invocation.subcommand === "end") {
      await rt.schedule.cancel(`end-${id}`);
      await endGiveaway(id, config, rt);
      return ME(rt.t("Ended."));
    }
    const g = await loadGiveaway(rt, id);
    if (!g?.ended) return ME(rt.t("It has not ended yet."));
    await endGiveaway(id, config, rt, true);
    return ME(rt.t("Rerolled."));
  },

  async onComponent(use, config, rt) {
    const id = /^enter-([a-z0-9]{1,16})$/.exec(use.id)?.[1];
    if (!id || !rt.user) return null;
    const g = await loadGiveaway(rt, id);
    if (!g || g.ended) return ME(rt.t("This giveaway has ended."));
    const list = gaList(id);
    // Leaving is always allowed; the requirements are checked on the way in.
    if (await rt.lists.leave(list, rt.user.id)) {
      if (g.messageId) await rt.rest.editMessage(g.channelId, g.messageId, await giveawayMessage(id, g, config, rt)).catch(() => undefined);
      return ME(rt.t("You left the giveaway."));
    }
    const refused = await entryRefusal(g, config, rt, rt.user.id);
    if (refused) return ME(refused);
    // A host who wins their own coins would be paying themselves.
    if (g.coins && g.hostId === rt.user.id) return ME(rt.t("You started this giveaway."));
    // Two clicks at once: the second finds them in already, and they stay in.
    await rt.lists.join(list, rt.user.id);
    if (g.messageId) await rt.rest.editMessage(g.channelId, g.messageId, await giveawayMessage(id, g, config, rt)).catch(() => undefined);
    return ME(rt.t("You are in! {emoji} Good luck.", { emoji: config.emoji }));
  },

  async onSchedule(key, payload, config, rt) {
    const id = typeof payload.id === "string" ? payload.id : key.replace(/^end-/, "");
    await endGiveaway(id, config, rt);
  },
});

// ── Role menus ──────────────────────────────────────────────────────────────────────────────────

const RoleMenu = z
  .object({
    id: z.string().regex(/^[a-z0-9_]{1,20}$/, "Lowercase letters, digits and _ (up to 20)").meta({ title: "Menu id" }),
    title: z.string().min(1).max(256).meta({ title: "Title" }),
    description: z.string().max(2000).optional().meta({ title: "Description" }),
    style: z.enum(["buttons", "select"]).default("buttons").meta({ title: "Style" }),
    mode: z.enum(["toggle", "one"]).default("toggle").meta({ title: "Mode", description: "toggle: any number; one: picking one removes the others" }),
    requiredRoleId: Snowflake.optional().meta({ title: "Required role id", description: "Only members with it may use the menu" }),
    roles: z
      .array(
        z
          .object({
            roleId: Snowflake.meta({ title: "Role id" }),
            label: z.string().min(1).max(80).meta({ title: "Label" }),
            emoji: Emoji.optional().meta({ title: "Emoji" }),
            description: z.string().max(100).optional().meta({ title: "Description" }),
          })
          .strict()
      )
      .min(1)
      .max(25)
      .meta({ title: "Roles" }),
  })
  .strict();
type RoleMenu = z.output<typeof RoleMenu>;

const RoleMenusConfig = z
  .object({
    menus: z
      .array(RoleMenu)
      .min(1)
      .max(10)
      .refine((m) => new Set(m.map((x) => x.id)).size === m.length, { message: "Two menus with the same id" })
      .meta({ title: "Menus", description: "Each is a panel: post it in a channel from Servers → Panels" }),
  })
  .strict();

function roleMenuMessage(menu: RoleMenu): MessagePayload {
  const lines = menu.roles.map((r) => `${r.emoji ?? "•"} <@&${r.roleId}>${r.description ? ` — ${r.description}` : ""}`);
  const components: Array<Record<string, unknown>> = [];
  if (menu.style === "select") {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: customId("role-menus", `s-${menu.id}`),
          placeholder: menu.mode === "one" ? "Pick one" : "Pick your roles",
          min_values: 0,
          max_values: menu.mode === "one" ? 1 : menu.roles.length,
          options: menu.roles.map((r, n) => ({
            label: r.label,
            value: String(n),
            ...(r.description ? { description: r.description } : {}),
            ...(r.emoji ? { emoji: { name: r.emoji } } : {}),
          })),
        },
      ],
    });
  } else {
    for (let i = 0; i < menu.roles.length; i += 5) {
      components.push({
        type: 1,
        components: menu.roles.slice(i, i + 5).map((r, n) => ({
          type: 2,
          style: 2,
          label: r.label,
          custom_id: customId("role-menus", `b-${menu.id}-${i + n}`),
          ...(r.emoji ? { emoji: { name: r.emoji } } : {}),
        })),
      });
    }
  }
  return { embeds: [{ title: menu.title, description: clip([menu.description, lines.join("\n")].filter(Boolean).join("\n\n"), 4000), color: BLURPLE }], components };
}

export const roleMenusModule = defineDcModule({
  id: "role-menus",
  name: "Role menus",
  description: "Panels of buttons or a select that give and take roles: pronouns, games, regions, pings. The bot's role must be above them.",
  config: RoleMenusConfig,
  intents: 0,
  events: [],
  panelIds: [],
  panelsOf: (config) => config.menus.map((m) => m.id),
  commands: () => [
    {
      name: "rolemenu",
      description: "Staff: post a role menu here",
      type: 1,
      default_member_permissions: permissionBits(["manage_roles"]),
      options: [{ name: "post", description: "Post a menu in this channel", type: 1, options: [{ name: "menu", description: "Which", type: 3, required: true, autocomplete: true }] }],
    },
  ],
  plan: () => ({ reply: true, ephemeral: true }),
  async renderPanel(panelId, config) {
    const menu = config.menus.find((m) => m.id === panelId);
    return menu ? roleMenuMessage(menu) : null;
  },
  async onAutocomplete(request, config) {
    const typed = request.focused.toLowerCase();
    return config.menus.filter((m) => m.id.includes(typed) || m.title.toLowerCase().includes(typed)).map((m) => ({ name: clip(m.title, 100), value: m.id }));
  },
  async onCommand(invocation, config, rt) {
    if (invocation.name !== "rolemenu" || !rt.channelId) return null;
    if (!hasPermissions(rt.memberPermissions, ["manage_roles"])) return ME(rt.t("Only the staff (Manage Roles) can post menus."));
    const menu = config.menus.find((m) => m.id === String(invocation.options.menu ?? ""));
    if (!menu) return ME(rt.t("No menu with that id."));
    await rt.panels.post(menu.id, rt.channelId);
    return ME(rt.t("Posted **{title}**.", { title: menu.title }));
  },
  async onComponent(use, config, rt) {
    if (!rt.user) return null;
    const m = /^(b|s)-([a-z0-9_]{1,20})(?:-(\d{1,2}))?$/.exec(use.id);
    const menu = m && config.menus.find((x) => x.id === m[2]);
    if (!m || !menu) return ME(rt.t("This menu is not active any more."));
    if (menu.requiredRoleId && !rt.memberRoles.includes(menu.requiredRoleId)) return ME(rt.t("This menu is for <@&{role}> only.", { role: menu.requiredRoleId }));
    const have = new Set(rt.memberRoles);
    const menuRoles = menu.roles.map((r) => r.roleId);
    let wanted: Set<string>;
    if (m[1] === "b") {
      const role = menu.roles[Number(m[3])]?.roleId;
      if (!role) return ME(rt.t("This button is not active any more."));
      if (have.has(role)) wanted = new Set(menuRoles.filter((r) => have.has(r) && r !== role));
      else wanted = new Set(menu.mode === "one" ? [role] : [...menuRoles.filter((r) => have.has(r)), role]);
    } else {
      wanted = new Set(use.values.map((v) => menu.roles[Number(v)]?.roleId).filter((r): r is string => !!r));
    }
    const added: string[] = [];
    const removed: string[] = [];
    try {
      for (const r of menuRoles) {
        if (wanted.has(r) && !have.has(r)) {
          await rt.rest.addRole(rt.guildId, rt.user.id, r);
          added.push(`<@&${r}>`);
        } else if (!wanted.has(r) && have.has(r)) {
          await rt.rest.removeRole(rt.guildId, rt.user.id, r);
          removed.push(`<@&${r}>`);
        }
      }
    } catch (err) {
      rt.logger.warn("Role menu: Discord refused a role", { message: messageOf(err) });
      return ME(rt.t("I could not change that role: my role must be above it, with Manage Roles."));
    }
    const parts = [added.length && rt.t("Added {roles}", { roles: added.join(", ") }), removed.length && rt.t("Removed {roles}", { roles: removed.join(", ") })].filter(Boolean);
    return ME(parts.join(" · ") || rt.t("Nothing changed."));
  },
});

// ── Reminders ───────────────────────────────────────────────────────────────────────────────────

export const remindersModule = defineDcModule({
  id: "reminders",
  name: "Reminders",
  description: "/remind: the bot reminds you by DM (or in the channel) after a while.",
  config: z
    .object({
      maxPerMember: z.number().int().min(1).max(50).default(10).meta({ title: "Pending reminders per member" }),
    })
    .strict(),
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "remind",
      description: "Remind me later",
      type: 1,
      options: [
        { name: "what", description: "What to remind you of", type: 3, required: true, max_length: 500 },
        { name: "minutes", description: "In how many minutes", type: 4, required: true, min_value: 1, max_value: 43_200 },
        { name: "here", description: "In this channel instead of a DM", type: 5 },
      ],
    },
  ],
  plan: () => ({ reply: true, ephemeral: true }),
  async onCommand(invocation, config, rt) {
    if (invocation.name !== "remind" || !rt.user) return null;
    const pending = `pending:${rt.user.id}`;
    if (Number((await rt.kv.get(pending)) ?? 0) >= config.maxPerMember) return ME(rt.t("You already have {n} reminders waiting.", { n: config.maxPerMember }));
    const minutes = Math.min(43_200, Math.max(1, Math.trunc(Number(invocation.options.minutes))));
    const when = new Date(rt.now().getTime() + minutes * 60_000);
    await rt.kv.incr(pending, 1);
    await rt.schedule.at(when, {
      userId: rt.user.id,
      what: String(invocation.options.what ?? "").slice(0, 500),
      channelId: invocation.options.here === true ? rt.channelId : null,
    });
    return ME(rt.t("I will remind you <t:{at}:R>.", { at: Math.floor(when.getTime() / 1000) }));
  },
  async onSchedule(_key, payload, _config, rt) {
    const userId = typeof payload.userId === "string" ? payload.userId : null;
    if (!userId) return;
    await rt.kv.incr(`pending:${userId}`, -1);
    const text = clip(`⏰ <@${userId}> ${String(payload.what ?? "")}`);
    if (typeof payload.channelId === "string") {
      await rt.rest.sendMessage(payload.channelId, text);
      return;
    }
    try {
      await rt.rest.sendMessage(await rt.rest.openDm(userId), text);
    } catch (err) {
      rt.logger.info("Reminder not delivered (closed DMs)", { message: messageOf(err) });
    }
  },
});

// ── Scheduled messages ──────────────────────────────────────────────────────────────────────────

const ScheduledMessage = z
  .object({
    id: LocalId.meta({ title: "Id" }),
    channelId: Snowflake.meta({ title: "Channel id" }),
    content: z.string().min(1).max(2000).meta({ title: "Message", description: "{{now.unix|time:D}} and the other placeholders work" }),
    everyMinutes: z.number().int().min(5).max(43_200).optional().meta({ title: "Every N minutes", description: "Or a time of day below" }),
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .optional()
      .meta({ title: "Time of day (HH:MM)" }),
    days: z.array(z.enum(WEEKDAYS)).max(7).optional().meta({ title: "Days", description: "mon … sun; empty = every day" }),
    timezone: z.string().max(64).default("UTC").meta({ title: "Time zone", description: "e.g. America/Lima" }),
  })
  .strict()
  .refine((m) => !!m.everyMinutes !== !!m.at, { message: "Every N minutes, or a time of day: one of the two" });

export const scheduledMessagesModule = defineDcModule({
  id: "scheduled-messages",
  name: "Scheduled messages",
  description: "Posts messages on a schedule: every N minutes, or at a time of day on some weekdays, in your time zone.",
  config: z
    .object({
      messages: z
        .array(ScheduledMessage)
        .min(1)
        .max(25)
        .refine((m) => new Set(m.map((x) => x.id)).size === m.length, { message: "Two messages with the same id" })
        .meta({ title: "Messages" }),
    })
    .strict(),
  intents: 0,
  events: [],
  schedules: (config) =>
    config.messages.map((m) => ({
      key: m.id,
      schedule: (m.everyMinutes ? { everyMinutes: m.everyMinutes, timezone: m.timezone } : { at: m.at, days: m.days?.length ? m.days : undefined, timezone: m.timezone }) as Schedule,
    })),
  async onSchedule(key, _payload, config, rt) {
    const m = config.messages.find((x) => x.id === key);
    if (m) await rt.rest.sendMessage(m.channelId, clip(render(m.content, baseVars(rt))));
  },
});

// ── Suggestions and polls ───────────────────────────────────────────────────────────────────────

const SuggestionsConfig = z
  .object({
    channelId: Snowflake.meta({ title: "Channel id", description: "Where suggestions go" }),
    thread: z.boolean().default(true).meta({ title: "Open a thread on each" }),
    upEmoji: Emoji.default("👍").meta({ title: "Up emoji" }),
    downEmoji: Emoji.default("👎").meta({ title: "Down emoji" }),
    staffRoleIds: z.array(Snowflake).max(10).default([]).meta({ title: "Staff role ids", description: "Who may give verdicts besides the staff (Manage Server)" }),
    dmAuthor: z.boolean().default(false).meta({ title: "Tell the author by DM", description: "When a verdict is given" }),
    approvedChannelId: Snowflake.optional().meta({ title: "Approved channel id", description: "Approved and implemented suggestions are posted here too; empty = not" }),
    deniedChannelId: Snowflake.optional().meta({ title: "Denied channel id", description: "Denied suggestions are posted here too; empty = not" }),
    lockThread: z.boolean().default(false).meta({ title: "Lock the thread on a verdict", description: "Approved, denied or implemented (not under consideration)" }),
  })
  .strict();
type SuggestionsConfig = z.output<typeof SuggestionsConfig>;

const VERDICTS = {
  approve: { label: "Approved", color: GREEN, final: true, repost: "approvedChannelId" },
  deny: { label: "Denied", color: 0xed4245, final: true, repost: "deniedChannelId" },
  consider: { label: "Under consideration", color: 0xfee75c, final: false, repost: null },
  implemented: { label: "Implemented", color: 0x3498db, final: true, repost: "approvedChannelId" },
} as const;
type Verdict = keyof typeof VERDICTS;

/** What a verdict needs of a suggestion; kept from the moment it is posted (older ones have none). */
interface SuggestionRecord {
  channelId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  idea: string;
  threadId: string | null;
  status: Verdict | null;
}

const suggestionKey = (n: number) => `s:${n}`;

async function loadSuggestion(rt: ModuleRuntime, n: number): Promise<SuggestionRecord | null> {
  const raw = await rt.kv.get(suggestionKey(n));
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as SuggestionRecord;
  } catch {
    return null;
  }
}

function suggestionCard(n: number, s: SuggestionRecord, rt: ModuleRuntime, verdict?: { status: Verdict; reason: string | null; by: string }): MessagePayload {
  const v = verdict ? VERDICTS[verdict.status] : null;
  const fields = verdict
    ? [
        { name: rt.t("Status"), value: rt.t(v!.label), inline: true },
        { name: rt.t("Decided by"), value: `<@${verdict.by}>`, inline: true },
        ...(verdict.reason ? [{ name: rt.t("Reason"), value: clip(verdict.reason, 1024) }] : []),
      ]
    : [];
  return {
    embeds: [{ title: `Suggestion #${n}`, description: s.idea, color: v ? v.color : BLURPLE, footer: { text: `by ${clip(s.authorName, 100)}` }, ...(fields.length ? { fields } : {}) }],
  };
}

export const suggestionsModule = defineDcModule({
  id: "suggestions",
  name: "Suggestions",
  description: "/suggest posts a card in a channel with 👍 and 👎, and a thread to discuss it; the staff approve, deny, consider or mark it implemented.",
  config: SuggestionsConfig,
  intents: 0,
  events: [],
  commands: (config) => [
    { name: "suggest", description: "Suggest something", type: 1, options: [{ name: "idea", description: "Your idea", type: 3, required: true, max_length: 1500 }] },
    {
      name: "suggestion",
      description: "Staff: a verdict on a suggestion",
      type: 1,
      // Staff roles must see the command too, so it is hidden only when nobody but Manage Server may use it.
      ...(config.staffRoleIds.length ? {} : { default_member_permissions: MANAGE_GUILD }),
      options: (Object.keys(VERDICTS) as Verdict[]).map((name) => ({
        name,
        description: { approve: "Approve it", deny: "Deny it", consider: "Mark it under consideration", implemented: "Mark it implemented" }[name],
        type: 1,
        options: [
          { name: "id", description: "Its number, as on the card", type: 4, required: true, min_value: 1 },
          { name: "reason", description: "Why (shown on the card)", type: 3, max_length: 1000 },
        ],
      })),
    },
  ],
  plan: () => ({ reply: true, ephemeral: true }),
  async onCommand(invocation, config, rt) {
    if (!rt.user) return null;
    if (invocation.name === "suggestion") return verdictOn(invocation.subcommand, invocation.options, config, rt);
    if (invocation.name !== "suggest") return null;
    const n = await rt.kv.incr("seq", 1);
    const idea = String(invocation.options.idea ?? "").slice(0, 1500);
    const record: SuggestionRecord = { channelId: config.channelId, messageId: "", authorId: rt.user.id, authorName: rt.user.name, idea, threadId: null, status: null };
    const sent = await rt.rest.sendMessage(config.channelId, suggestionCard(n, record, rt));
    if (sent.id) {
      record.messageId = sent.id;
      await rt.rest.react(config.channelId, sent.id, config.upEmoji).catch(() => undefined);
      await rt.rest.react(config.channelId, sent.id, config.downEmoji).catch(() => undefined);
      if (config.thread) record.threadId = (await rt.rest.createThread(config.channelId, { name: `Suggestion #${n}`, messageId: sent.id }).catch(() => null))?.id ?? null;
      await rt.kv.set(suggestionKey(n), JSON.stringify(record));
    }
    return ME(rt.t("Posted as suggestion #{n} in <#{channel}>.", { n, channel: config.channelId }));
  },
});

async function verdictOn(sub: string | null, options: Record<string, unknown>, config: SuggestionsConfig, rt: ModuleRuntime): Promise<Reply | null> {
  const user = rt.user!;
  const staff = hasPermissions(rt.memberPermissions, ["manage_guild"]) || config.staffRoleIds.some((r) => rt.memberRoles.includes(r));
  if (!staff) return ME(rt.t("Only the staff (Manage Server) and suggestion staff can do that."));
  if (!sub || !Object.hasOwn(VERDICTS, sub)) return null;
  const status = sub as Verdict;
  const n = Math.trunc(Number(options.id));
  const s = Number.isSafeInteger(n) && n > 0 ? await loadSuggestion(rt, n) : null;
  if (!s) return ME(rt.t("I have no suggestion #{n} (suggestions posted before verdicts existed cannot get one).", { n: Number.isSafeInteger(n) ? n : 0 }));
  const reason = typeof options.reason === "string" && options.reason.trim() ? options.reason.trim().slice(0, 1000) : null;
  const card = suggestionCard(n, s, rt, { status, reason, by: user.id });
  try {
    await rt.rest.editMessage(s.channelId, s.messageId, card);
  } catch (err) {
    rt.logger.warn("Suggestions: the card could not be edited", { n, message: messageOf(err) });
    return ME(rt.t("I could not edit suggestion #{n}: was its message deleted?", { n }));
  }
  s.status = status;
  await rt.kv.set(suggestionKey(n), JSON.stringify(s));
  const v = VERDICTS[status];
  const label = rt.t(v.label);
  const repostIn = v.repost ? config[v.repost] : undefined;
  if (repostIn) {
    await rt.rest.sendMessage(repostIn, card).catch((err) => rt.logger.warn("Suggestions: the verdict could not be re-posted", { channelId: repostIn, message: messageOf(err) }));
  }
  if (config.lockThread && v.final && s.threadId) {
    await rt.rest.setThreadState(s.threadId, { archived: true, locked: true }).catch((err) => rt.logger.warn("Suggestions: the thread could not be locked", { message: messageOf(err) }));
  }
  if (config.dmAuthor && s.authorId !== user.id) {
    const lines = [rt.t("Your suggestion #{n} is now: **{status}**.", { n, status: label }), clip(s.idea, 300), ...(reason ? [rt.t("Reason: {reason}", { reason: clip(reason, 1000) })] : [])];
    try {
      await rt.rest.sendMessage(await rt.rest.openDm(s.authorId), clip(lines.join("\n")));
    } catch (err) {
      rt.logger.info("Suggestions: verdict DM not delivered (closed DMs)", { message: messageOf(err) });
    }
  }
  rt.emit("dc:suggestion:verdict", { guildId: rt.guildId, moduleId: "suggestions", suggestion: n, status, authorId: s.authorId, by: user.id });
  return ME(rt.t("Suggestion #{n} is now: {status}.", { n, status: label }));
}

export const pollsModule = defineDcModule({
  id: "polls",
  name: "Polls",
  description: "/poll posts one of Discord's own polls (votes, timer and results are Discord's).",
  config: z.object({}).strict(),
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "poll",
      description: "Ask the server",
      type: 1,
      options: [
        { name: "question", description: "The question", type: 3, required: true, max_length: 300 },
        { name: "answers", description: "Answers separated by ;  (2 to 10)", type: 3, required: true, max_length: 600 },
        { name: "hours", description: "How long (default 24)", type: 4, min_value: 1, max_value: 768 },
        { name: "multiple", description: "Several answers allowed", type: 5 },
      ],
    },
  ],
  plan: () => ({ reply: true, ephemeral: true }),
  async onCommand(invocation, _config, rt) {
    if (invocation.name !== "poll" || !rt.channelId) return null;
    const answers = String(invocation.options.answers ?? "")
      .split(";")
      .map((a) => a.trim().slice(0, 55))
      .filter(Boolean)
      .slice(0, 10);
    if (answers.length < 2) return ME(rt.t("Give at least two answers, separated by ;"));
    await rt.rest.sendMessage(rt.channelId, {
      poll: {
        question: { text: String(invocation.options.question ?? "").slice(0, 300) },
        answers: answers.map((text) => ({ poll_media: { text } })),
        duration: Math.min(768, Math.max(1, Math.trunc(Number(invocation.options.hours ?? 24)))),
        allow_multiselect: invocation.options.multiple === true,
      },
    });
    return ME(rt.t("Poll posted."));
  },
});

export const REWARD_MODULES: DcModule[] = [
  economyModule,
  levelingModule,
  giveawaysModule,
  roleMenusModule,
  remindersModule,
  scheduledMessagesModule,
  suggestionsModule,
  pollsModule,
] as DcModule[];

for (const m of REWARD_MODULES) registerDcModule(m);
