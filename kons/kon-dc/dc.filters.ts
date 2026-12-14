/**
 * kon-dc — filters, channel rules and nicknames
 * ============================================================================
 *
 *   text-filters   kon-dc's own message filters, beyond Discord's AutoMod: capital letters, emoji
 *                  spam, the same text repeated, zalgo, too many lines, scam links (look-alikes of
 *                  Discord, Steam and Nitro), and sites the staff block. A hit deletes the message,
 *                  can DM the member, counts a strike (N strikes in a window: a timeout), is logged,
 *                  and can go to a "drama channel" with Timeout / Kick / Ban / Dismiss buttons. Each
 *                  filter may have its own exempt roles and channels, channels it only runs in, action
 *                  and strike count (`filterRules`); what it leaves unset is the global setting
 *   channel-rules  media-only channels, messages deleted N seconds after they are sent (all of them,
 *                  or only those with links, invites, files, images, text only, some words or a
 *                  pattern, from bots or from humans), and a honeypot channel: whoever (not staff,
 *                  not a bot) writes there is acted on
 *   nicknames      dehoisting (names that start with ! or digits to sit atop the member list) and
 *                  sanitizing (zalgo, invisible characters, "fancy" letters), on join and on change;
 *                  /dehoist sweeps the whole member list in chunks
 *
 * Nothing here builds a JavaScript regular expression from what the staff or a member wrote: domains
 * are matched by host suffix with plain string operations, words with `matchesTrigger` (indexOf), an
 * auto-delete `pattern` through dc.regex.ts (RE2: linear time, checked when the settings are saved),
 * and the few fixed patterns below are bounded.
 * Message text is never stored: the duplicate filter keeps a short hash of it.
 */

import { createHash } from "node:crypto";

import { z } from "@kitsuden/kon-sdk/zod";

import { INTENTS, Snowflake } from "./dc.contract";
import { clip, customId, defineDcModule, duration, hasPermissions, messageOf, permissionBits, registerDcModule, type DcModule, type ModuleRuntime, type Reply } from "./dc.modules";
import { SafePattern, safeTest } from "./dc.regex";
import { DiscordApiError } from "./dc.rest";
import { matchesTrigger } from "./dc.utilities";

const ME = (text: string): Reply => ({ content: clip(text), ephemeral: true });
const isId = (v: unknown): v is string => typeof v === "string" && /^\d{15,20}$/.test(v);
const ORANGE = 0xe67e22;
const RED = 0xed4245;

// ── Text checks (pure) ──────────────────────────────────────────────────────────────────────────

/** Longest text looked at: every check is linear in it. */
const MAX_TEXT = 4000;

/** `<:name:id>` and `<a:name:id>`: a fixed pattern with bounded runs. */
const CUSTOM_EMOJI = /<a?:[A-Za-z0-9_]{2,32}:\d{15,20}>/g;

/** Combining marks: what zalgo text stacks on its letters. */
export function isCombiningMark(c: number): boolean {
  return (
    (c >= 0x0300 && c <= 0x036f) ||
    (c >= 0x0483 && c <= 0x0489) ||
    (c >= 0x1ab0 && c <= 0x1aff) ||
    (c >= 0x1dc0 && c <= 0x1dff) ||
    (c >= 0x20d0 && c <= 0x20ff) ||
    (c >= 0xfe20 && c <= 0xfe2f)
  );
}

const isLetter = (ch: string) => ch.toLowerCase() !== ch.toUpperCase();

/** Letters and capital letters, custom emoji names left out. */
export function capsShare(text: string): { letters: number; upper: number } {
  let letters = 0;
  let upper = 0;
  for (const ch of text.slice(0, MAX_TEXT).replace(CUSTOM_EMOJI, " ")) {
    if (!isLetter(ch)) continue;
    letters++;
    if (ch === ch.toUpperCase()) upper++;
  }
  return { letters, upper };
}

/** Pictographic code points (emoji), without skin tones, joiners or regional indicators. */
function isPictograph(c: number): boolean {
  if (c >= 0x1f3fb && c <= 0x1f3ff) return false;
  return (c >= 0x1f000 && c <= 0x1faff) || (c >= 0x2600 && c <= 0x27bf) || (c >= 0x2300 && c <= 0x23ff) || (c >= 0x2b00 && c <= 0x2bff);
}

/**
 * Emoji in a message: unicode ones by code point range (a sequence joined with U+200D counts once,
 * a flag is two regional indicators) plus custom `<:name:id>` ones.
 */
export function countEmoji(text: string): number {
  const t = text.slice(0, MAX_TEXT);
  let n = 0;
  let indicators = 0;
  let joined = false;
  for (const ch of t) {
    const c = ch.codePointAt(0)!;
    if (c === 0x200d) {
      joined = true;
      continue;
    }
    if (c >= 0x1f1e6 && c <= 0x1f1ff) indicators++;
    else if (isPictograph(c) && !joined) n++;
    if (c !== 0xfe0f) joined = false;
  }
  return n + Math.ceil(indicators / 2) + (t.match(CUSTOM_EMOJI)?.length ?? 0);
}

/** Combining marks and letters, for the zalgo filter. */
export function zalgoShare(text: string): { marks: number; letters: number } {
  let marks = 0;
  let letters = 0;
  for (const ch of text.slice(0, MAX_TEXT)) {
    const c = ch.codePointAt(0)!;
    if (isCombiningMark(c)) marks++;
    else if (isLetter(ch)) letters++;
  }
  return { marks, letters };
}

const STOP = new Set([" ", "\n", "\r", "\t", "<", ">", '"', "'", "`", ")", "]", "|"]);

/** Hosts of the http(s) links in a text (IDNs as punycode), lower case, at most `max`. */
export function linkHosts(text: string, max = 20): string[] {
  const t = text.slice(0, MAX_TEXT);
  const lower = t.toLowerCase();
  const hosts: string[] = [];
  let from = 0;
  while (hosts.length < max) {
    const a = lower.indexOf("http://", from);
    const b = lower.indexOf("https://", from);
    const at = a === -1 ? b : b === -1 ? a : Math.min(a, b);
    if (at === -1) break;
    let end = at;
    while (end < t.length && !STOP.has(t[end])) end++;
    from = Math.max(end, at + 7);
    try {
      const host = new URL(t.slice(at, end)).hostname.toLowerCase();
      let h = host;
      while (h.endsWith(".")) h = h.slice(0, -1);
      if (h && !hosts.includes(h)) hosts.push(h);
    } catch {
      /* not a URL */
    }
  }
  return hosts;
}

/** A domain as the staff wrote it (`*.evil.test`, `https://evil.test/x`) reduced to its host. */
export function domainOf(entry: string): string {
  let d = entry.trim().toLowerCase();
  const scheme = d.indexOf("://");
  if (scheme !== -1) d = d.slice(scheme + 3);
  for (const sep of ["/", "?", "#"]) {
    const i = d.indexOf(sep);
    if (i !== -1) d = d.slice(0, i);
  }
  while (d.startsWith("*.") || d.startsWith(".")) d = d.slice(d.startsWith("*.") ? 2 : 1);
  while (d.endsWith(".")) d = d.slice(0, -1);
  return d;
}

/** The host is the domain or under it (`a.b.test` is under `b.test`, `ab.test` is not). */
export const underDomain = (host: string, domain: string) => !!domain && (host === domain || host.endsWith(`.${domain}`));

/** The real ones: never flagged. */
export const OFFICIAL_DOMAINS = [
  "discord.com",
  "discord.gg",
  "discordapp.com",
  "discord.media",
  "discordapp.net",
  "discord.gift",
  "discord.new",
  "discord.dev",
  "discordstatus.com",
  "steampowered.com",
  "steamcommunity.com",
  "steamstatic.com",
  "steamusercontent.com",
  "steam-chat.com",
] as const;

/** Misspellings the look-alike map does not catch (swapped or missing letters). */
const KNOWN_SCAMS = [
  "discrod",
  "dicsord",
  "dsicord",
  "disocrd",
  "discorcd",
  "steamcomunity",
  "steamcommunty",
  "steamcommuinty",
  "steamcommnuity",
  "stemcommunity",
  "steancommunity",
  "steampowerd",
  "stempowered",
];
const NITRO_BAIT = ["gift", "free", "drop", "claim", "promo", "airdrop", "generator", "boost"];

/**
 * A label with the usual look-alike tricks undone: `rn`→m, `cl`→d, `vv`→w, `0`→o, `3`→e, and
 * `1`/`i`/`!`/`|` all read as `l`; hyphens dropped. Fixed replacements, no pattern from input.
 */
export function skeleton(label: string): string {
  return label
    .replaceAll("-", "")
    .replaceAll("rn", "m")
    .replaceAll("cl", "d")
    .replaceAll("vv", "w")
    .replaceAll("0", "o")
    .replaceAll("3", "e")
    .replaceAll("1", "l")
    .replaceAll("i", "l")
    .replaceAll("!", "l")
    .replaceAll("|", "l");
}

const SK_DISCORD = skeleton("discord");
const SK_STEAM = skeleton("steam");
const SK_STEAM_BRANDS = [skeleton("steamcommunity"), skeleton("steampowered")];
const SK_NITRO = skeleton("nitro");
const SK_BAIT = NITRO_BAIT.map(skeleton);

export type LinkVerdict = "phishing" | "blocked" | null;

/**
 * What a host is: a scam look-alike of Discord, Steam or Nitro, a site the staff blocked, or fine.
 * The official domains and those the staff allowed are always fine.
 */
export function judgeHost(host: string, opts: { phishing: boolean; blocked: string[]; allowed: string[] }): LinkVerdict {
  const h = host.toLowerCase();
  if (OFFICIAL_DOMAINS.some((d) => underDomain(h, d))) return null;
  if (opts.allowed.some((d) => underDomain(h, domainOf(d)))) return null;
  if (opts.blocked.some((d) => underDomain(h, domainOf(d)))) return "blocked";
  if (!opts.phishing) return null;
  if (KNOWN_SCAMS.some((s) => h.includes(s))) return "phishing";
  const labels = h.split(".").filter(Boolean);
  for (const label of labels) {
    const sk = skeleton(label);
    if (sk.includes(SK_DISCORD)) return "phishing";
    if (sk.startsWith(SK_STEAM) || SK_STEAM_BRANDS.some((b) => sk.includes(b))) return "phishing";
  }
  const whole = labels.map(skeleton).join(".");
  if (whole.includes(SK_NITRO) && SK_BAIT.some((w) => whole.includes(w))) return "phishing";
  return null;
}

/** The text a duplicate is compared on (lower case, spaces collapsed), as a short hash. */
export function textHash(text: string): string {
  const norm = text.slice(0, MAX_TEXT).toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  return norm ? createHash("sha256").update(norm).digest("base64url").slice(0, 16) : "";
}

// ── Text filters ────────────────────────────────────────────────────────────────────────────────

const Percent = z.number().int().min(1).max(100);

/** What a filter does on a hit when it has its own action. */
export const FILTER_ACTIONS = ["delete", "delete_warn", "delete_timeout", "strike"] as const;

/** One filter's own conditions: anything left unset is the global setting. */
const FilterRule = z
  .object({
    exemptRoleIds: z
      .array(Snowflake)
      .max(25)
      .optional()
      .meta({ title: "Exempt role ids", description: "For this filter only, instead of the global list; unset = the global list" }),
    exemptChannelIds: z
      .array(Snowflake)
      .max(50)
      .optional()
      .meta({ title: "Exempt channel ids", description: "For this filter only, instead of the global list; unset = the global list" }),
    onlyChannelIds: z.array(Snowflake).max(50).optional().meta({ title: "Only in these channels", description: "Empty or unset = every channel" }),
    action: z.enum(FILTER_ACTIONS).optional().meta({
      title: "Action",
      description:
        "delete; delete_warn: delete and tell the member by DM; delete_timeout: delete and time out at once; strike: only count a strike, the message stays. Unset = the global settings",
    }),
    timeoutMinutes: z.number().int().min(1).max(40_320).optional().meta({ title: "Timeout (minutes)", description: "For delete_timeout; unset = the global timeout" }),
    strikes: z.number().int().min(0).max(20).optional().meta({
      title: "Strikes before a timeout",
      description: "This filter's own count (0 = never time out); unset = the global count, shared with the other filters",
    }),
  })
  .strict();
type FilterRule = z.output<typeof FilterRule>;

const TextFiltersConfig = z
  .object({
    logChannelId: Snowflake.optional().meta({ title: "Log channel id", description: "Every hit is posted there" }),
    dramaChannelId: Snowflake.optional().meta({
      title: "Drama channel id",
      description: "Each hit is posted there with Timeout 10m / Kick / Ban / Dismiss buttons for the staff",
    }),
    exemptRoleIds: z.array(Snowflake).max(25).default([]).meta({ title: "Exempt role ids", description: "Their messages are never filtered" }),
    exemptChannelIds: z.array(Snowflake).max(50).default([]).meta({ title: "Exempt channel ids" }),

    deleteMessage: z.boolean().default(true).meta({ title: "Delete the message", description: "Needs Manage Messages" }),
    dmMember: z.boolean().default(false).meta({ title: "Tell the member by DM" }),
    strikes: z.number().int().min(0).max(20).default(0).meta({ title: "Strikes before a timeout", description: "0 = never time out" }),
    strikeWindowSeconds: z.number().int().min(60).max(86_400).default(600).meta({ title: "Strike window (seconds)" }),
    timeoutSeconds: z.number().int().min(60).max(2_419_200).default(600).meta({ title: "Timeout (seconds)", description: "Needs Moderate Members" }),

    caps: z.boolean().default(false).meta({ title: "Capital letters filter" }),
    capsMinLength: z.number().int().min(1).max(500).default(12).meta({ title: "Capitals: least letters", description: "Shorter messages are never judged" }),
    capsPercent: Percent.default(70).meta({ title: "Capitals: most % of capital letters" }),

    emoji: z.boolean().default(false).meta({ title: "Emoji spam filter" }),
    emojiMax: z.number().int().min(1).max(200).default(10).meta({ title: "Emoji: most in one message", description: "Unicode and custom emoji" }),

    duplicates: z.boolean().default(false).meta({ title: "Repeated text filter" }),
    duplicateCount: z.number().int().min(2).max(20).default(4).meta({ title: "Repeated: how many times", description: "The same text from the same member" }),
    duplicateSeconds: z.number().int().min(5).max(3600).default(30).meta({ title: "Repeated: within (seconds)" }),

    zalgo: z.boolean().default(true).meta({ title: "Zalgo filter", description: "Letters buried under stacked accents" }),
    zalgoPercent: Percent.default(50).meta({ title: "Zalgo: combining marks per 100 letters" }),

    newlines: z.boolean().default(false).meta({ title: "Line spam filter" }),
    maxLines: z.number().int().min(2).max(200).default(15).meta({ title: "Lines: most in one message" }),

    phishing: z.boolean().default(true).meta({
      title: "Scam link filter",
      description: "Look-alikes of Discord, Steam and Nitro (dlscord, steamcommunlty, nitro gift sites)",
    }),
    blockedDomains: z
      .array(z.string().min(3).max(100))
      .max(200)
      .default([])
      .meta({ title: "Blocked sites", description: "A domain blocks its subdomains too: evil.test blocks a.evil.test" }),
    allowedDomains: z
      .array(z.string().min(3).max(100))
      .max(200)
      .default([])
      .meta({ title: "Sites never flagged", description: "For a real site the scam filter mistakes (discord.me)" }),

    filterRules: z
      .object({
        phishing: FilterRule.optional().meta({ title: "Scam links" }),
        "blocked-link": FilterRule.optional().meta({ title: "Blocked sites" }),
        zalgo: FilterRule.optional().meta({ title: "Zalgo" }),
        duplicate: FilterRule.optional().meta({ title: "Repeated text" }),
        caps: FilterRule.optional().meta({ title: "Capital letters" }),
        emoji: FilterRule.optional().meta({ title: "Emoji spam" }),
        newlines: FilterRule.optional().meta({ title: "Line spam" }),
      })
      .strict()
      .default({})
      .meta({
        title: "Per-filter settings",
        description: "A filter's own exempt roles and channels, channels it only runs in, action and strikes; what is left unset uses the global setting",
      }),
  })
  .strict();
type TextFiltersConfig = z.output<typeof TextFiltersConfig>;

export type FilterId = "phishing" | "blocked-link" | "zalgo" | "duplicate" | "caps" | "emoji" | "newlines";

const REASON: Record<FilterId, string> = {
  phishing: "a suspected scam link",
  "blocked-link": "a link to a blocked site",
  zalgo: "zalgo text",
  duplicate: "the same message repeated",
  caps: "too many capital letters",
  emoji: "too many emojis",
  newlines: "too many lines",
};

/**
 * Whether a filter judges a message in this channel from a member with these roles: its own channel
 * list and exemptions when it has them, the global exemptions otherwise.
 */
export function filterApplies(config: Pick<TextFiltersConfig, "exemptRoleIds" | "exemptChannelIds" | "filterRules">, id: FilterId, channelId: string, roles: string[]): boolean {
  const rule: FilterRule | undefined = config.filterRules?.[id];
  if (rule?.onlyChannelIds?.length && !rule.onlyChannelIds.includes(channelId)) return false;
  if ((rule?.exemptChannelIds ?? config.exemptChannelIds).includes(channelId)) return false;
  const exempt = rule?.exemptRoleIds ?? config.exemptRoleIds;
  return !roles.some((r) => exempt.includes(r));
}

/**
 * The first stateless filter a message breaks, in order of harm (duplicates are checked apart).
 * `applies` leaves out the filters that do not run here (see `filterApplies`).
 */
export function textHit(text: string, config: TextFiltersConfig, applies: (id: FilterId) => boolean = () => true): FilterId | null {
  const phishing = config.phishing && applies("phishing");
  const blocked = config.blockedDomains.length > 0 && applies("blocked-link") ? config.blockedDomains : [];
  if (phishing || blocked.length) {
    for (const host of linkHosts(text)) {
      const v = judgeHost(host, { phishing, blocked, allowed: config.allowedDomains });
      if (v === "phishing") return "phishing";
      if (v === "blocked") return "blocked-link";
    }
  }
  if (config.zalgo && applies("zalgo")) {
    const zs = zalgoShare(text);
    if (zs.marks >= 6 && zs.marks * 100 >= config.zalgoPercent * Math.max(1, zs.letters)) return "zalgo";
  }
  if (config.caps && applies("caps")) {
    const c = capsShare(text);
    if (c.letters >= config.capsMinLength && c.upper * 100 >= config.capsPercent * c.letters) return "caps";
  }
  if (config.emoji && applies("emoji") && countEmoji(text) > config.emojiMax) return "emoji";
  if (config.newlines && applies("newlines") && text.split("\n").length > config.maxLines) return "newlines";
  return null;
}

/** What a hit does: the filter's own action when it has one, the global settings otherwise. */
export function hitPlan(config: TextFiltersConfig, hit: FilterId, userId: string) {
  const rule: FilterRule | undefined = config.filterRules?.[hit];
  const action = rule?.action;
  const own = rule?.strikes !== undefined;
  return {
    remove: action ? action !== "strike" : config.deleteMessage,
    dm: action ? action === "delete_warn" : config.dmMember,
    /** delete_timeout: seconds of the timeout given at once (then no strike is counted). */
    timeoutNow: action === "delete_timeout" ? (rule?.timeoutMinutes ? rule.timeoutMinutes * 60 : config.timeoutSeconds) : 0,
    strikes: rule?.strikes ?? config.strikes,
    /** A filter with its own count keeps its own strikes; the others share one. */
    strikeKey: own ? `strike:${hit}:${userId}` : `strike:${userId}`,
    strikeOnly: action === "strike",
  };
}

/** Counts in a window (this bucket and the previous one): the total. */
async function windowCount(rt: ModuleRuntime, key: string, windowSeconds: number): Promise<number> {
  const bucket = Math.floor(rt.now().getTime() / 1000 / windowSeconds);
  const now = await rt.kv.incr(`n:${key}:${bucket}`, 1);
  const before = Number((await rt.kv.get(`n:${key}:${bucket - 1}`)) ?? 0);
  return now + before;
}

async function resetWindow(rt: ModuleRuntime, key: string, windowSeconds: number) {
  const bucket = Math.floor(rt.now().getTime() / 1000 / windowSeconds);
  await rt.kv.set(`n:${key}:${bucket}`, 0);
  await rt.kv.set(`n:${key}:${bucket - 1}`, 0);
}

/** The same normalized text N times within W seconds (only its hash is kept). */
async function repeated(rt: ModuleRuntime, userId: string, text: string, config: TextFiltersConfig): Promise<boolean> {
  const hash = textHash(text);
  if (!hash) return false;
  const now = rt.now().getTime();
  const raw = await rt.kv.get(`dup:${userId}`);
  const [h, n, first] = typeof raw === "string" ? raw.split("|") : [];
  const same = h === hash && now - Number(first) <= config.duplicateSeconds * 1000;
  const count = same ? Number(n) + 1 : 1;
  await rt.kv.set(`dup:${userId}`, `${hash}|${count}|${same ? first : now}`);
  return count >= config.duplicateCount;
}

/** Discord's refusal, said so a moderator knows what to fix. */
function refusal(rt: ModuleRuntime, err: unknown): string {
  if (err instanceof DiscordApiError && err.status === 403) return rt.t("Discord refused: my role must be above that member's, with the permission for it.");
  if (err instanceof DiscordApiError && err.status === 404) return rt.t("Discord does not know that member here anymore.");
  return rt.t("Something went wrong talking to Discord.");
}

/**
 * Discord only checks the BOT's place in the role order: the moderator who presses has to outrank
 * the member too (as in dc.moderation.ts). The owner outranks everyone; nobody acts on the owner,
 * on themselves or on the bot.
 */
async function refuseUnlessOutranks(rt: ModuleRuntime, target: string): Promise<string | null> {
  const me = rt.user?.id;
  if (!me) return rt.t("You do not have the permission for that.");
  if (target === me) return rt.t("You cannot act on your own message here.");
  if (target === rt.botUserId) return rt.t("That member is protected.");
  const owner = await rt.rest.getGuildOwner(rt.guildId);
  if (target === owner) return rt.t("That member is protected.");
  if (me === owner) return null;
  const roles = await rt.rest.listRoles(rt.guildId);
  const place = (ids: string[]) => Math.max(0, ...roles.filter((r) => ids.includes(r.id)).map((r) => r.position));
  const theirs = await rt.rest.getMember(rt.guildId, target).then(
    (m) => m.roles,
    () => [] as string[]
  );
  if (place(theirs) >= place(rt.memberRoles)) return rt.t("That member's highest role is not below yours.");
  return null;
}

/** A message excerpt for the staff: inside one code span, so no mention pings and no link previews. */
const excerpt = (text: string) => clip(text.replaceAll("`", "ˋ").replaceAll("\n", " "), 300);

const DRAMA_NEEDS = {
  to: ["moderate_members"],
  kick: ["kick_members"],
  ban: ["ban_members"],
  x: ["manage_messages"],
} as const;
type DramaAction = keyof typeof DRAMA_NEEDS;

async function timeOut(rt: ModuleRuntime, userId: string, seconds: number, why: string): Promise<boolean> {
  try {
    const until = new Date(rt.now().getTime() + seconds * 1000).toISOString();
    await rt.rest.editMember(rt.guildId, userId, { communicationDisabledUntil: until }, why);
    rt.problems.clear("permissions", "text-filters:timeout");
    return true;
  } catch (err) {
    rt.problems.report({ area: "permissions", source: "text-filters:timeout", error: err, hint: "Text filters need Moderate Members, and a role above the member's." });
    return false;
  }
}

async function handleHit(rt: ModuleRuntime, config: TextFiltersConfig, hit: FilterId, where: { userId: string; channelId: string; messageId: string; text: string }) {
  const reason = rt.t(REASON[hit]);
  rt.emit("dc:text-filters:hit", { guildId: rt.guildId, userId: where.userId, channelId: where.channelId, filter: hit });
  const done: string[] = [];
  const plan = hitPlan(config, hit, where.userId);

  if (plan.remove) {
    try {
      await rt.rest.deleteMessage(where.channelId, where.messageId);
      done.push(rt.t("deleted"));
      rt.problems.clear("permissions", `channel:${where.channelId}`);
    } catch (err) {
      if (!(err instanceof DiscordApiError && err.status === 404)) {
        rt.problems.report({ area: "permissions", source: `channel:${where.channelId}`, error: err, hint: "Text filters need Manage Messages in this channel." });
      }
    }
  }

  if (plan.dm) {
    try {
      await rt.rest.sendMessage(await rt.rest.openDm(where.userId), clip(rt.t("Your message in <#{channel}> was removed: {reason}.", { channel: where.channelId, reason })));
    } catch {
      /* closed DMs */
    }
  }

  if (plan.timeoutNow > 0) {
    if (await timeOut(rt, where.userId, plan.timeoutNow, `Text filters: ${hit}`)) done.push(rt.t("timed out for {time}", { time: duration(plan.timeoutNow) }));
  } else if (plan.strikes > 0) {
    const n = await windowCount(rt, plan.strikeKey, config.strikeWindowSeconds);
    if (n >= plan.strikes) {
      if (await timeOut(rt, where.userId, config.timeoutSeconds, `Text filters: ${n} hits`)) {
        await resetWindow(rt, plan.strikeKey, config.strikeWindowSeconds);
        done.push(rt.t("timed out for {time}", { time: duration(config.timeoutSeconds) }));
      }
    } else if (plan.strikeOnly) {
      done.push(rt.t("strike {n} of {max}", { n, max: plan.strikes }));
    }
  }

  const description = clip(
    [
      rt.t("Member: <@{who}> · Channel: <#{channel}>", { who: where.userId, channel: where.channelId }),
      rt.t("Why: {reason}", { reason }),
      done.length ? rt.t("Done: {what}", { what: done.join(", ") }) : "",
      `\`${excerpt(where.text)}\``,
    ]
      .filter(Boolean)
      .join("\n"),
    4000
  );
  const embed = { title: `🧹 ${rt.t("Message filtered")}`, description, color: ORANGE, timestamp: rt.now().toISOString() };

  if (config.logChannelId) {
    const log = config.logChannelId;
    await rt.rest
      .sendMessage(log, { embeds: [embed] })
      .catch((err) => rt.problems.report({ area: "permissions", source: `channel:${log}`, error: err, hint: "The log channel must let me send messages." }));
  }
  if (config.dramaChannelId) {
    const drama = config.dramaChannelId;
    const button = (id: DramaAction, label: string, style: number) => ({ type: 2, style, label, custom_id: customId("text-filters", `${id}-${where.userId}`) });
    await rt.rest
      .sendMessage(drama, {
        embeds: [embed],
        components: [{ type: 1, components: [button("to", rt.t("Timeout 10m"), 1), button("kick", rt.t("Kick"), 2), button("ban", rt.t("Ban"), 4), button("x", rt.t("Dismiss"), 2)] }],
      })
      .catch((err) => rt.problems.report({ area: "permissions", source: `channel:${drama}`, error: err, hint: "The drama channel must let me send messages." }));
  }
}

export const textFiltersModule = defineDcModule({
  id: "text-filters",
  name: "Text filters",
  description: "kon-dc's own message filters: capitals, emoji spam, repeated text, zalgo, line spam, scam links and blocked sites, with strikes, a log and a drama channel.",
  config: TextFiltersConfig,
  intents: INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT,
  events: ["MESSAGE_CREATE"],
  plan: (target) => (target.kind === "component" ? { ephemeral: true } : { reply: true, ephemeral: true }),

  async onEvent(event, config, rt) {
    if (event.type !== "MESSAGE_CREATE" || event.isBot || !event.user || !event.channelId || !event.messageId) return;
    if (event.user.id === rt.botUserId) return;
    const channelId = event.channelId;
    const roles = event.memberRoles ?? [];
    // Each filter's own exemptions and channels, or the global ones.
    const applies = (id: FilterId) => filterApplies(config, id, channelId, roles);
    const text = (event.content ?? "").slice(0, MAX_TEXT);
    if (!text.trim()) return;
    let hit = textHit(text, config, applies);
    if (!hit && config.duplicates && applies("duplicate") && (await repeated(rt, event.user.id, text, config))) hit = "duplicate";
    if (!hit) return;
    await handleHit(rt, config, hit, { userId: event.user.id, channelId: event.channelId, messageId: event.messageId, text });
  },

  async onComponent(use, _config, rt) {
    if (!rt.user) return null;
    const dash = use.id.indexOf("-");
    const action = use.id.slice(0, Math.max(0, dash));
    const target = use.id.slice(dash + 1);
    if (dash < 1 || !Object.hasOwn(DRAMA_NEEDS, action) || !isId(target)) return null;
    const act = action as DramaAction;
    if (!hasPermissions(rt.memberPermissions, [...DRAMA_NEEDS[act]])) return ME(rt.t("You do not have the permission for that."));
    const who = rt.user.name;
    if (act === "x") return { content: clip(rt.t("Dismissed by **{who}**.", { who })), components: [], update: true };
    const blocked = await refuseUnlessOutranks(rt, target);
    if (blocked) return ME(blocked);
    const why = `${who}: text filters (drama channel)`.slice(0, 400);
    try {
      if (act === "to") await rt.rest.editMember(rt.guildId, target, { communicationDisabledUntil: new Date(rt.now().getTime() + 10 * 60_000).toISOString() }, why);
      else if (act === "kick") await rt.rest.kick(rt.guildId, target, why);
      else await rt.rest.ban(rt.guildId, target, why, 3600);
    } catch (err) {
      rt.logger.warn("Text filters: a drama action failed", { action: act, message: messageOf(err) });
      return ME(refusal(rt, err));
    }
    rt.emit("dc:text-filters:action", { guildId: rt.guildId, userId: target, action: act === "to" ? "timeout" : act, moderatorId: rt.user.id });
    const said =
      act === "to"
        ? rt.t("<@{target}> timed out for 10 minutes by **{who}**.", { target, who })
        : act === "kick"
          ? rt.t("<@{target}> removed by **{who}**.", { target, who })
          : rt.t("<@{target}> banned by **{who}**.", { target, who });
    return { content: clip(said), components: [], update: true };
  },
});

// ── Channel rules ───────────────────────────────────────────────────────────────────────────────

/** What an auto-delete rule looks for in a message (`any`: every message). */
export const AUTO_DELETE_CONTENT = ["any", "links", "invites", "attachments", "images", "text_only"] as const;

const AutoDelete = z
  .object({
    channelId: Snowflake.meta({ title: "Channel id" }),
    seconds: z.number().int().min(5).max(86_400).meta({ title: "Delete after (seconds)" }),
    keepPinned: z.boolean().default(true).meta({ title: "Keep pinned messages", description: "Checked among the channel's latest 100 messages" }),
    onlyBots: z.boolean().default(false).meta({ title: "Only bots' messages" }),
    from: z.enum(["anyone", "bots", "humans"]).default("anyone").meta({ title: "From", description: "Whose messages: anyone, bots or humans" }),
    content: z.enum(AUTO_DELETE_CONTENT).default("any").meta({
      title: "Only messages with",
      description: "any; links; invites (Discord invite links); attachments (any file); images; text_only (no file or sticker). Needs Message Content",
    }),
    words: z
      .array(z.string().min(1).max(100))
      .max(50)
      .default([])
      .meta({ title: "Only messages with these words", description: "Whole words, any case; * stands for anything. Empty = any message" }),
    pattern: SafePattern.optional().meta({
      title: "Only messages matching this pattern",
      description: "An RE2 regular expression, case-insensitive, at most 200 characters (no lookarounds or backreferences)",
    }),
  })
  .strict()
  .refine((r) => !(r.onlyBots && r.from === "humans"), { message: "Only bots' messages cannot go with messages from humans", path: ["from"] });
type AutoDeleteRule = z.output<typeof AutoDelete>;

/** Discord invite links, with or without https://. */
const INVITE_MARKS = ["discord.gg/", "discord.com/invite/", "discordapp.com/invite/"];
export const hasInvite = (text: string) => {
  const t = text.slice(0, MAX_TEXT).toLowerCase();
  return INVITE_MARKS.some((m) => t.includes(m));
};
const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp"];
const isImage = (a: { name: string; contentType: string | null }) => !!a.contentType?.startsWith("image/") || IMAGE_EXT.some((e) => a.name.toLowerCase().endsWith(e));

/** An auto-delete rule reads what a message holds (needs the Message Content intent). */
const readsContent = (r: AutoDeleteRule) => r.content !== "any" || r.words.length > 0 || !!r.pattern;

/** Whether an auto-delete rule takes this message: who sent it, then each content condition. */
export function autoDeleteTakes(
  rule: AutoDeleteRule,
  m: { isBot: boolean; text: string; attachments?: Array<{ name: string; contentType: string | null }>; stickers?: number }
): boolean {
  const from = rule.onlyBots ? "bots" : rule.from;
  if ((from === "bots" && !m.isBot) || (from === "humans" && m.isBot)) return false;
  const files = m.attachments ?? [];
  const text = m.text;
  switch (rule.content) {
    case "links":
      if (!hasLink(text)) return false;
      break;
    case "invites":
      if (!hasInvite(text)) return false;
      break;
    case "attachments":
      if (!files.length) return false;
      break;
    case "images":
      if (!files.some(isImage)) return false;
      break;
    case "text_only":
      // An empty message is what Discord sends without the Message Content intent: never "text".
      if (files.length || (m.stickers ?? 0) > 0 || !text.trim()) return false;
      break;
  }
  if (rule.words.length && !rule.words.some((w) => matchesTrigger(text, w, "word"))) return false;
  if (rule.pattern && !safeTest(rule.pattern, text)) return false;
  return true;
}

const ChannelRulesConfig = z
  .object({
    logChannelId: Snowflake.optional().meta({ title: "Log channel id", description: "Honeypot catches are posted there" }),
    exemptRoleIds: z.array(Snowflake).max(25).default([]).meta({ title: "Exempt role ids", description: "Media-only and the honeypot never act on them" }),
    mediaOnlyChannelIds: z
      .array(Snowflake)
      .max(50)
      .default([])
      .meta({ title: "Media-only channel ids", description: "A message with no image, file, sticker or link is deleted" }),
    mediaOnlyNotice: z.boolean().default(true).meta({ title: "Media-only: tell the member", description: "A short notice that goes away by itself" }),
    autoDelete: z
      .array(AutoDelete)
      .max(25)
      .default([])
      .refine((r) => new Set(r.map((x) => x.channelId)).size === r.length, { message: "Two rules for the same channel" })
      .meta({ title: "Auto-delete", description: "New messages in the channel are deleted after N seconds: all of them, or only those that fit the rule's conditions" }),
    honeypotChannelId: Snowflake.optional().meta({
      title: "Honeypot channel id",
      description: "A channel nobody should write in: whoever does (not staff, not a bot) is acted on",
    }),
    honeypotAction: z.enum(["softban", "ban", "kick", "timeout"]).default("softban").meta({
      title: "Honeypot action",
      description: "softban: ban then unban at once, to delete their last day of messages",
    }),
    honeypotTimeoutMinutes: z.number().int().min(1).max(40_320).default(1440).meta({ title: "Honeypot timeout (minutes)" }),
  })
  .strict();
type ChannelRulesConfig = z.output<typeof ChannelRulesConfig>;

const hasLink = (text: string) => {
  const t = text.toLowerCase();
  return t.includes("http://") || t.includes("https://");
};

/** Auto-deletes are grouped in slots of this many ms: one schedule per channel and slot. */
const SLOT_MS = 5000;
const NOTICE_SECONDS = 10;
const STAFF_BITS = BigInt(permissionBits(["manage_messages", "kick_members", "ban_members", "moderate_members", "manage_guild"]));


/** Staff: the owner, an exempt role, or a role (or @everyone) with a moderation permission. */
async function isStaff(rt: ModuleRuntime, userId: string, roles: string[], exempt: string[]): Promise<boolean> {
  if (roles.some((r) => exempt.includes(r))) return true;
  if ((await rt.rest.getGuildOwner(rt.guildId).catch(() => null)) === userId) return true;
  let bits = 0n;
  for (const r of await rt.rest.listRoles(rt.guildId)) {
    if (r.id !== rt.guildId && !roles.includes(r.id)) continue;
    try {
      bits |= BigInt(r.permissions);
    } catch {
      /* not a bitfield */
    }
  }
  return hasPermissions(String(bits), ["administrator"]) || (bits & STAFF_BITS) !== 0n;
}

async function queueDelete(rt: ModuleRuntime, channelId: string, messageId: string, seconds: number) {
  const slot = Math.ceil((rt.now().getTime() + seconds * 1000) / SLOT_MS);
  const list = `ad:${channelId}:${slot}`;
  await rt.lists.join(list, messageId);
  // The same key at the same time: setting it again changes nothing.
  await rt.schedule.at(new Date(slot * SLOT_MS), { channelId, list }, list);
}

async function runAutoDelete(rt: ModuleRuntime, config: ChannelRulesConfig, payload: Record<string, unknown>) {
  const channelId = typeof payload.channelId === "string" ? payload.channelId : "";
  const list = typeof payload.list === "string" ? payload.list : "";
  if (!isId(channelId) || !list.startsWith(`ad:${channelId}:`)) return;
  const rule = config.autoDelete.find((r) => r.channelId === channelId);
  if (!rule) {
    await rt.lists.clear(list);
    return;
  }
  const ids = await rt.lists.pick(list, 100, true);
  if (!ids.length) return;
  let doomed = ids;
  if (rule.keepPinned) {
    const recent = await rt.rest.recentMessages(channelId, 100).catch(() => []);
    const pinned = new Set(recent.filter((m) => m.pinned).map((m) => m.id));
    doomed = ids.filter((id) => !pinned.has(id));
  }
  try {
    await rt.rest.bulkDelete(channelId, doomed);
    rt.problems.clear("permissions", `channel:${channelId}`);
  } catch (err) {
    if (err instanceof DiscordApiError && err.status === 403) {
      rt.problems.report({ area: "permissions", source: `channel:${channelId}`, error: err, hint: "Auto-delete needs Manage Messages in this channel." });
    } else {
      // One of them was gone already: delete the rest one by one.
      for (const id of doomed) await rt.rest.deleteMessage(channelId, id).catch(() => undefined);
    }
  }
  if ((await rt.lists.count(list)) > 0) await rt.schedule.at(new Date(rt.now().getTime() + 1000), { channelId, list }, list);
}

async function honeypot(rt: ModuleRuntime, config: ChannelRulesConfig, userId: string, channelId: string, messageId: string, roles: string[]) {
  if (await isStaff(rt, userId, roles, config.exemptRoleIds)) return;
  await rt.rest.deleteMessage(channelId, messageId).catch(() => undefined);
  // Once per member per minute: several messages at once are one catch.
  const minute = Math.floor(rt.now().getTime() / 60_000);
  if ((await rt.kv.incr(`hp:${userId}:${minute}`, 1)) > 1) return;
  const action = config.honeypotAction;
  const reason = "Honeypot channel";
  let outcome: string;
  try {
    if (action === "softban") {
      await rt.rest.ban(rt.guildId, userId, reason, 86_400);
      await rt.rest.unban(rt.guildId, userId, `${reason}: softban`);
    } else if (action === "ban") {
      await rt.rest.ban(rt.guildId, userId, reason, 86_400);
    } else if (action === "kick") {
      await rt.rest.kick(rt.guildId, userId, reason);
    } else {
      const until = new Date(rt.now().getTime() + config.honeypotTimeoutMinutes * 60_000).toISOString();
      await rt.rest.editMember(rt.guildId, userId, { communicationDisabledUntil: until }, reason);
    }
    outcome = rt.t(action);
    rt.problems.clear("permissions", "channel-rules:honeypot");
  } catch (err) {
    outcome = rt.t("I could not act ({error})", { error: messageOf(err).slice(0, 200) });
    rt.problems.report({ area: "permissions", source: "channel-rules:honeypot", error: err, hint: "The honeypot needs Ban, Kick or Moderate Members, and a role above the member's." });
  }
  rt.emit("dc:channel-rules:honeypot", { guildId: rt.guildId, userId, action });
  if (config.logChannelId) {
    const log = config.logChannelId;
    await rt.rest
      .sendMessage(log, {
        embeds: [
          {
            title: `🍯 ${rt.t("Honeypot")}`,
            description: clip(rt.t("<@{who}> wrote in <#{channel}>: {outcome}.", { who: userId, channel: channelId, outcome }), 4000),
            color: RED,
            timestamp: rt.now().toISOString(),
          },
        ],
      })
      .catch((err) => rt.problems.report({ area: "permissions", source: `channel:${log}`, error: err, hint: "The log channel must let me send messages." }));
  }
}

export const channelRulesModule = defineDcModule({
  id: "channel-rules",
  name: "Channel rules",
  description: "Media-only channels, messages deleted after N seconds (all, or by content), and a honeypot channel that catches spam bots.",
  config: ChannelRulesConfig,
  intents: INTENTS.GUILD_MESSAGES,
  // Only media-only channels and auto-delete rules by content read what a message holds (text,
  // files and links need Message Content).
  intentsFor: (config) =>
    INTENTS.GUILD_MESSAGES | (config.mediaOnlyChannelIds.length || config.autoDelete.some(readsContent) ? INTENTS.MESSAGE_CONTENT : 0),
  events: ["MESSAGE_CREATE"],

  async onEvent(event, config, rt) {
    if (event.type !== "MESSAGE_CREATE" || !event.channelId || !event.messageId) return;
    const channelId = event.channelId;
    const rule = config.autoDelete.find((r) => r.channelId === channelId);
    if (rule && autoDeleteTakes(rule, { isBot: event.isBot, text: event.content ?? "", attachments: event.attachments, stickers: event.stickers })) {
      await queueDelete(rt, channelId, event.messageId, rule.seconds);
    }
    if (event.isBot || !event.user || event.user.id === rt.botUserId) return;
    const roles = event.memberRoles ?? [];

    if (config.honeypotChannelId === channelId) {
      await honeypot(rt, config, event.user.id, channelId, event.messageId, roles);
      return;
    }

    if (!config.mediaOnlyChannelIds.includes(channelId)) return;
    if (roles.some((r) => config.exemptRoleIds.includes(r))) return;
    const text = event.content ?? "";
    const media = (event.attachments?.length ?? 0) > 0 || (event.stickers ?? 0) > 0 || hasLink(text);
    // An empty message is what Discord sends without the Message Content intent: leave it.
    if (media || !text.trim()) return;
    try {
      await rt.rest.deleteMessage(channelId, event.messageId);
      rt.problems.clear("permissions", `channel:${channelId}`);
    } catch (err) {
      if (!(err instanceof DiscordApiError && err.status === 404)) {
        rt.problems.report({ area: "permissions", source: `channel:${channelId}`, error: err, hint: "Media-only channels need Manage Messages." });
      }
      return;
    }
    if (!config.mediaOnlyNotice) return;
    const now = rt.now().getTime();
    const last = Number((await rt.kv.get(`notice:${event.user.id}`)) ?? 0);
    if (now - last < 30_000) return;
    await rt.kv.set(`notice:${event.user.id}`, now);
    try {
      const sent = await rt.rest.sendMessage(channelId, clip(rt.t("<@{who}>, this channel is for images, files and links only.", { who: event.user.id })));
      if (sent.id) await rt.schedule.at(new Date(now + NOTICE_SECONDS * 1000), { channelId, messageId: sent.id }, `rm:${sent.id}`);
    } catch (err) {
      rt.logger.warn("Channel rules: the notice was refused", { message: messageOf(err) });
    }
  },

  async onSchedule(key, payload, config, rt) {
    if (key.startsWith("ad:")) return runAutoDelete(rt, config, payload);
    if (key.startsWith("rm:") && isId(payload.channelId) && isId(payload.messageId)) {
      await rt.rest.deleteMessage(payload.channelId, payload.messageId).catch(() => undefined);
    }
  },
});

// ── Nicknames ───────────────────────────────────────────────────────────────────────────────────

/** Characters that show nothing (or reorder text), used to hide or fake names. */
function isInvisible(c: number): boolean {
  return (
    c === 0x00ad ||
    c === 0x034f ||
    c === 0x115f ||
    c === 0x1160 ||
    c === 0x180e ||
    (c >= 0x200b && c <= 0x200c) ||
    (c >= 0x200e && c <= 0x200f) ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2060 && c <= 0x2064) ||
    (c >= 0x2066 && c <= 0x2069) ||
    c === 0x2800 ||
    c === 0x3164 ||
    c === 0xfeff ||
    c === 0xffa0 ||
    (c >= 0xe0000 && c <= 0xe007f)
  );
}

/** "Fancy" letters with a plain form under NFKC: math alphanumerics, fullwidth, circled, letterlike. */
function isFancy(c: number): boolean {
  return (c >= 0x1d400 && c <= 0x1d7ff) || (c >= 0xff01 && c <= 0xff5e) || (c >= 0x2460 && c <= 0x24ff) || (c >= 0x2100 && c <= 0x214f) || (c >= 0x1f130 && c <= 0x1f149);
}

export interface NameRules {
  dehoist: boolean;
  dehoistDigits: boolean;
  sanitize: boolean;
}

/** Discord's longest nickname. */
const NICK_MAX = 32;

/**
 * A display name made fit: sanitized (zalgo marks and invisible characters out, fancy letters to
 * plain ones), then dehoisted (leading characters that sort before "0", digits too when asked).
 * Empty when nothing is left.
 */
export function cleanName(name: string, rules: NameRules): string {
  let s = name;
  if (rules.sanitize) {
    const chars = [...s.normalize("NFC")];
    let out = "";
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const c = ch.codePointAt(0)!;
      if (isCombiningMark(c) || isInvisible(c)) continue;
      // A joiner stays only inside an emoji sequence, between two non-ASCII characters.
      if (c === 0x200d) {
        const prev = [...out].at(-1)?.codePointAt(0) ?? 0;
        const next = chars[i + 1]?.codePointAt(0) ?? 0;
        if (prev < 0x2000 || next < 0x2000) continue;
      }
      out += isFancy(c) ? ch.normalize("NFKC") : ch;
    }
    s = out.split(/\s+/).filter(Boolean).join(" ");
  }
  if (rules.dehoist) {
    const chars = [...s];
    let i = 0;
    while (i < chars.length) {
      const c = chars[i].codePointAt(0)!;
      if (c < 0x30 || (rules.dehoistDigits && c <= 0x39)) i++;
      else break;
    }
    s = chars.slice(i).join("");
  }
  return [...s.trim()].slice(0, NICK_MAX).join("").trim();
}

const NicknamesConfig = z
  .object({
    dehoist: z.boolean().default(true).meta({ title: "Dehoist", description: "Strip ! \" # $ % & ' ( ) * + , - . / and spaces from the start of names" }),
    dehoistDigits: z.boolean().default(false).meta({ title: "Dehoist digits too", description: "Names starting with 0-9" }),
    sanitize: z.boolean().default(true).meta({
      title: "Sanitize",
      description: "Remove zalgo and invisible characters; turn 𝐟𝐚𝐧𝐜𝐲 and ｆｕｌｌｗｉｄｔｈ letters into plain ones",
    }),
    fallbackName: z
      .string()
      .min(1)
      .max(NICK_MAX)
      .refine((s) => s.trim() === s && s.codePointAt(0)! >= 0x40, { message: "Start it with a letter, with no spaces around it" })
      .default("Moderated nickname")
      .meta({ title: "Name when nothing is left" }),
    exemptRoleIds: z.array(Snowflake).max(25).default([]).meta({ title: "Exempt role ids" }),
  })
  .strict();
type NicknamesConfig = z.output<typeof NicknamesConfig>;

/** What a member's name should become, or null when it is fine as it is. */
export function fixedName(current: string, config: NameRules & { fallbackName: string }): string | null {
  if (!config.dehoist && !config.sanitize) return null;
  const clean = cleanName(current, config) || config.fallbackName;
  return clean === current ? null : clean;
}

/** Most names edited per member and minute: a guard against a loop with another bot. */
const EDITS_PER_MINUTE = 3;
/** One /dehoist chunk: members read and names changed, then a pause. */
const SWEEP_PAGE = 250;
const SWEEP_EDITS = 20;
const SWEEP_PAUSE_MS = 5000;

async function rename(rt: ModuleRuntime, userId: string, nick: string): Promise<boolean> {
  try {
    await rt.rest.editMember(rt.guildId, userId, { nick }, "Nicknames: dehoist / sanitize");
    rt.problems.clear("permissions", "nicknames:edit");
    return true;
  } catch (err) {
    rt.problems.report({
      area: "permissions",
      source: "nicknames:edit",
      error: err,
      hint: "Nicknames needs Manage Nicknames and a role above the members it renames (never the owner).",
    });
    return false;
  }
}

interface Sweep {
  after: string;
  seen: number;
  changed: number;
}

/**
 * One chunk of /dehoist: a page of members, at most SWEEP_EDITS renames. Gives the totals so far and
 * whether the member list is done.
 */
async function sweepChunk(rt: ModuleRuntime, config: NicknamesConfig, s: Sweep): Promise<{ at: Sweep; done: boolean }> {
  const owner = await rt.rest.getGuildOwner(rt.guildId).catch(() => null);
  const page = await rt.rest.listMembers(rt.guildId, s.after === "0" ? undefined : s.after, SWEEP_PAGE);
  let { seen, changed } = s;
  let edits = 0;
  let last = s.after;
  for (const m of page) {
    // Out of renames for this chunk: the next one starts at this member.
    if (edits >= SWEEP_EDITS) return { at: { after: last, seen, changed }, done: false };
    last = m.id;
    seen++;
    if (m.bot || m.id === owner || m.id === rt.botUserId || m.roles.some((r) => config.exemptRoleIds.includes(r))) continue;
    const current = m.nick ?? m.globalName ?? m.username ?? "";
    if (!current) continue;
    const next = fixedName(current, config);
    if (!next) continue;
    edits++;
    if (await rename(rt, m.id, next)) changed++;
  }
  return { at: { after: last, seen, changed }, done: page.length < SWEEP_PAGE };
}

/** Runs a chunk and schedules the next: the totals when the sweep is over, null while it goes on. */
async function continueSweep(rt: ModuleRuntime, config: NicknamesConfig, s: Sweep, channelId: string | null): Promise<Sweep | null> {
  const { at, done } = await sweepChunk(rt, config, s);
  if (!done) {
    await rt.kv.set("sweep-until", rt.now().getTime() + SWEEP_PAUSE_MS + 120_000);
    await rt.schedule.at(new Date(rt.now().getTime() + SWEEP_PAUSE_MS), { after: at.after, seen: at.seen, changed: at.changed, channelId }, "dehoist-sweep");
    return null;
  }
  await rt.kv.set("sweep-until", 0);
  return at;
}

export const nicknamesModule = defineDcModule({
  id: "nicknames",
  name: "Nicknames",
  description: "Dehoists and sanitizes names as members join or change them; /dehoist sweeps the whole member list.",
  config: NicknamesConfig,
  intents: INTENTS.GUILD_MEMBERS,
  events: ["GUILD_MEMBER_ADD", "GUILD_MEMBER_UPDATE"],
  commands: () => [{ name: "dehoist", description: "Staff: fix hoisted and unreadable names of every member", type: 1, default_member_permissions: permissionBits(["manage_nicknames"]) }],
  plan: () => ({ reply: true, ephemeral: true }),

  async onEvent(event, config, rt) {
    if (event.type !== "GUILD_MEMBER_ADD" && event.type !== "GUILD_MEMBER_UPDATE") return;
    if (!event.user || event.isBot || event.user.id === rt.botUserId) return;
    if ((event.memberRoles ?? []).some((r) => config.exemptRoleIds.includes(r))) return;
    const current = event.member?.nick ?? event.user.name;
    if (!current) return;
    const next = fixedName(current, config);
    // Our own edit comes back as an update whose name is already clean: nothing to do.
    if (!next) return;
    const minute = Math.floor(rt.now().getTime() / 60_000);
    if ((await rt.kv.incr(`edits:${event.user.id}:${minute}`, 1)) > EDITS_PER_MINUTE) return;
    if ((await rt.rest.getGuildOwner(rt.guildId).catch(() => null)) === event.user.id) return;
    await rename(rt, event.user.id, next);
  },

  async onCommand(invocation, config, rt) {
    if (invocation.name !== "dehoist") return null;
    if (!hasPermissions(rt.memberPermissions, ["manage_nicknames"])) return ME(rt.t("You do not have the permission for that."));
    if (!config.dehoist && !config.sanitize) return ME(rt.t("Dehoist and sanitize are both off in the settings."));
    if (Number((await rt.kv.get("sweep-until")) ?? 0) > rt.now().getTime()) return ME(rt.t("A sweep is already running."));
    const done = await continueSweep(rt, config, { after: "0", seen: 0, changed: 0 }, rt.channelId);
    if (!done) return ME(rt.t("Sweeping the member list in the background; I will post the result here."));
    return ME(rt.t("Dehoist finished: {changed} of {seen} names changed.", { changed: done.changed, seen: done.seen }));
  },

  async onSchedule(key, payload, config, rt) {
    if (key !== "dehoist-sweep") return;
    const s: Sweep = { after: isId(payload.after) ? payload.after : "0", seen: Number(payload.seen) || 0, changed: Number(payload.changed) || 0 };
    const channelId = isId(payload.channelId) ? payload.channelId : null;
    const done = await continueSweep(rt, config, s, channelId);
    if (done && channelId) {
      await rt.rest
        .sendMessage(channelId, clip(rt.t("Dehoist finished: {changed} of {seen} names changed.", { changed: done.changed, seen: done.seen })))
        .catch((err) => rt.logger.warn("Nicknames: the sweep result was refused", { message: messageOf(err) }));
    }
  },
});

export const FILTER_MODULES: DcModule[] = [textFiltersModule as DcModule, channelRulesModule as DcModule, nicknamesModule as DcModule];
for (const m of FILTER_MODULES) registerDcModule(m);
