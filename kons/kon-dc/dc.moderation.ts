/**
 * kon-dc — built-in modules for keeping a server in order
 * ============================================================================
 *
 *   moderation  /warn /warnings /clearwarnings /timeout /untimeout /kick /ban (also temporary) /softban
 *               /unban /massban /purge (with filters) /lock /unlock /note /case, numbered cases with
 *               evidence, a log channel, a DM to the member, warning points that can expire, and
 *               automatic steps at N points
 *   automod     Discord's OWN AutoMod rules, set up from settings: banned words, Discord's keyword
 *               presets, invite links, other links (with allowed sites), mention spam and spam.
 *               Discord blocks the messages itself: the bot reads no message text and needs no
 *               privileged intent for it
 *   logs        joins, leaves, bans, unbans, edited, deleted and bulk-deleted messages, roles,
 *               channels, nicknames, timeouts and (opt-in) voice, into one channel
 *   tickets     a panel with "Open a ticket": a private thread per member, closed with a button;
 *               on close, a .txt transcript in a log channel and, if you like, by DM to the member
 *
 * Discord shows the moderation commands only to members with the matching permission
 * (`default_member_permissions`), and the module checks the permission again on every use. With
 * moderator roles set, the commands are registered for everyone and the module checks in code: a
 * member with one of those roles may use them without the Discord permission.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { INTENTS, Snowflake } from "./dc.contract";
import {
  baseVars,
  clip,
  customId,
  defineDcModule,
  duration,
  hasPermissions,
  messageOf,
  permissionBits,
  registerDcModule,
  render,
  type DcEvent,
  type DcModule,
  type ModuleRuntime,
  type Reply,
} from "./dc.modules";
import { DiscordApiError, type MessagePayload, type TranscriptMessage } from "./dc.rest";

const ME = (text: string): Reply => ({ content: clip(text), ephemeral: true });
const idOf = (v: unknown) => (typeof v === "string" && /^\d{15,20}$/.test(v) ? v : null);
const RED = 0xed4245;
const ORANGE = 0xe67e22;
const GREY = 0x99aab5;
const GREEN = 0x57f287;

/** Discord's refusal, said so a moderator knows what to fix. */
function refusal(err: unknown): string {
  if (err instanceof DiscordApiError && err.status === 403) {
    return "Discord refused: my role must be above that member's, with the permission for it.";
  }
  if (err instanceof DiscordApiError && err.status === 404) return "Discord does not know that member here.";
  return "Something went wrong talking to Discord.";
}

// ── Moderation ──────────────────────────────────────────────────────────────────────────────────

const ModerationConfig = z
  .object({
    logChannelId: Snowflake.optional().meta({ title: "Log channel id", description: "Every action is posted there" }),
    dmMember: z.boolean().default(true).meta({ title: "Tell the member by DM" }),
    modRoleIds: z
      .array(Snowflake)
      .max(10)
      .default([])
      .meta({
        title: "Moderator role ids",
        description: "Members with one of these roles may use the moderation commands without the Discord permission. When set, the commands are shown to everyone and checked by the bot",
      }),
    warningsExpireDays: z
      .number()
      .int()
      .min(0)
      .max(3650)
      .default(0)
      .meta({ title: "Warnings expire after (days)", description: "Older warnings stop counting toward the automatic steps. 0 = never" }),
    escalation: z
      .array(
        z
          .object({
            warnings: z.number().int().min(1).max(100).meta({ title: "At this many warning points" }),
            action: z.enum(["timeout", "kick", "ban"]).meta({ title: "Do" }),
            minutes: z.number().int().min(1).max(40_320).optional().meta({ title: "Timeout minutes" }),
          })
          .strict()
      )
      .max(10)
      .default([])
      .meta({ title: "Automatic steps", description: "e.g. 3 warnings → 60 min timeout, 5 → kick" }),
  })
  .strict();
type ModerationConfig = z.output<typeof ModerationConfig>;

interface Case {
  n: number;
  action: string;
  /** Empty for a case about several members (a mass ban) or a channel. */
  userId: string;
  moderatorId: string;
  reason: string;
  at: number;
  /** What else the log line said (`**For:** 30 min`). */
  detail?: string;
  /** Warning points of a warn. */
  points?: number;
  /** The URL of the file a moderator attached as evidence. */
  evidence?: string;
  /** Who last changed the reason, and when. */
  editedBy?: string;
  editedAt?: number;
}

interface CaseMore {
  extra?: string;
  points?: number;
  evidence?: string | null;
  /** Who acted, when it is not the member who ran the command (a schedule: the bot). */
  moderatorId?: string;
}

const BAN_LIKE = new Set(["ban", "tempban", "softban", "massban"]);

async function readCase(rt: ModuleRuntime, n: number): Promise<Case | null> {
  const raw = await rt.kv.get(`case:${n}`);
  if (typeof raw !== "string" || !raw) return null;
  try {
    const c = JSON.parse(raw) as Case;
    return c && typeof c.n === "number" ? c : null;
  } catch {
    return null;
  }
}

/** Posts in the moderation log channel; a refusal is logged, never thrown. */
async function postLog(rt: ModuleRuntime, config: ModerationConfig, embed: Record<string, unknown>) {
  if (!config.logChannelId) return;
  await rt.rest
    .sendMessage(config.logChannelId, { embeds: [{ ...embed, timestamp: rt.now().toISOString() }] })
    .catch((err) => {
      rt.logger.warn("Moderation: the log channel refused", { message: messageOf(err) });
      rt.problems.report({ area: "permissions", source: `channel:${config.logChannelId}`, error: err, message: "Moderation: the log channel refused a message" });
    });
}

async function recordCase(rt: ModuleRuntime, config: ModerationConfig, action: string, userId: string, reason: string, more: CaseMore | string = {}): Promise<Case> {
  const m: CaseMore = typeof more === "string" ? { extra: more } : more;
  const n = await rt.kv.incr("case-seq", 1);
  const c: Case = {
    n,
    action,
    userId,
    moderatorId: m.moderatorId ?? rt.user?.id ?? "",
    reason: reason.slice(0, 400),
    at: rt.now().getTime(),
    ...(m.extra ? { detail: m.extra.slice(0, 600) } : {}),
    ...(m.points !== undefined ? { points: m.points } : {}),
    ...(m.evidence ? { evidence: m.evidence } : {}),
  };
  await rt.kv.set(`case:${n}`, JSON.stringify(c));
  if (userId) rt.emit("dc:moderation:action", { guildId: rt.guildId, userId, action, moderatorId: c.moderatorId, caseId: n });
  const lines = [
    ...(userId ? [`**Member:** <@${userId}>`] : []),
    `**By:** ${c.moderatorId ? `<@${c.moderatorId}>` : "—"}`,
    `**Reason:** ${c.reason || "—"}`,
    ...(m.extra ? [m.extra] : []),
    ...(c.evidence ? [`**Evidence:** ${c.evidence}`] : []),
  ];
  const color = BAN_LIKE.has(action) ? RED : action === "warn" ? ORANGE : GREY;
  await postLog(rt, config, { title: `Case #${n} · ${action}`, description: clip(lines.join("\n"), 4000), color });
  return c;
}

/**
 * The evidence attached to a command (an attachment option, type 11). Discord sends the option's
 * value as the attachment's id and the file in `resolved.attachments`; the module keeps the URL
 * when it gets one (only Discord's CDN), and nothing for a bare id.
 */
function evidenceOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (url.length > 600) return null;
  return url.startsWith("https://cdn.discordapp.com/") || url.startsWith("https://media.discordapp.net/") ? url : null;
}

// ── Warning points ──

interface WarnEntry {
  at: number;
  points: number;
}

/** Dated warnings kept per member; older ones still count but can no longer expire. */
const WARN_LOG_MAX = 200;

function warnLog(raw: unknown): WarnEntry[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list)
      ? list.filter((e): e is WarnEntry => !!e && typeof (e as WarnEntry).at === "number" && typeof (e as WarnEntry).points === "number")
      : [];
  } catch {
    return [];
  }
}

/**
 * A member's active warning points. `warns:<id>` stays the counter (the points that still count),
 * as before; `warnlog:<id>` dates each warning so that, with `warningsExpireDays`, the expired ones
 * are taken off the counter. Warnings from before the log have no date and keep counting until
 * /clearwarnings.
 */
async function activeWarnings(rt: ModuleRuntime, config: ModerationConfig, userId: string): Promise<number> {
  if (config.warningsExpireDays > 0) {
    const key = `warnlog:${userId}`;
    const raw = await rt.kv.get(key);
    const log = warnLog(raw);
    const cutoff = rt.now().getTime() - config.warningsExpireDays * 86_400_000;
    const expired = log.filter((e) => e.at <= cutoff).reduce((sum, e) => sum + e.points, 0);
    if (expired > 0) {
      const kept = JSON.stringify(log.filter((e) => e.at > cutoff));
      // Claimed in one write, so two readers never take the same points off twice.
      const claimed = rt.kv.swap ? await rt.kv.swap(key, raw, kept) : (await rt.kv.set(key, kept), true);
      if (claimed && (await rt.kv.incr(`warns:${userId}`, -expired)) < 0) await rt.kv.set(`warns:${userId}`, 0);
    }
  }
  return Math.max(0, Number((await rt.kv.get(`warns:${userId}`)) ?? 0) || 0);
}

/** Adds a warning: the active points before and after. */
async function addWarning(rt: ModuleRuntime, config: ModerationConfig, userId: string, points: number): Promise<{ before: number; count: number }> {
  await activeWarnings(rt, config, userId);
  const count = await rt.kv.incr(`warns:${userId}`, points);
  const key = `warnlog:${userId}`;
  const log = warnLog(await rt.kv.get(key));
  log.push({ at: rt.now().getTime(), points });
  await rt.kv.set(key, JSON.stringify(log.slice(-WARN_LOG_MAX)));
  return { before: count - points, count };
}

// ── Mod notes ──

interface ModNote {
  by: string;
  at: number;
  text: string;
}

const NOTES_MAX = 25;

function notesOf(raw: unknown): ModNote[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((n): n is ModNote => !!n && typeof (n as ModNote).text === "string") : [];
  } catch {
    return [];
  }
}

async function tell(rt: ModuleRuntime, config: ModerationConfig, userId: string, text: string) {
  if (!config.dmMember) return;
  try {
    await rt.rest.sendMessage(await rt.rest.openDm(userId), clip(text));
  } catch {
    /* closed DMs */
  }
}

/**
 * Discord only checks the BOT's place in the role order, never the moderator's: a member with
 * Kick Members could remove an administrator who sits above them whenever the bot ranks higher.
 * So the moderator has to outrank the target (the server's owner outranks everyone, and nobody
 * acts on the owner, on themselves or on the bot). Returns the refusal, or null when it is allowed.
 */
async function refuseUnlessOutranks(rt: ModuleRuntime, target: string): Promise<string | null> {
  return (await outranker(rt))(target);
}

/** The same check for many targets: the owner and the roles are read once. */
async function outranker(rt: ModuleRuntime): Promise<(target: string) => Promise<string | null>> {
  const me = rt.user?.id;
  if (!me) return async () => rt.t("You do not have the permission for that.");
  const owner = await rt.rest.getGuildOwner(rt.guildId);
  let roles: Awaited<ReturnType<typeof rt.rest.listRoles>> | null = null;
  return async (target) => {
    if (target === me) return rt.t("You cannot do that to yourself.");
    if (target === owner) return rt.t("You cannot do that to the server's owner.");
    if (rt.botUserId && target === rt.botUserId) return rt.t("I will not do that to myself.");
    if (me === owner) return null;
    roles ??= await rt.rest.listRoles(rt.guildId);
    const list = roles;
    const place = (ids: string[]) => Math.max(0, ...list.filter((r) => ids.includes(r.id)).map((r) => r.position));
    // Someone who left (a ban by id) has no roles to compare.
    const theirs = await rt.rest.getMember(rt.guildId, target).then((m) => m.roles, () => [] as string[]);
    if (place(theirs) >= place(rt.memberRoles)) return rt.t("Their highest role is not below yours.");
    return null;
  };
}

async function timeoutMember(rt: ModuleRuntime, userId: string, minutes: number, reason: string) {
  const until = minutes > 0 ? new Date(rt.now().getTime() + minutes * 60_000).toISOString() : null;
  await rt.rest.editMember(rt.guildId, userId, { communicationDisabledUntil: until }, reason);
}

const memberOpt = { name: "member", description: "Who", type: 6, required: true };
const reasonOpt = { name: "reason", description: "Why (shown in the log and the audit log)", type: 3, max_length: 400 };
const evidenceOpt = { name: "evidence", description: "A screenshot or file kept with the case", type: 11 };
const deleteHoursOpt = { name: "delete_hours", description: "Delete their messages of the last N hours", type: 4, min_value: 0, max_value: 168 };

const PERMS = {
  moderate: permissionBits(["moderate_members"]),
  kick: permissionBits(["kick_members"]),
  ban: permissionBits(["ban_members"]),
  messages: permissionBits(["manage_messages"]),
  channels: permissionBits(["manage_channels"]),
};

type Needed = Parameters<typeof hasPermissions>[1];

/** The Discord permission each command needs (the others: Moderate Members). */
const NEED: Record<string, Needed> = {
  kick: ["kick_members"],
  ban: ["ban_members"],
  softban: ["ban_members"],
  unban: ["ban_members"],
  massban: ["ban_members"],
  purge: ["manage_messages"],
  slowmode: ["manage_messages"],
  lock: ["manage_channels"],
  unlock: ["manage_channels"],
};

/** The permission, or one of the server's moderator roles. */
function mayModerate(rt: ModuleRuntime, config: ModerationConfig, required: Needed): boolean {
  if (config.modRoleIds.some((r) => rt.memberRoles.includes(r))) return true;
  return hasPermissions(rt.memberPermissions, required);
}

/** What @everyone loses in a locked channel: Send Messages, Add Reactions, Send in Threads, Create Public Threads. */
export const LOCK_BITS = (1n << 11n) | (1n << 6n) | (1n << 38n) | (1n << 35n);

const bits = (v: string | undefined) => {
  try {
    return BigInt(v ?? "0");
  } catch {
    return 0n;
  }
};

const MASSBAN_MAX = 50;
const MASSBAN_TTL_MS = 15 * 60_000;

/** User ids separated by spaces or commas (a mention `<@id>` counts): the ids, and how many words were not ids. */
export function parseIds(text: string): { ids: string[]; invalid: number } {
  const ids = new Set<string>();
  let invalid = 0;
  for (const raw of text.slice(0, 3000).split(/[\s,]+/)) {
    if (!raw) continue;
    const word = raw.startsWith("<@") && raw.endsWith(">") ? raw.slice(raw.startsWith("<@!") ? 3 : 2, -1) : raw;
    if (/^\d{15,20}$/.test(word)) ids.add(word);
    else invalid++;
  }
  return { ids: [...ids], invalid };
}

interface PurgeFilter {
  from: string | null;
  bots: boolean;
  links: boolean;
  contains: string;
  attachments: boolean;
}

/** Pages read at most to find messages that match the filters. */
const PURGE_PAGES = 3;

/** The latest messages here that fit the filters (younger than Discord's two weeks for bulk deletes). */
async function purgeIds(rt: ModuleRuntime, channelId: string, want: number, f: PurgeFilter): Promise<string[]> {
  const twoWeeks = rt.now().getTime() - 13.5 * 86_400_000;
  if (!f.bots && !f.links && !f.contains && !f.attachments) {
    const recent = await rt.rest.recentMessages(channelId, 100);
    return recent
      .filter((m) => (!f.from || m.authorId === f.from) && Date.parse(m.timestamp) > twoWeeks)
      .slice(0, want)
      .map((m) => m.id);
  }
  // Content and files are only on full messages: read pages of them (plain text search, no regex).
  const needle = f.contains.toLowerCase();
  const out: string[] = [];
  let before: string | undefined;
  for (let page = 0; page < PURGE_PAGES && out.length < want; page++) {
    const list = await rt.rest.messagePage(channelId, 100, before);
    for (const m of list) {
      if (Date.parse(m.timestamp) <= twoWeeks) return out;
      const text = m.content.toLowerCase();
      const fits =
        (!f.from || m.authorId === f.from) &&
        (!f.bots || m.bot) &&
        (!f.links || text.includes("http://") || text.includes("https://") || text.includes("discord.gg/")) &&
        (!needle || text.includes(needle)) &&
        (!f.attachments || m.attachments.length > 0);
      if (fits) out.push(m.id);
      if (out.length >= want) break;
    }
    if (list.length < 100) break;
    before = list[list.length - 1].id;
  }
  return out;
}

interface PendingMassban {
  by: string;
  ids: string[];
  reason: string;
  at: number;
}

function pendingMassban(raw: unknown): PendingMassban | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<PendingMassban>;
    return typeof p.by === "string" && Array.isArray(p.ids) && typeof p.at === "number" ? { by: p.by, ids: p.ids.map(String), reason: String(p.reason ?? ""), at: p.at } : null;
  } catch {
    return null;
  }
}

export const moderationModule = defineDcModule({
  id: "moderation",
  name: "Moderation",
  description:
    "/warn /warnings /timeout /kick /ban /softban /unban /massban /purge /lock /unlock /note /case with numbered cases and evidence, a log channel, a DM to the member, moderator roles, and automatic steps at N warning points.",
  config: ModerationConfig,
  intents: 0,
  events: [],
  commands: (config) => {
    // With moderator roles, Discord must show the commands to everyone: the module checks instead.
    const perm = (bitfield: string) => (config.modRoleIds.length ? {} : { default_member_permissions: bitfield });
    const caseNumber = { name: "number", description: "The case number", type: 4, required: true, min_value: 1 };
    return [
      {
        name: "warn",
        description: "Warn a member",
        type: 1,
        ...perm(PERMS.moderate),
        options: [memberOpt, { ...reasonOpt, required: true }, { name: "points", description: "Warning points (1 if empty)", type: 4, min_value: 1, max_value: 10 }, evidenceOpt],
      },
      { name: "warnings", description: "A member's warnings", type: 1, ...perm(PERMS.moderate), options: [memberOpt] },
      { name: "clearwarnings", description: "Forget a member's warnings", type: 1, ...perm(PERMS.moderate), options: [memberOpt] },
      {
        name: "timeout",
        description: "Time a member out",
        type: 1,
        ...perm(PERMS.moderate),
        options: [memberOpt, { name: "minutes", description: "How long (up to 28 days)", type: 4, required: true, min_value: 1, max_value: 40_320 }, reasonOpt, evidenceOpt],
      },
      { name: "untimeout", description: "Lift a timeout", type: 1, ...perm(PERMS.moderate), options: [memberOpt] },
      { name: "kick", description: "Remove a member", type: 1, ...perm(PERMS.kick), options: [memberOpt, reasonOpt, evidenceOpt] },
      {
        name: "ban",
        description: "Ban a member",
        type: 1,
        ...perm(PERMS.ban),
        options: [
          memberOpt,
          reasonOpt,
          deleteHoursOpt,
          { name: "duration", description: "Minutes until the ban ends by itself (empty = for good)", type: 4, min_value: 1, max_value: 525_600 },
          evidenceOpt,
        ],
      },
      {
        name: "softban",
        description: "Ban and unban at once, to delete a member's messages",
        type: 1,
        ...perm(PERMS.ban),
        options: [memberOpt, reasonOpt, { ...deleteHoursOpt, description: "Delete their messages of the last N hours (24 if empty)" }, evidenceOpt],
      },
      {
        name: "unban",
        description: "Lift a ban",
        type: 1,
        ...perm(PERMS.ban),
        options: [{ name: "user_id", description: "The user's id", type: 3, required: true, min_length: 15, max_length: 20 }, reasonOpt],
      },
      {
        name: "massban",
        description: "Ban many accounts by id, after a confirmation",
        type: 1,
        ...perm(PERMS.ban),
        options: [{ name: "ids", description: "Up to 50 user ids, separated by spaces or commas", type: 3, required: true, max_length: 1500 }, reasonOpt],
      },
      {
        name: "slowmode",
        description: "Seconds between two messages of a member here",
        type: 1,
        ...perm(PERMS.messages),
        options: [{ name: "seconds", description: "0 = off, up to 21600", type: 4, required: true, min_value: 0, max_value: 21600 }],
      },
      {
        name: "purge",
        description: "Delete the latest messages here",
        type: 1,
        ...perm(PERMS.messages),
        options: [
          { name: "count", description: "How many (up to 100)", type: 4, required: true, min_value: 1, max_value: 100 },
          { name: "member", description: "Only theirs", type: 6 },
          { name: "bots", description: "Only messages from bots", type: 5 },
          { name: "links", description: "Only messages with links", type: 5 },
          { name: "contains", description: "Only messages with this text", type: 3, max_length: 100 },
          { name: "attachments", description: "Only messages with files", type: 5 },
        ],
      },
      {
        name: "lock",
        description: "Stop @everyone from writing in a channel",
        type: 1,
        ...perm(PERMS.channels),
        options: [{ name: "channel", description: "Which channel (this one if empty)", type: 7, channel_types: [0, 5, 15] }, reasonOpt],
      },
      {
        name: "unlock",
        description: "Let @everyone write in a channel again",
        type: 1,
        ...perm(PERMS.channels),
        options: [{ name: "channel", description: "Which channel (this one if empty)", type: 7, channel_types: [0, 5, 15] }],
      },
      {
        name: "note",
        description: "Private staff notes on a member",
        type: 1,
        ...perm(PERMS.moderate),
        options: [
          { name: "add", description: "Add a note", type: 1, options: [memberOpt, { name: "text", description: "The note", type: 3, required: true, max_length: 500 }] },
          { name: "list", description: "A member's notes", type: 1, options: [memberOpt] },
        ],
      },
      {
        // Its own command: /note keeps its shape (add, list) for the members who know it.
        name: "note-delete",
        description: "Delete a staff note on a member, or all of them",
        type: 1,
        ...perm(PERMS.moderate),
        options: [
          memberOpt,
          { name: "number", description: "Which note, as /note list numbers them", type: 4, min_value: 1, max_value: NOTES_MAX },
          { name: "all", description: "Delete all of the member's notes", type: 5 },
        ],
      },
      {
        name: "case",
        description: "Moderation cases",
        type: 1,
        ...perm(PERMS.moderate),
        options: [
          { name: "view", description: "Show a case", type: 1, options: [caseNumber] },
          { name: "reason", description: "Change a case's reason", type: 1, options: [caseNumber, { name: "text", description: "The new reason", type: 3, required: true, max_length: 400 }] },
        ],
      },
    ];
  },
  plan: (target) => (target.kind === "component" ? { update: true, ephemeral: true } : { reply: true, ephemeral: true }),

  async onCommand(invocation, config, rt) {
    if (!rt.user) return null;
    const required = NEED[invocation.name] ?? ["moderate_members"];
    if (!mayModerate(rt, config, required)) return ME(rt.t("You do not have the permission for that."));
    const target = idOf(invocation.options.member);
    const reason = String(invocation.options.reason ?? "").slice(0, 400);
    const by = `${rt.user.name}: ${reason || "no reason"}`;
    const evidence = evidenceOf(invocation.options.evidence);
    const now = rt.now().getTime();

    try {
      switch (invocation.name) {
        case "warn": {
          if (!target) return ME(rt.t("Pick a member."));
          const blocked = await refuseUnlessOutranks(rt, target);
          if (blocked) return ME(blocked);
          const points = Math.min(10, Math.max(1, Math.trunc(Number(invocation.options.points ?? 1)) || 1));
          const { before, count } = await addWarning(rt, config, target, points);
          const c = await recordCase(rt, config, "warn", target, reason, { extra: `**Warnings:** ${count}${points > 1 ? ` (+${points})` : ""}`, points, evidence });
          await tell(rt, config, target, `You were warned in the server: ${reason}`);
          // The highest step crossed by this warning (points can jump over a step).
          const step = [...config.escalation].sort((a, b) => b.warnings - a.warnings).find((e) => e.warnings > before && e.warnings <= count);
          let after = "";
          if (step) {
            if (step.action === "timeout") await timeoutMember(rt, target, step.minutes ?? 60, `${count} warnings`);
            else if (step.action === "kick") await rt.rest.kick(rt.guildId, target, `${count} warnings`);
            else await rt.rest.ban(rt.guildId, target, `${count} warnings`);
            await recordCase(rt, config, step.action, target, `Automatic: ${count} warnings`);
            after = ` ${rt.t("They reached {count} warnings: {action}.", { count, action: `${rt.t(step.action)}${step.action === "timeout" ? ` ${duration((step.minutes ?? 60) * 60)}` : ""}` })}`;
          }
          const said =
            points > 1
              ? rt.t("Case #{n}: <@{who}> warned with {points} points ({count} so far).", { n: c.n, who: target, points, count })
              : rt.t("Case #{n}: <@{who}> warned ({count} so far).", { n: c.n, who: target, count });
          return ME(`${said}${after}`);
        }
        case "warnings": {
          if (!target) return ME(rt.t("Pick a member."));
          const count = await activeWarnings(rt, config, target);
          return ME(rt.t(count === 1 ? "<@{who}> has {n} warning." : "<@{who}> has {n} warnings.", { who: target, n: count }));
        }
        case "clearwarnings": {
          if (!target) return ME(rt.t("Pick a member."));
          await rt.kv.set(`warns:${target}`, 0);
          await rt.kv.set(`warnlog:${target}`, "[]");
          await recordCase(rt, config, "clear warnings", target, reason);
          return ME(rt.t("<@{who}>'s warnings are cleared.", { who: target }));
        }
        case "timeout": {
          if (!target) return ME(rt.t("Pick a member."));
          const blocked = await refuseUnlessOutranks(rt, target);
          if (blocked) return ME(blocked);
          const minutes = Math.min(40_320, Math.max(1, Math.trunc(Number(invocation.options.minutes))));
          await timeoutMember(rt, target, minutes, by);
          const c = await recordCase(rt, config, "timeout", target, reason, { extra: `**For:** ${duration(minutes * 60)}`, evidence });
          await tell(rt, config, target, `You were timed out for ${duration(minutes * 60)}: ${reason || "no reason given"}`);
          return ME(rt.t("Case #{n}: <@{who}> timed out for {time}.", { n: c.n, who: target, time: duration(minutes * 60) }));
        }
        case "untimeout": {
          if (!target) return ME(rt.t("Pick a member."));
          await timeoutMember(rt, target, 0, by);
          const c = await recordCase(rt, config, "untimeout", target, reason);
          return ME(rt.t("Case #{n}: <@{who}> can talk again.", { n: c.n, who: target }));
        }
        case "kick": {
          if (!target) return ME(rt.t("Pick a member."));
          const blocked = await refuseUnlessOutranks(rt, target);
          if (blocked) return ME(blocked);
          await tell(rt, config, target, `You were removed from the server: ${reason || "no reason given"}`);
          await rt.rest.kick(rt.guildId, target, by);
          const c = await recordCase(rt, config, "kick", target, reason, { evidence });
          return ME(rt.t("Case #{n}: <@{who}> was removed.", { n: c.n, who: target }));
        }
        case "ban": {
          if (!target) return ME(rt.t("Pick a member."));
          const blocked = await refuseUnlessOutranks(rt, target);
          if (blocked) return ME(blocked);
          const minutes = invocation.options.duration === undefined ? 0 : Math.min(525_600, Math.max(1, Math.trunc(Number(invocation.options.duration)) || 1));
          await tell(
            rt,
            config,
            target,
            minutes ? `You were banned from the server for ${duration(minutes * 60)}: ${reason || "no reason given"}` : `You were banned from the server: ${reason || "no reason given"}`
          );
          await rt.rest.ban(rt.guildId, target, by, Math.min(168, Math.max(0, Number(invocation.options.delete_hours ?? 0))) * 3600);
          if (minutes) {
            // A schedule survives restarts: onSchedule lifts the ban.
            const until = now + minutes * 60_000;
            await rt.schedule.at(new Date(until), { userId: target }, `unban-${target}`);
            const c = await recordCase(rt, config, "tempban", target, reason, { extra: `**For:** ${duration(minutes * 60)} · <t:${Math.floor(until / 1000)}:f>`, evidence });
            return ME(rt.t("Case #{n}: <@{who}> was banned for {time}.", { n: c.n, who: target, time: duration(minutes * 60) }));
          }
          // A ban for good replaces a temporary one.
          await rt.schedule.cancel(`unban-${target}`);
          const c = await recordCase(rt, config, "ban", target, reason, { evidence });
          return ME(rt.t("Case #{n}: <@{who}> was banned.", { n: c.n, who: target }));
        }
        case "softban": {
          if (!target) return ME(rt.t("Pick a member."));
          const blocked = await refuseUnlessOutranks(rt, target);
          if (blocked) return ME(blocked);
          const hours = Math.min(168, Math.max(0, Math.trunc(Number(invocation.options.delete_hours ?? 24)) || 0));
          await tell(rt, config, target, rt.t("You were removed from the server and your recent messages were deleted: {reason}", { reason: reason || "—" }));
          await rt.rest.ban(rt.guildId, target, by, hours * 3600);
          let lifted = true;
          try {
            await rt.rest.unban(rt.guildId, target, `Softban: ${by}`.slice(0, 500));
          } catch (err) {
            lifted = false;
            rt.logger.warn("Moderation: a softban could not lift its ban", { message: messageOf(err) });
            rt.problems.report({ area: "permissions", source: `softban:${target}`, error: err, message: "A softban could not lift its ban", hint: "Lift it with /unban" });
          }
          const c = await recordCase(rt, config, "softban", target, reason, { extra: `**Messages deleted:** ${hours} h`, evidence });
          return ME(
            lifted
              ? rt.t("Case #{n}: <@{who}> was softbanned: removed, with their messages of the last {hours} h deleted.", { n: c.n, who: target, hours })
              : rt.t("Case #{n}: <@{who}> was banned, but I could not lift the ban: use /unban.", { n: c.n, who: target })
          );
        }
        case "unban": {
          // A string, not a member option: someone banned is not in the server.
          const id = idOf(String(invocation.options.user_id ?? "").trim());
          if (!id) return ME(rt.t("That is not a user id (15 to 20 digits)."));
          try {
            await rt.rest.unban(rt.guildId, id, by);
          } catch (err) {
            if (err instanceof DiscordApiError && err.status === 404) return ME(rt.t("<@{who}> is not banned here.", { who: id }));
            throw err;
          }
          await rt.schedule.cancel(`unban-${id}`);
          const c = await recordCase(rt, config, "unban", id, reason);
          return ME(rt.t("Case #{n}: <@{who}> was unbanned.", { n: c.n, who: id }));
        }
        case "massban": {
          const { ids, invalid } = parseIds(String(invocation.options.ids ?? ""));
          if (!ids.length) return ME(rt.t("Give me user ids, separated by spaces or commas."));
          if (ids.length > MASSBAN_MAX) return ME(rt.t("Up to {max} ids at once.", { max: MASSBAN_MAX }));
          const seq = await rt.kv.incr("massban-seq", 1);
          await rt.kv.set(`massban:${seq}`, JSON.stringify({ by: rt.user.id, ids, reason, at: now }));
          const skipped = invalid ? ` ${rt.t("{n} words were not user ids and are left out.", { n: invalid })}` : "";
          return {
            content: clip(`${rt.t("Ban {n} accounts? Nothing happens until you confirm.", { n: ids.length })}${skipped}`),
            components: [
              {
                type: 1,
                components: [
                  { type: 2, style: 4, label: rt.t("Ban them"), custom_id: customId("moderation", `massban-ok-${seq}`) },
                  { type: 2, style: 2, label: rt.t("Cancel"), custom_id: customId("moderation", `massban-no-${seq}`) },
                ],
              },
            ],
            ephemeral: true,
          };
        }
        case "slowmode": {
          if (!rt.channelId) return ME(rt.t("Run it in a channel."));
          const seconds = Math.max(0, Math.min(21600, Math.trunc(Number(invocation.options.seconds ?? 0))));
          await rt.rest.editChannel(rt.channelId, { slowmode: seconds });
          return ME(seconds ? rt.t("Slowmode: one message every {time}.", { time: duration(seconds) }) : rt.t("Slowmode off."));
        }
        case "purge": {
          if (!rt.channelId) return ME(rt.t("Run it in a channel."));
          const want = Math.min(100, Math.max(1, Math.trunc(Number(invocation.options.count))));
          const from = idOf(invocation.options.member);
          const ids = await purgeIds(rt, rt.channelId, want, {
            from,
            bots: invocation.options.bots === true,
            links: invocation.options.links === true,
            contains: String(invocation.options.contains ?? "").trim().slice(0, 100),
            attachments: invocation.options.attachments === true,
          });
          await rt.rest.bulkDelete(rt.channelId, ids);
          await recordCase(rt, config, "purge", from ?? rt.user.id, `${ids.length} messages in <#${rt.channelId}>`);
          return ME(rt.t(ids.length === 1 ? "Deleted {n} message." : "Deleted {n} messages.", { n: ids.length }));
        }
        case "lock":
        case "unlock": {
          const channelId = idOf(invocation.options.channel) ?? rt.channelId;
          if (!channelId) return ME(rt.t("Run it in a channel."));
          const key = `lock:${channelId}`;
          const saved = await rt.kv.get(key);
          if (invocation.name === "lock") {
            if (typeof saved === "string" && saved) return ME(rt.t("<#{channel}> is already locked.", { channel: channelId }));
            const ch = await rt.rest.getChannel(channelId);
            if (ch.guildId && ch.guildId !== rt.guildId) return ME(rt.t("Run it in a channel."));
            // @everyone's role id is the server's id. Its overwrite is kept to be put back exactly.
            const ow = ch.overwrites.find((o) => o.id === rt.guildId);
            const allow = bits(ow?.allow);
            const deny = bits(ow?.deny);
            await rt.kv.set(key, JSON.stringify({ had: !!ow, allow: String(allow), deny: String(deny) }));
            try {
              await rt.rest.setChannelPermission(channelId, rt.guildId, 0, String(allow & ~LOCK_BITS), String(deny | LOCK_BITS));
            } catch (err) {
              await rt.kv.set(key, "");
              throw err;
            }
            await rt.rest.sendMessage(channelId, clip(`🔒 ${rt.t("This channel is locked.")}${reason ? ` ${reason}` : ""}`)).catch(() => undefined);
            await postLog(rt, config, { title: "Channel locked", description: clip(`<#${channelId}> · <@${rt.user.id}>${reason ? `\n**Reason:** ${reason}` : ""}`, 4000), color: ORANGE });
            return ME(rt.t("<#{channel}> is locked.", { channel: channelId }));
          }
          if (typeof saved !== "string" || !saved) return ME(rt.t("<#{channel}> is not locked.", { channel: channelId }));
          let before: { had?: boolean; allow?: string; deny?: string } = {};
          try {
            before = JSON.parse(saved) as { had?: boolean; allow?: string; deny?: string };
          } catch {
            /* a broken entry: open the channel by removing @everyone's overwrite */
          }
          // No overwrite before the lock: remove the one the lock made, so the channel is as it was.
          if (before.had === true) await rt.rest.setChannelPermission(channelId, rt.guildId, 0, String(bits(before.allow)), String(bits(before.deny)));
          else await rt.rest.deleteChannelPermission(channelId, rt.guildId);
          await rt.kv.set(key, "");
          await rt.rest.sendMessage(channelId, clip(`🔓 ${rt.t("This channel is open again.")}`)).catch(() => undefined);
          await postLog(rt, config, { title: "Channel unlocked", description: `<#${channelId}> · <@${rt.user.id}>`, color: GREEN });
          return ME(rt.t("<#{channel}> is unlocked.", { channel: channelId }));
        }
        case "note": {
          if (!target) return ME(rt.t("Pick a member."));
          const key = `notes:${target}`;
          const notes = notesOf(await rt.kv.get(key));
          if (invocation.subcommand === "add") {
            const text = String(invocation.options.text ?? "").trim().slice(0, 500);
            if (!text) return ME(rt.t("A note needs some text."));
            notes.push({ by: rt.user.id, at: now, text });
            const kept = notes.slice(-NOTES_MAX);
            await rt.kv.set(key, JSON.stringify(kept));
            return ME(rt.t("Note saved on <@{who}> ({n} in all). Only the staff sees it.", { who: target, n: kept.length }));
          }
          if (!notes.length) return ME(rt.t("<@{who}> has no notes.", { who: target }));
          const lines = notes.map((x, i) => `**${i + 1}.** <t:${Math.floor(x.at / 1000)}:d> · <@${x.by}>: ${x.text}`);
          return { embeds: [{ title: rt.t("Staff notes ({n})", { n: notes.length }), description: clip(`<@${target}>\n\n${lines.join("\n")}`, 4000), color: GREY }], ephemeral: true };
        }
        case "note-delete": {
          if (!target) return ME(rt.t("Pick a member."));
          const key = `notes:${target}`;
          const notes = notesOf(await rt.kv.get(key));
          if (!notes.length) return ME(rt.t("<@{who}> has no notes.", { who: target }));
          if (invocation.options.all === true) {
            await rt.kv.set(key, "");
            await postLog(rt, config, { title: "Staff notes deleted", description: `<@${target}> · ${notes.length} · <@${rt.user.id}>`, color: GREY });
            return ME(rt.t("All {n} notes on <@{who}> are deleted.", { n: notes.length, who: target }));
          }
          const n = Math.trunc(Number(invocation.options.number));
          if (!Number.isFinite(n) || n < 1) return ME(rt.t("Give the note's number from /note list, or all:True."));
          if (n > notes.length) return ME(rt.t("<@{who}> has no note #{n}.", { who: target, n }));
          notes.splice(n - 1, 1);
          await rt.kv.set(key, notes.length ? JSON.stringify(notes) : "");
          await postLog(rt, config, { title: "Staff note deleted", description: `<@${target}> · #${n} · <@${rt.user.id}>`, color: GREY });
          return ME(rt.t("Note #{n} on <@{who}> is deleted ({left} left).", { n, who: target, left: notes.length }));
        }
        case "case": {
          const n = Math.trunc(Number(invocation.options.number));
          const c = Number.isFinite(n) && n > 0 ? await readCase(rt, n) : null;
          if (!c) return ME(rt.t("There is no case #{n}.", { n: Number.isFinite(n) ? n : 0 }));
          if (invocation.subcommand === "reason") {
            const text = String(invocation.options.text ?? "").trim().slice(0, 400);
            if (!text) return ME(rt.t("Give the new reason."));
            const old = c.reason;
            await rt.kv.set(`case:${n}`, JSON.stringify({ ...c, reason: text, editedBy: rt.user.id, editedAt: now }));
            await postLog(rt, config, {
              title: `Case #${n} · reason edited`,
              description: clip(`**By:** <@${rt.user.id}>\n**Before:** ${old || "—"}\n**Now:** ${text}`, 4000),
              color: GREY,
            });
            return ME(rt.t("Case #{n}: the reason is now: {reason}", { n, reason: text }));
          }
          const lines = [
            c.userId ? `**${rt.t("Member")}:** <@${c.userId}>` : "",
            `**${rt.t("By")}:** ${c.moderatorId ? `<@${c.moderatorId}>` : "—"}`,
            `**${rt.t("Reason")}:** ${c.reason || "—"}`,
            c.detail ?? "",
            c.evidence ? `**${rt.t("Evidence")}:** ${c.evidence}` : "",
            `<t:${Math.floor(c.at / 1000)}:f>`,
            c.editedBy ? rt.t("Reason changed by <@{who}> <t:{at}:R>.", { who: c.editedBy, at: Math.floor((c.editedAt ?? c.at) / 1000) }) : "",
          ].filter(Boolean);
          const color = BAN_LIKE.has(c.action) ? RED : c.action === "warn" ? ORANGE : GREY;
          return {
            embeds: [{ title: `${rt.t("Case #{n}", { n: c.n })} · ${rt.t(c.action)}`, description: clip(lines.join("\n"), 4000), color, ...(c.evidence ? { image: { url: c.evidence } } : {}) }],
            ephemeral: true,
          };
        }
      }
    } catch (err) {
      rt.logger.warn("Moderation action failed", { command: invocation.name, message: messageOf(err) });
      return ME(rt.t(refusal(err)));
    }
    return null;
  },

  async onComponent(use, config, rt) {
    const m = /^massban-(ok|no)-(\d{1,12})$/.exec(use.id);
    if (!m || !rt.user) return null;
    const key = `massban:${m[2]}`;
    const raw = await rt.kv.get(key);
    const pending = pendingMassban(raw);
    const expired = { content: rt.t("This request expired: run /massban again."), components: [], update: true };
    if (!pending || rt.now().getTime() - pending.at > MASSBAN_TTL_MS) return expired;
    if (pending.by !== rt.user.id) return ME(rt.t("This is not your request."));
    if (!mayModerate(rt, config, ["ban_members"])) return ME(rt.t("You do not have the permission for that."));
    // Claimed in one write: a double press never bans twice.
    const claimed = rt.kv.swap ? await rt.kv.swap(key, raw, "") : (await rt.kv.set(key, ""), true);
    if (!claimed) return expired;
    if (m[1] === "no") return { content: rt.t("Cancelled: nobody was banned."), components: [], update: true };

    const check = await outranker(rt);
    const by = `${rt.user.name}: ${pending.reason || "no reason"} (mass ban)`.slice(0, 500);
    const banned: string[] = [];
    let skipped = 0;
    let failed = 0;
    for (const id of pending.ids.slice(0, MASSBAN_MAX)) {
      if (!idOf(id) || (await check(id))) {
        skipped++;
        continue;
      }
      try {
        await rt.rest.ban(rt.guildId, id, by, 0);
        banned.push(id);
      } catch (err) {
        failed++;
        rt.logger.warn("Moderation: a mass ban was refused", { message: messageOf(err) });
      }
    }
    if (failed) {
      rt.problems.report({ area: "permissions", source: "command:/massban", message: `Mass ban: Discord refused ${failed} of ${pending.ids.length} bans`, hint: "The bot needs Ban Members and a role above those accounts" });
    }
    if (banned.length) {
      const c = await recordCase(rt, config, "massban", "", pending.reason, { extra: clip(`**Banned:** ${banned.length} · ${banned.map((id) => `<@${id}>`).join(" ")}`, 1500) });
      for (const id of banned) rt.emit("dc:moderation:action", { guildId: rt.guildId, userId: id, action: "massban", moderatorId: rt.user.id, caseId: c.n });
    }
    const parts = [rt.t("Banned {ok} of {total}.", { ok: banned.length, total: pending.ids.length })];
    if (skipped) parts.push(rt.t("{n} skipped (yourself, the owner, the bot or someone not below you).", { n: skipped }));
    if (failed) parts.push(rt.t("{n} refused by Discord.", { n: failed }));
    return { content: clip(parts.join(" ")), components: [], update: true };
  },

  async onSchedule(key, payload, config, rt) {
    if (!key.startsWith("unban-")) return;
    const userId = idOf(payload.userId);
    if (!userId) return;
    const source = `tempban:${userId}`;
    try {
      await rt.rest.unban(rt.guildId, userId, "Temporary ban ended");
    } catch (err) {
      // Lifted by hand already.
      if (err instanceof DiscordApiError && err.status === 404) return;
      rt.logger.warn("Moderation: a temporary ban could not be lifted", { message: messageOf(err) });
      rt.problems.report({ area: "schedule", source, error: err, message: `A temporary ban of ${userId} could not be lifted`, hint: "The bot needs Ban Members; lift it with /unban" });
      return;
    }
    rt.problems.clear("schedule", source);
    await recordCase(rt, config, "unban", userId, "Temporary ban ended", { moderatorId: rt.botUserId ?? "" });
  },
});

// ── AutoMod (Discord's own) ─────────────────────────────────────────────────────────────────────

const RULE_PREFIX = "kitsuden: ";

const AutomodConfig = z
  .object({
    bannedWords: z
      .array(z.string().min(1).max(60))
      .max(1000)
      .default([])
      .meta({ title: "Banned words", description: "Whole words; *word* matches inside other words" }),
    presets: z
      .array(z.enum(["profanity", "sexual_content", "slurs"]))
      .max(3)
      .default([])
      .meta({ title: "Discord's word lists", description: "Discord's own keyword presets: profanity, sexual content, slurs" }),
    blockInvites: z.boolean().default(true).meta({ title: "Block invite links to other servers" }),
    blockLinks: z.boolean().default(false).meta({ title: "Block other links" }),
    allowedSites: z
      .array(z.string().min(1).max(60))
      .max(100)
      .default([])
      .meta({ title: "Sites allowed when links are blocked", description: "e.g. youtube.com, twitch.tv" }),
    mentionLimit: z.number().int().min(0).max(50).default(5).meta({ title: "Most mentions in one message", description: "0 = no limit" }),
    blockSpam: z.boolean().default(true).meta({ title: "Block suspected spam" }),
    alertChannelId: Snowflake.optional().meta({ title: "Alert channel id", description: "Where Discord reports what it blocked" }),
    timeoutSeconds: z.number().int().min(0).max(2_419_200).default(0).meta({ title: "Timeout on a blocked message (seconds)", description: "0 = none" }),
    exemptRoleIds: z.array(Snowflake).max(20).default([]).meta({ title: "Exempt role ids" }),
    exemptChannelIds: z.array(Snowflake).max(50).default([]).meta({ title: "Exempt channel ids" }),
    blockMessage: z.string().max(150).default("This message was blocked by the server's rules.").meta({ title: "What the member reads" }),
  })
  .strict();
type AutomodConfig = z.output<typeof AutomodConfig>;

/** Discord's keyword presets (trigger_metadata.presets). */
const PRESETS = { profanity: 1, sexual_content: 2, slurs: 3 } as const;

/** The AutoMod rules these settings mean, by name. Discord runs them; the bot only writes them. */
export function automodRules(config: AutomodConfig): Array<Record<string, unknown>> {
  const actions = (extra: boolean) => [
    { type: 1, metadata: { custom_message: config.blockMessage } },
    ...(config.alertChannelId ? [{ type: 2, metadata: { channel_id: config.alertChannelId } }] : []),
    ...(extra && config.timeoutSeconds ? [{ type: 3, metadata: { duration_seconds: config.timeoutSeconds } }] : []),
  ];
  const base = { event_type: 1, enabled: true, exempt_roles: config.exemptRoleIds, exempt_channels: config.exemptChannelIds };
  const rules: Array<Record<string, unknown>> = [];
  const patterns: string[] = [];
  if (config.blockInvites) patterns.push(String.raw`(discord\.gg|discord(app)?\.com/invite)/[a-zA-Z0-9-]+`);
  if (config.blockLinks) patterns.push(String.raw`https?://\S+`);
  if (config.bannedWords.length || patterns.length) {
    rules.push({
      ...base,
      name: `${RULE_PREFIX}words and links`,
      trigger_type: 1,
      trigger_metadata: {
        keyword_filter: config.bannedWords.slice(0, 1000),
        regex_patterns: patterns,
        allow_list: config.blockLinks ? config.allowedSites.map((s) => `*${s.replace(/^\*|\*$/g, "")}*`) : [],
      },
      actions: actions(true),
    });
  }
  if (config.presets.length) {
    // KEYWORD_PRESET (4): Discord keeps the lists. One such rule per server; it takes no timeout.
    rules.push({
      ...base,
      name: `${RULE_PREFIX}word lists`,
      trigger_type: 4,
      trigger_metadata: { presets: [...new Set(config.presets.map((p) => PRESETS[p]))].sort(), allow_list: [] },
      actions: actions(false),
    });
  }
  if (config.mentionLimit > 0) {
    rules.push({
      ...base,
      name: `${RULE_PREFIX}mention spam`,
      trigger_type: 5,
      trigger_metadata: { mention_total_limit: config.mentionLimit, mention_raid_protection_enabled: true },
      actions: actions(true),
    });
  }
  if (config.blockSpam) {
    rules.push({ ...base, name: `${RULE_PREFIX}spam`, trigger_type: 3, actions: actions(false) });
  }
  return rules;
}

export const automodModule = defineDcModule({
  id: "automod",
  name: "AutoMod",
  description: "Sets up Discord's own AutoMod: banned words, Discord's word lists, invite links, other links, mention spam and spam. Discord blocks the messages; the bot reads no text.",
  config: AutomodConfig,
  intents: 0,
  events: [],
  async onConfigure(enabled, config, rt) {
    const existing = (await rt.rest.listAutoModRules(rt.guildId)).filter((r) => r.name.startsWith(RULE_PREFIX));
    const wanted = enabled ? automodRules(config) : [];
    for (const rule of wanted) {
      const found = existing.find((r) => r.name === rule.name);
      // A rule's trigger type cannot change: edit sends everything but it.
      if (found) {
        const { trigger_type: _t, event_type: _e, ...changes } = rule;
        await rt.rest.editAutoModRule(rt.guildId, found.id, changes);
      } else await rt.rest.createAutoModRule(rt.guildId, rule);
    }
    for (const r of existing) {
      if (!wanted.some((w) => w.name === r.name)) await rt.rest.deleteAutoModRule(rt.guildId, r.id);
    }
  },
});

// ── Logs ────────────────────────────────────────────────────────────────────────────────────────

const LogsConfig = z
  .object({
    channelId: Snowflake.meta({ title: "Log channel id" }),
    joins: z.boolean().default(true).meta({ title: "Joins" }),
    leaves: z.boolean().default(true).meta({ title: "Leaves" }),
    bans: z.boolean().default(true).meta({ title: "Bans" }),
    edits: z.boolean().default(true).meta({ title: "Edited messages", description: "The new text shows only with the Message Content intent" }),
    deletes: z.boolean().default(true).meta({ title: "Deleted messages" }),
    unbans: z.boolean().default(true).meta({ title: "Unbans" }),
    roles: z.boolean().default(true).meta({ title: "Roles", description: "Members given or losing roles; roles created, edited or deleted" }),
    channels: z.boolean().default(true).meta({ title: "Channels", description: "Created, edited or deleted" }),
    nicknames: z.boolean().default(true).meta({ title: "Nicknames" }),
    timeouts: z.boolean().default(true).meta({ title: "Timeouts" }),
    bulkDeletes: z.boolean().default(true).meta({ title: "Bulk deletes", description: "Many messages deleted at once (/purge and other bots)" }),
    voice: z.boolean().default(false).meta({ title: "Voice", description: "Joins, leaves and moves between voice channels" }),
    ignoredChannelIds: z.array(Snowflake).max(50).default([]).meta({ title: "Channels not logged" }),
    keepMessagesHours: z
      .number()
      .int()
      .min(0)
      .max(168)
      .default(0)
      .meta({
        title: "Keep message text (hours)",
        description: "So a deleted or edited message shows what it said. 0 = off. Needs the privileged Message Content intent; text is erased when it expires",
      }),
  })
  .strict();

type LogsConfig = z.output<typeof LogsConfig>;

/** Audit log actions the Logs module reads (https://discord.com/developers/docs/resources/audit-log). */
export const AUDIT = {
  CHANNEL_CREATE: 10,
  CHANNEL_UPDATE: 11,
  CHANNEL_DELETE: 12,
  MEMBER_BAN_REMOVE: 23,
  MEMBER_UPDATE: 24,
  MEMBER_ROLE_UPDATE: 25,
  ROLE_CREATE: 30,
  ROLE_UPDATE: 31,
  ROLE_DELETE: 32,
  MESSAGE_BULK_DELETE: 73,
} as const;

/** A changed value, short: names of a list, text cut, "—" for nothing. */
function shown(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (Array.isArray(v)) {
    const names = v.map((x) => {
      const o = (x ?? {}) as { name?: unknown; id?: unknown };
      return typeof o.name === "string" ? o.name : typeof o.id === "string" ? o.id : "?";
    });
    return names.length ? clip(names.join(", "), 100) : "—";
  }
  return clip(String(v).replace(/\n/g, " "), 100);
}

/** Keys an edit lists that say nothing to a reader. */
const QUIET_KEYS = new Set(["id", "guild_id", "$add", "$remove", "permission_overwrites", "flags"]);

/** `**key:** old → new` for an edit, at most six. */
function changeLines(changes: Array<{ key: string; old: unknown; new: unknown }> | undefined): string[] {
  return (changes ?? [])
    .filter((c) => !QUIET_KEYS.has(c.key))
    .slice(0, 6)
    .map((c) => `**${c.key}:** ${shown(c.old)} → ${shown(c.new)}`);
}

/**
 * What an audit log entry adds to the log channel, per the toggles: short embeds with who did it
 * (`<@executor>`) and, for edits, old → new. None for actions the module does not log.
 */
export function auditEmbeds(event: DcEvent, config: LogsConfig, t: ModuleRuntime["t"], now: number): Array<Record<string, unknown>> {
  const a = event.audit;
  if (!a || !event.user) return [];
  const by = `<@${event.user.id}>`;
  const target = a.targetId;
  const change = (key: string) => a.changes?.find((c) => c.key === key);
  const reason = a.reason ? `\n**${t("Reason")}:** ${clip(a.reason, 300)}` : "";
  const ignored = (id: string | null | undefined) => !!id && (config.ignoredChannelIds.includes(id) || id === config.channelId);
  const out: Array<Record<string, unknown>> = [];
  const add = (title: string, description: string, color: number) => out.push({ title, description: clip(description, 1500), color });
  switch (a.action) {
    case AUDIT.CHANNEL_CREATE:
    case AUDIT.CHANNEL_UPDATE:
    case AUDIT.CHANNEL_DELETE: {
      if (!config.channels || ignored(target)) break;
      const name = change("name");
      if (a.action === AUDIT.CHANNEL_CREATE) add(t("Channel created"), t("{what} by {by}", { what: `<#${target}> (#${shown(name?.new)})`, by }), GREEN);
      else if (a.action === AUDIT.CHANNEL_DELETE) add(t("Channel deleted"), t("{what} by {by}", { what: `#${shown(name?.old)}`, by }), RED);
      else add(t("Channel edited"), [t("{what} by {by}", { what: `<#${target}>`, by }), ...changeLines(a.changes)].join("\n"), ORANGE);
      break;
    }
    case AUDIT.MEMBER_BAN_REMOVE:
      if (config.unbans) add(t("Unbanned"), t("{what} by {by}", { what: `<@${target}>`, by }) + reason, GREEN);
      break;
    case AUDIT.MEMBER_UPDATE: {
      const nick = change("nick");
      if (nick && config.nicknames) {
        add(t("Nickname changed"), `<@${target}>: ${shown(nick.old)} → ${shown(nick.new)}\n${t("By {by}", { by })}`, GREY);
      }
      const timeout = change("communication_disabled_until");
      if (timeout && config.timeouts) {
        const until = typeof timeout.new === "string" ? Date.parse(timeout.new) : Number.NaN;
        if (Number.isFinite(until) && until > now) {
          add(t("Timed out"), `${t("{what} by {by}", { what: `<@${target}>`, by })}\n${t("Until {when}", { when: `<t:${Math.floor(until / 1000)}:f>` })}${reason}`, ORANGE);
        } else {
          add(t("Timeout lifted"), t("{what} by {by}", { what: `<@${target}>`, by }) + reason, GREEN);
        }
      }
      break;
    }
    case AUDIT.MEMBER_ROLE_UPDATE: {
      if (!config.roles) break;
      const given = a.roles?.added ?? [];
      const taken = a.roles?.removed ?? [];
      if (!given.length && !taken.length) break;
      const lines = [
        t("{what} by {by}", { what: `<@${target}>`, by }),
        ...(given.length ? [`+ ${given.map((r) => `<@&${r}>`).join(" ")}`] : []),
        ...(taken.length ? [`− ${taken.map((r) => `<@&${r}>`).join(" ")}`] : []),
      ];
      add(t("Roles changed"), lines.join("\n"), GREY);
      break;
    }
    case AUDIT.ROLE_CREATE:
    case AUDIT.ROLE_UPDATE:
    case AUDIT.ROLE_DELETE: {
      if (!config.roles) break;
      const name = change("name");
      if (a.action === AUDIT.ROLE_CREATE) add(t("Role created"), t("{what} by {by}", { what: `<@&${target}> (${shown(name?.new)})`, by }), GREEN);
      else if (a.action === AUDIT.ROLE_DELETE) add(t("Role deleted"), t("{what} by {by}", { what: `@${shown(name?.old)}`, by }), RED);
      else add(t("Role edited"), [t("{what} by {by}", { what: `<@&${target}>`, by }), ...changeLines(a.changes)].join("\n"), ORANGE);
      break;
    }
    case AUDIT.MESSAGE_BULK_DELETE: {
      // The target of a bulk delete is the channel.
      const channel = target ?? a.options?.channelId ?? null;
      if (!config.bulkDeletes || ignored(channel)) break;
      add(t("Messages bulk-deleted"), t("{n} messages in {channel} by {by}", { n: a.options?.count ?? "?", channel: channel ? `<#${channel}>` : "?", by }), RED);
      break;
    }
  }
  return out;
}

/** A voice join, leave or move; null for a mute or anything else that is not one. */
export function voiceEmbed(event: DcEvent, t: ModuleRuntime["t"]): Record<string, unknown> | null {
  const v = event.voice;
  if (!v || !event.user || v.from === v.to) return null;
  const who = `<@${event.user.id}>`;
  if (!v.from && v.to) return { title: t("Joined voice"), description: `${who} → <#${v.to}>`, color: GREEN };
  if (v.from && !v.to) return { title: t("Left voice"), description: `${who} ← <#${v.from}>`, color: GREY };
  return { title: t("Moved voice"), description: `${who}: <#${v.from}> → <#${v.to}>`, color: ORANGE };
}

const LOGS_INTENTS = INTENTS.GUILD_MEMBERS | INTENTS.GUILD_MESSAGES | INTENTS.GUILD_MODERATION;

export const logsModule = defineDcModule({
  id: "logs",
  name: "Logs",
  description: "Posts joins, leaves, bans, unbans, edited, deleted and bulk-deleted messages, roles, channels, nicknames, timeouts and (if you like) voice in one channel.",
  config: LogsConfig,
  intents: LOGS_INTENTS,
  // The privileged Message Content intent only when the server asked to keep text; voice states only for voice logs.
  intentsFor: (config) =>
    LOGS_INTENTS | (config.keepMessagesHours > 0 ? INTENTS.MESSAGE_CONTENT : 0) | (config.voice ? INTENTS.GUILD_VOICE_STATES : 0),
  // The audit log needs GUILD_MODERATION (asked above). VOICE_STATE_UPDATE only arrives with the
  // voice intent: without `voice` on (and no other module asking for it) Discord sends none.
  events: ["GUILD_MEMBER_ADD", "GUILD_MEMBER_REMOVE", "GUILD_BAN_ADD", "MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE", "GUILD_AUDIT_LOG_ENTRY_CREATE", "VOICE_STATE_UPDATE"],
  async onEvent(event, config, rt) {
    if (event.type === "GUILD_AUDIT_LOG_ENTRY_CREATE") {
      const embeds = auditEmbeds(event, config, rt.t.bind(rt), rt.now().getTime());
      if (embeds.length) {
        await rt.rest.sendMessage(config.channelId, { embeds: embeds.map((e) => ({ ...e, timestamp: rt.now().toISOString() })) });
      }
      return;
    }
    if (event.type === "VOICE_STATE_UPDATE") {
      if (!config.voice || event.isBot) return;
      const v = event.voice;
      if (v && [v.from, v.to].some((id) => !!id && config.ignoredChannelIds.includes(id))) return;
      const embed = voiceEmbed(event, rt.t.bind(rt));
      if (embed) await rt.rest.sendMessage(config.channelId, { embeds: [{ ...embed, timestamp: rt.now().toISOString() }] });
      return;
    }
    if (event.channelId && (config.ignoredChannelIds.includes(event.channelId) || event.channelId === config.channelId)) return;
    if (event.type === "MESSAGE_CREATE") {
      if (config.keepMessagesHours > 0 && event.user && !event.isBot && event.messageId && event.channelId && event.content) {
        await rt.messages.remember({ messageId: event.messageId, channelId: event.channelId, authorId: event.user.id, content: event.content }, config.keepMessagesHours);
      }
      return;
    }
    const link = event.channelId && event.messageId ? `https://discord.com/channels/${rt.guildId}/${event.channelId}/${event.messageId}` : "";
    const who = event.user ? `<@${event.user.id}> (${event.user.name})` : "Someone";
    let embed: Record<string, unknown> | null = null;
    switch (event.type) {
      case "GUILD_MEMBER_ADD":
        if (config.joins) embed = { title: "Joined", description: who, color: GREEN };
        break;
      case "GUILD_MEMBER_REMOVE":
        if (config.leaves) embed = { title: "Left", description: who, color: GREY };
        break;
      case "GUILD_BAN_ADD":
        if (config.bans) embed = { title: "Banned", description: who, color: RED };
        break;
      case "MESSAGE_UPDATE":
        // An embed loading also arrives as an edit, with no author: not a member's edit.
        if (config.edits && event.user && !event.isBot) {
          const before = config.keepMessagesHours > 0 && event.messageId ? await rt.messages.recall(event.messageId) : null;
          if (before && event.content && before.content === event.content) break;
          const fields = [
            ...(before?.content ? [{ name: "Before", value: clip(before.content, 1024) }] : []),
            ...(event.content ? [{ name: before ? "After" : "Now", value: clip(event.content, 1024) }] : []),
          ];
          embed = { title: "Message edited", description: `${who} in <#${event.channelId}> · [jump](${link})`, color: ORANGE, ...(fields.length ? { fields } : {}) };
          if (event.content && event.messageId && event.channelId && config.keepMessagesHours > 0) {
            await rt.messages.remember({ messageId: event.messageId, channelId: event.channelId, authorId: event.user.id, content: event.content }, config.keepMessagesHours);
          }
        }
        break;
      case "MESSAGE_DELETE": {
        if (!config.deletes) break;
        const was = event.messageId ? await rt.messages.recall(event.messageId) : null;
        embed = was
          ? { title: "Message deleted", description: `By <@${was.authorId}> in <#${event.channelId}>`, color: RED, fields: [{ name: "It said", value: clip(was.content || "(no text)", 1024) }] }
          : { title: "Message deleted", description: `In <#${event.channelId}> · id ${event.messageId ?? "?"}`, color: RED };
        // The text is not forgotten here: Snipe reads the same cache, and it expires on its own.
        break;
      }
    }
    if (embed) await rt.rest.sendMessage(config.channelId, { embeds: [{ ...embed, timestamp: rt.now().toISOString() }] });
  },
});

// ── Tickets ─────────────────────────────────────────────────────────────────────────────────────

const TicketsConfig = z
  .object({
    title: z.string().min(1).max(256).default("Need help?").meta({ title: "Panel title" }),
    description: z.string().max(2000).default("Press the button to open a private ticket with the staff.").meta({ title: "Panel text" }),
    buttonLabel: z.string().min(1).max(80).default("Open a ticket").meta({ title: "Button label" }),
    welcome: z
      .string()
      .min(1)
      .max(2000)
      .default("Hi {{user.mention}}, tell us what you need. The staff will answer here.")
      .meta({ title: "First message in the ticket" }),
    maxOpen: z.number().int().min(1).max(5).default(1).meta({ title: "Open tickets per member" }),
    logChannelId: Snowflake.optional().meta({ title: "Log channel id", description: "Opened and closed tickets are noted there" }),
    transcriptChannelId: Snowflake.optional().meta({ title: "Transcript channel id", description: "On close, the conversation as a .txt file; empty = none" }),
    transcriptDm: z.boolean().default(false).meta({ title: "Send the transcript to the member by DM" }),
    transcriptMaxMessages: z.number().int().min(50).max(5000).default(1000).meta({ title: "Messages in a transcript at most", description: "The newest are kept" }),
  })
  .strict();
type TicketsConfig = z.output<typeof TicketsConfig>;

/** One page per Discord call: 100 messages. */
const TRANSCRIPT_PAGE = 100;

/** Two digits. */
const p2 = (n: number) => String(n).padStart(2, "0");
const stamp = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
};

/**
 * A ticket's thread as plain text, oldest first: the newest `max` messages, read 100 at a time.
 * Discord sends the text only when the app has the Message Content intent switched on in the
 * Developer Portal; without it a line says the message had no readable text.
 */
export async function ticketTranscript(rt: ModuleRuntime, threadId: string, header: string[], max: number): Promise<{ text: string; count: number }> {
  const messages: TranscriptMessage[] = [];
  let before: string | undefined;
  while (messages.length < max) {
    const want = Math.min(TRANSCRIPT_PAGE, max - messages.length);
    const page = await rt.rest.messagePage(threadId, want, before);
    messages.push(...page.slice(0, want));
    if (page.length < want) break;
    before = page[page.length - 1].id;
  }
  messages.reverse();
  const lines = [...header, `${messages.length} messages (UTC)`, ""];
  for (const m of messages) {
    const body = m.content || (m.attachments.length || m.embeds ? "" : "(no text)");
    lines.push(`[${stamp(m.timestamp)}] ${m.authorName}${m.bot ? " [bot]" : ""} (${m.authorId ?? "?"}): ${body}`);
    for (const url of m.attachments) lines.push(`    attachment: ${url}`);
    if (m.embeds) lines.push(`    (${m.embeds} embed${m.embeds === 1 ? "" : "s"})`);
  }
  return { text: lines.join("\n") + "\n", count: messages.length };
}

/** Collects the transcript and posts it where the settings say; a failure never stops the close. */
async function sendTranscript(rt: ModuleRuntime, config: TicketsConfig, threadId: string, ownerId: string, closedBy: string) {
  if (!config.transcriptChannelId && !config.transcriptDm) return;
  let transcript: { text: string; count: number };
  try {
    transcript = await ticketTranscript(
      rt,
      threadId,
      [`Ticket ${threadId} in server ${rt.guildId}`, `Opened by ${ownerId} · closed by ${closedBy} at ${stamp(rt.now().toISOString())}`],
      config.transcriptMaxMessages
    );
  } catch (err) {
    rt.logger.warn("Tickets: the transcript could not be read (the bot needs Read Message History)", { message: messageOf(err) });
    return;
  }
  const file = () => ({ name: `transcript-${threadId}.txt`, data: new TextEncoder().encode(transcript.text), contentType: "text/plain; charset=utf-8" });
  if (config.transcriptChannelId) {
    await rt.rest
      .sendMessage(config.transcriptChannelId, {
        content: clip(rt.t("Transcript of <#{thread}> (opened by <@{owner}>, {n} messages).", { thread: threadId, owner: ownerId, n: transcript.count })),
        files: [file()],
      })
      .catch((err) => rt.logger.warn("Tickets: the transcript could not be posted", { message: messageOf(err) }));
  }
  if (config.transcriptDm) {
    try {
      await rt.rest.sendMessage(await rt.rest.openDm(ownerId), { content: clip(rt.t("The transcript of your ticket.")), files: [file()] });
    } catch (err) {
      rt.logger.info("Tickets: transcript not delivered by DM (closed DMs)", { message: messageOf(err) });
    }
  }
  rt.emit("dc:ticket:transcript", { guildId: rt.guildId, threadId, ownerId, messages: transcript.count });
}

export const ticketsModule = defineDcModule({
  id: "tickets",
  name: "Tickets",
  description: "A panel with 'Open a ticket': a private thread per member that the staff (Manage Threads) sees, closed with a button.",
  config: TicketsConfig,
  intents: 0,
  events: [],
  panelIds: ["ticket"],
  commands: () => [
    { name: "tickets", description: "Staff: post the ticket panel here", type: 1, default_member_permissions: permissionBits(["manage_threads"]) },
  ],
  plan: (target) => ({ reply: true, ephemeral: true, update: false, ...(target.kind === "component" && target.id === "close" ? { reply: false } : {}) }),
  async onCommand(invocation, _config, rt) {
    if (invocation.name !== "tickets" || !rt.channelId) return null;
    if (!hasPermissions(rt.memberPermissions, ["manage_threads"])) return ME(rt.t("Only the staff (Manage Threads) can post it."));
    await rt.panels.post("ticket", rt.channelId);
    return ME(rt.t("Ticket panel posted."));
  },
  async renderPanel(panelId, config): Promise<MessagePayload | null> {
    if (panelId !== "ticket") return null;
    return {
      embeds: [{ title: config.title, description: config.description, color: 0x5865f2 }],
      components: [{ type: 1, components: [{ type: 2, style: 1, label: config.buttonLabel, emoji: { name: "🎫" }, custom_id: customId("tickets", "open") }] }],
    };
  },
  async onComponent(use, config, rt) {
    if (!rt.user || !rt.channelId) return null;
    if (use.id === "open") {
      const open = Number((await rt.kv.get(`open:${rt.user.id}`)) ?? 0);
      if (open >= config.maxOpen) return ME(rt.t("You already have an open ticket."));
      const n = await rt.kv.incr("seq", 1);
      let thread: { id: string };
      try {
        thread = await rt.rest.createThread(rt.channelId, { name: `ticket-${n}-${rt.user.name}`.slice(0, 100), private: true, autoArchiveMinutes: 10_080 });
        await rt.rest.addThreadMember(thread.id, rt.user.id);
      } catch (err) {
        rt.logger.warn("Tickets: could not open a thread", { message: messageOf(err) });
        return ME(rt.t("I could not open a private thread here (I need Create Private Threads)."));
      }
      await rt.kv.set(`ticket:${thread.id}`, rt.user.id);
      await rt.kv.incr(`open:${rt.user.id}`, 1);
      await rt.rest.sendMessage(thread.id, {
        content: clip(render(config.welcome, baseVars(rt))),
        components: [{ type: 1, components: [{ type: 2, style: 4, label: "Close", emoji: { name: "🔒" }, custom_id: customId("tickets", "close") }] }],
      });
      if (config.logChannelId) await rt.rest.sendMessage(config.logChannelId, `🎫 Ticket #${n} opened by <@${rt.user.id}>: <#${thread.id}>`).catch(() => undefined);
      return ME(rt.t("Your ticket: <#{thread}>", { thread: thread.id }));
    }
    if (use.id === "close") {
      const owner = await rt.kv.get(`ticket:${rt.channelId}`);
      if (typeof owner !== "string") return ME(rt.t("This is not a ticket."));
      const staff = hasPermissions(rt.memberPermissions, ["manage_threads"]);
      if (owner !== rt.user.id && !staff) return ME(rt.t("Only the member who opened it or the staff can close it."));
      await rt.kv.set(`ticket:${rt.channelId}`, "closed");
      await rt.kv.incr(`open:${owner}`, -1);
      await rt.rest.sendMessage(rt.channelId, `🔒 Closed by <@${rt.user.id}>.`);
      // Read before the thread is archived and locked.
      await sendTranscript(rt, config, rt.channelId, owner, rt.user.id);
      await rt.rest.setThreadState(rt.channelId, { archived: true, locked: true });
      if (config.logChannelId) await rt.rest.sendMessage(config.logChannelId, `🔒 Ticket <#${rt.channelId}> closed by <@${rt.user.id}>`).catch(() => undefined);
      return null;
    }
    return null;
  },
});

export const MODERATION_MODULES: DcModule[] = [moderationModule, automodModule, logsModule, ticketsModule] as DcModule[];

for (const m of MODERATION_MODULES) registerDcModule(m);
