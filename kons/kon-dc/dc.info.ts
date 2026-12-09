/**
 * kon-dc — built-in modules that show facts and help the staff
 * ============================================================================
 *
 *   info           /whois /serverinfo /avatar /roleinfo /channelinfo, and a "User info" context
 *                  menu: embeds anyone may ask for (private by default)
 *   snipe          /snipe and /editsnipe: a channel's last deleted message and last edit, kept for a
 *                  few minutes. Opt-in: it reads message text (the privileged Message Content intent)
 *   reports        /report and a "Report message" context menu: reports go to a staff channel with
 *                  Resolve, Dismiss, Timeout 1h and Delete message buttons
 *   channel-tools  /clone (a channel with its type, category and permissions), /stealemoji, and
 *                  /timer: a countdown message (a Discord relative timestamp) that says "Time's up"
 *                  through a one-off schedule (at most 10 per server; /timer-cancel stops one)
 *
 * Every Discord id a member types is checked as digits; emoji references are read with plain string
 * operations. Nothing here builds a regular expression from what someone typed.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { INTENTS, Snowflake } from "./dc.contract";
import { discordEmojiImage } from "./dc.engine";
import { parseDuration } from "./dc.community";
import { claimCooldown, idOf, nowSec, readJson } from "./dc.fun";
import { langOf, translate } from "./dc.i18n";
import {
  clip,
  customId,
  defineDcModule,
  duration,
  hasPermissions,
  messageOf,
  permissionBits,
  registerDcModule,
  type DcModule,
  type ModalPayload,
  type ModuleRuntime,
  type Reply,
} from "./dc.modules";
import { DiscordApiError, snowflakeTime, type ChannelInfo, type MessagePayload } from "./dc.rest";

const ME = (text: string): Reply => ({ content: clip(text), ephemeral: true });
const CDN = "https://cdn.discordapp.com";
const BLURPLE = 0x5865f2;
const RED = 0xed4245;
const GREEN = 0x57f287;
const GREY = 0x99aab5;

/** An avatar or icon hash as Discord gives it: anything else never becomes part of a URL. */
const isHash = (h: unknown): h is string => typeof h === "string" && /^(a_)?[0-9a-f]{32}$/.test(h);
/** `<t:…:D> (<t:…:R>)`: a date every member reads in their own time zone. */
const when = (ms: number | null | undefined) => {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "—";
  const s = Math.floor(ms / 1000);
  return `<t:${s}:D> (<t:${s}:R>)`;
};
const field = (name: string, value: string, inline = true) => ({ name: clip(name, 256), value: clip(value || "—", 1024), inline });

/** Discord's refusal of a REST call, said so the staff knows what to fix. */
function refusal(rt: ModuleRuntime, err: unknown): string {
  if (err instanceof DiscordApiError && err.status === 403) return rt.t("Discord refused: I am missing a permission for that.");
  if (err instanceof DiscordApiError && err.status === 404) return rt.t("Discord does not know that here.");
  return rt.t("Something went wrong talking to Discord.");
}

// ── Info ────────────────────────────────────────────────────────────────────────────────────────

const InfoConfig = z
  .object({
    ephemeral: z.boolean().default(true).meta({ title: "Only the member who asks sees the answer" }),
    trackBoosts: z
      .boolean()
      .default(false)
      .meta({
        title: "Remember since when members boost",
        description: "So /whois can show it. Needs the privileged Server Members intent; off = /whois does not show boosts",
      }),
  })
  .strict();
type InfoConfig = z.output<typeof InfoConfig>;

const CHANNEL_KINDS: Record<number, string> = {
  0: "Text channel",
  2: "Voice channel",
  4: "Channel category",
  5: "Announcement channel",
  10: "Public thread",
  11: "Public thread",
  12: "Private thread",
  13: "Stage channel",
  15: "Forum channel",
  16: "Media channel",
};
const VERIFICATION = ["No verification", "Low: a verified email", "Medium: 5 minutes on Discord", "High: 10 minutes in the server", "Highest: a verified phone"];

/** The permissions worth naming on a role, in the order a moderator cares about them. */
const KEY_PERMISSIONS: Array<[bigint, string]> = [
  [1n << 3n, "Administrator (every permission)"],
  [1n << 5n, "Manage Server"],
  [1n << 28n, "Manage Roles"],
  [1n << 4n, "Manage Channels"],
  [1n << 7n, "View Audit Log"],
  [1n << 2n, "Ban Members"],
  [1n << 1n, "Kick Members"],
  [1n << 40n, "Timeout Members"],
  [1n << 13n, "Manage Messages"],
  [1n << 27n, "Manage Nicknames"],
  [1n << 29n, "Manage Webhooks"],
  [1n << 30n, "Manage Expressions"],
  [1n << 33n, "Manage Events"],
  [1n << 34n, "Manage Threads"],
  [1n << 17n, "Mention @everyone"],
];

/** The key permissions a role's bitfield holds, in words (in the member's language). */
export function keyPermissions(bitfield: string, t: (s: string) => string = (s) => s): string[] {
  let bits: bigint;
  try {
    bits = BigInt(bitfield || "0");
  } catch {
    return [];
  }
  return KEY_PERMISSIONS.filter(([bit]) => (bits & bit) === bit).map(([, name]) => t(name));
}

/** An account's avatar at `size`, with the formats to download it in. Server avatars need the guild. */
export function avatarLinks(userId: string, hash: string | null | undefined, opts: { guildId?: string; size?: number } = {}) {
  const size = opts.size ?? 1024;
  if (!isHash(hash) || !/^\d{15,20}$/.test(userId)) {
    const index = /^\d{15,20}$/.test(userId) ? Number((BigInt(userId) >> 22n) % 6n) : 0;
    const url = `${CDN}/embed/avatars/${index}.png`;
    return { url, links: [{ format: "png", url }] };
  }
  const base = opts.guildId && /^\d{15,20}$/.test(opts.guildId) ? `${CDN}/guilds/${opts.guildId}/users/${userId}/avatars/${hash}` : `${CDN}/avatars/${userId}/${hash}`;
  const animated = hash.startsWith("a_");
  const formats = ["png", "jpg", "webp", ...(animated ? ["gif"] : [])];
  const links = formats.map((format) => ({ format, url: `${base}.${format}?size=${size}` }));
  return { url: `${base}.${animated ? "gif" : "png"}?size=${size}`, links };
}

/** When a member joined: the one member listed after `id - 1` (one call; needs Server Members in the portal). */
async function joinedAt(rt: ModuleRuntime, userId: string): Promise<number | null> {
  try {
    const [row] = await rt.rest.listMembers(rt.guildId, String(BigInt(userId) - 1n), 1);
    return row && row.id === userId ? (row.joinedAt ?? null) : null;
  } catch {
    return null;
  }
}

async function whois(rt: ModuleRuntime, config: InfoConfig, userId: string): Promise<Reply> {
  const user = await rt.rest.getUser(userId);
  const member = await rt.rest.getMember(rt.guildId, userId).catch(() => null);
  const fields = [field(rt.t("Account created"), when(user.createdAt || snowflakeTime(userId)))];
  if (member) {
    const [roles, joined] = await Promise.all([rt.rest.listRoles(rt.guildId).catch(() => []), joinedAt(rt, userId)]);
    const theirs = roles.filter((r) => member.roles.includes(r.id) && r.id !== rt.guildId).sort((a, b) => b.position - a.position);
    const shown = theirs.slice(0, 15).map((r) => `<@&${r.id}>`);
    const more = theirs.length > 15 ? ` ${rt.t("and {n} more", { n: theirs.length - 15 })}` : "";
    fields.push(field(rt.t("Joined the server"), when(joined)));
    fields.push(field(rt.t("Server nickname"), member.nick ? clip(member.nick, 100) : "—"));
    if (config.trackBoosts) {
      const since = Number(await rt.kv.get(`boost:${userId}`)) || 0;
      fields.push(field(rt.t("Boosting since"), since ? when(since) : rt.t("Not boosting")));
    }
    fields.push(field(rt.t("Roles ({n})", { n: theirs.length }), shown.length ? `${shown.join(" ")}${more}` : "—", false));
  } else {
    fields.push(field(rt.t("Joined the server"), rt.t("Not in this server")));
  }
  fields.push(field(rt.t("Bot account"), user.bot ? "✅" : "❌"));
  const avatar = member?.avatar ? avatarLinks(userId, member.avatar, { guildId: rt.guildId, size: 256 }) : avatarLinks(userId, user.avatar, { size: 256 });
  return {
    ephemeral: config.ephemeral,
    embeds: [
      {
        title: clip(user.name === user.username ? user.username : `${user.name} (@${user.username})`, 256),
        description: `<@${userId}> · \`${userId}\``,
        color: BLURPLE,
        thumbnail: { url: avatar.url },
        fields,
      },
    ],
  };
}

async function serverInfo(rt: ModuleRuntime, config: InfoConfig): Promise<Reply> {
  const g = await rt.rest.getGuild(rt.guildId);
  const icon = isHash(g.icon) ? `${CDN}/icons/${g.id}/${g.icon}.${g.icon.startsWith("a_") ? "gif" : "png"}?size=256` : null;
  return {
    ephemeral: config.ephemeral,
    embeds: [
      {
        title: clip(g.name, 256),
        ...(g.description ? { description: clip(g.description, 1000) } : {}),
        color: BLURPLE,
        ...(icon ? { thumbnail: { url: icon } } : {}),
        fields: [
          field(rt.t("Server owner"), g.ownerId ? `<@${g.ownerId}>` : "—"),
          field(rt.t("Created on"), when(g.createdAt)),
          field(rt.t("Member count"), rt.t("{members} ({online} online)", { members: g.members, online: g.online })),
          field(rt.t("Server boosts"), rt.t("{boosts} (tier {tier})", { boosts: g.boosts, tier: g.boostTier })),
          field(rt.t("Role count"), String(g.roles)),
          field(rt.t("Emoji count"), String(g.emojis)),
          field(rt.t("Verification level"), rt.t(VERIFICATION[g.verificationLevel] ?? "No verification")),
          field(rt.t("Vanity link"), g.vanityCode ? `discord.gg/${clip(g.vanityCode, 40)}` : "—"),
        ],
        footer: { text: `ID ${g.id}` },
      },
    ],
  };
}

async function avatarOf(rt: ModuleRuntime, config: InfoConfig, userId: string, serverAvatar: boolean): Promise<Reply> {
  const user = await rt.rest.getUser(userId);
  let hash = user.avatar;
  let guildId: string | undefined;
  let note = "";
  if (serverAvatar) {
    const member = await rt.rest.getMember(rt.guildId, userId).catch(() => null);
    if (member?.avatar) {
      hash = member.avatar;
      guildId = rt.guildId;
    } else note = rt.t("No server avatar: this is the account's.");
  }
  const a = avatarLinks(userId, hash, { guildId, size: 1024 });
  const links = a.links.map((l) => `[${l.format}](${l.url})`).join(" · ");
  return {
    ephemeral: config.ephemeral,
    embeds: [{ title: clip(rt.t("{name}'s avatar", { name: user.name }), 256), description: clip(`${note ? `${note}\n` : ""}${links}`, 2000), color: BLURPLE, image: { url: a.url } }],
  };
}

/** Pages of members read to count a role: 1000 each. */
const ROLE_COUNT_PAGES = 5;

async function roleInfo(rt: ModuleRuntime, config: InfoConfig, roleId: string): Promise<Reply> {
  const roles = await rt.rest.listRoles(rt.guildId);
  const role = roles.find((r) => r.id === roleId);
  if (!role) return ME(rt.t("That role is not in this server."));
  let count = 0;
  let scanned = 0;
  let complete = true;
  let counted = true;
  try {
    let after: string | undefined;
    for (let page = 0; page < ROLE_COUNT_PAGES; page++) {
      const rows = await rt.rest.listMembers(rt.guildId, after, 1000);
      scanned += rows.length;
      // @everyone (the server's id) is everybody's.
      count += role.id === rt.guildId ? rows.length : rows.filter((m) => m.roles.includes(role.id)).length;
      if (rows.length < 1000) break;
      after = rows[rows.length - 1].id;
      if (page === ROLE_COUNT_PAGES - 1) complete = false;
    }
  } catch {
    counted = false;
  }
  const members = !counted
    ? rt.t("unknown (I need the Server Members intent)")
    : complete
      ? String(count)
      : rt.t("at least {n} (of the first {scanned})", { n: count, scanned });
  const perms = keyPermissions(role.permissions, (s) => rt.t(s));
  const color = role.color ? `#${role.color.toString(16).padStart(6, "0")}` : rt.t("No color");
  const yes = (b: boolean | undefined) => (b ? "✅" : "❌");
  return {
    ephemeral: config.ephemeral,
    embeds: [
      {
        title: clip(role.name, 256),
        description: `<@&${role.id}> · \`${role.id}\``,
        color: role.color || GREY,
        fields: [
          field(rt.t("Role color"), color),
          field(rt.t("Member count"), members),
          field(rt.t("Role position"), String(role.position)),
          field(rt.t("Shown apart"), yes(role.hoist)),
          field(rt.t("Mentionable"), yes(role.mentionable)),
          field(rt.t("Managed by an integration"), yes(role.managed)),
          field(rt.t("Created on"), when(snowflakeTime(role.id))),
          field(rt.t("Key permissions"), perms.length ? perms.join(", ") : rt.t("No key permissions"), false),
        ],
      },
    ],
  };
}

/** A channel's slowmode in seconds, when the REST layer reads it (`rate_limit_per_user`); null when unknown. */
const slowmodeOf = (c: ChannelInfo): number | null => {
  const v = (c as ChannelInfo & { slowmode?: unknown }).slowmode;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

async function channelInfo(rt: ModuleRuntime, config: InfoConfig, channelId: string): Promise<Reply> {
  const c = await rt.rest.getChannel(channelId);
  if (c.guildId && c.guildId !== rt.guildId) return ME(rt.t("That channel is not in this server."));
  const all = await rt.rest.listChannels(rt.guildId).catch(() => []);
  const name = all.find((x) => x.id === c.id)?.name ?? c.id;
  const slow = slowmodeOf(c);
  return {
    ephemeral: config.ephemeral,
    embeds: [
      {
        title: clip(`#${name}`, 256),
        description: `<#${c.id}> · \`${c.id}\``,
        color: BLURPLE,
        fields: [
          field(rt.t("Channel type"), rt.t(CHANNEL_KINDS[c.type] ?? "Another kind of channel")),
          field(rt.t("In category"), c.parentId ? `<#${c.parentId}>` : "—"),
          field(rt.t("Slowmode per member"), slow === null ? "—" : slow > 0 ? duration(slow) : rt.t("No slowmode")),
          field(rt.t("Age-restricted"), c.nsfw ? "✅" : "❌"),
          field(rt.t("Created on"), when(snowflakeTime(c.id))),
        ],
      },
    ],
  };
}

const memberOpt = (description: string) => ({ name: "member", description, type: 6 });

export const infoModule = defineDcModule({
  id: "info",
  name: "Info",
  description: "/whois /serverinfo /avatar /roleinfo /channelinfo and a 'User info' context menu: facts as embeds, for everyone.",
  config: InfoConfig,
  intents: 0,
  // Since when a member boosts arrives only with member updates (a privileged intent): asked for only when wanted.
  intentsFor: (config) => (config.trackBoosts ? INTENTS.GUILD_MEMBERS : 0),
  events: ["GUILD_MEMBER_ADD", "GUILD_MEMBER_UPDATE"],
  commands: () => [
    { name: "whois", description: "Who a member is: account, roles, join date", type: 1, options: [memberOpt("Who (you, if empty)")] },
    { name: "User info", description: "", type: 2 },
    { name: "serverinfo", description: "This server's facts", type: 1 },
    {
      name: "avatar",
      description: "A member's avatar, large",
      type: 1,
      options: [memberOpt("Who (you, if empty)"), { name: "server_avatar", description: "Their avatar in this server, if they set one", type: 5 }],
    },
    { name: "roleinfo", description: "A role's facts and key permissions", type: 1, options: [{ name: "role", description: "Which role", type: 8, required: true }] },
    { name: "channelinfo", description: "A channel's facts", type: 1, options: [{ name: "channel", description: "Which channel (this one, if empty)", type: 7 }] },
  ],
  plan: (_target, config) => ({ reply: true, ephemeral: config.ephemeral }),

  async onCommand(invocation, config, rt) {
    if (!rt.user) return null;
    try {
      if (invocation.type === 2) {
        if (invocation.name !== "User info") return null;
        const id = idOf(invocation.target?.id);
        return id ? await whois(rt, config, id) : ME(rt.t("Pick a member."));
      }
      switch (invocation.name) {
        case "whois":
          return await whois(rt, config, idOf(invocation.options.member) ?? rt.user.id);
        case "serverinfo":
          return await serverInfo(rt, config);
        case "avatar":
          return await avatarOf(rt, config, idOf(invocation.options.member) ?? rt.user.id, invocation.options.server_avatar === true);
        case "roleinfo": {
          const id = idOf(invocation.options.role);
          return id ? await roleInfo(rt, config, id) : ME(rt.t("Pick a role."));
        }
        case "channelinfo": {
          const id = idOf(invocation.options.channel) ?? rt.channelId;
          return id ? await channelInfo(rt, config, id) : ME(rt.t("Run it in a channel."));
        }
      }
    } catch (err) {
      rt.logger.warn("Info: Discord refused", { command: invocation.name, message: messageOf(err) });
      return ME(refusal(rt, err));
    }
    return null;
  },

  async onEvent(event, config, rt) {
    if (!config.trackBoosts || !event.user || event.isBot || !event.member) return;
    const since = event.member.premiumSince ? Date.parse(event.member.premiumSince) || 0 : 0;
    const key = `boost:${event.user.id}`;
    const had = Number(await rt.kv.get(key)) || 0;
    if (since !== had) await rt.kv.set(key, since);
  },
});

// ── Snipe ───────────────────────────────────────────────────────────────────────────────────────

const SnipeConfig = z
  .object({
    keepMinutes: z.number().int().min(1).max(60).default(10).meta({ title: "Keep for (minutes)", description: "After this, /snipe shows nothing and the text is erased" }),
    staffOnly: z.boolean().default(true).meta({ title: "Only the staff (Manage Messages) may snipe" }),
    exemptChannelIds: z.array(Snowflake).max(50).default([]).meta({ title: "Channels never sniped", description: "Nothing said there is kept or shown" }),
  })
  .strict();
type SnipeConfig = z.output<typeof SnipeConfig>;

interface Sniped {
  messageId: string;
  authorId: string;
  content: string;
  before?: string;
  at: number;
}

/** What a channel's slot holds while it is fresh; an expired slot is erased on the way. */
async function freshSlot(rt: ModuleRuntime, config: SnipeConfig, key: string): Promise<Sniped | null> {
  const s = await readJson<Sniped>(rt.kv, key);
  if (!s || typeof s !== "object" || !s.at) return null;
  if (s.at + config.keepMinutes * 60_000 <= rt.now().getTime()) {
    await rt.kv.set(key, "");
    return null;
  }
  return s;
}

async function keepSlot(rt: ModuleRuntime, config: SnipeConfig, kind: "del" | "edit", channelId: string, s: Sniped) {
  await rt.kv.set(`${kind}:${channelId}`, JSON.stringify(s));
  // The text is erased when it expires, even if nobody snipes it.
  await rt.schedule.at(new Date(s.at + config.keepMinutes * 60_000 + 1000), { kind, channelId }, `wipe-${kind}-${channelId}`);
}

const snipeGate = (config: SnipeConfig) => (config.staffOnly ? { default_member_permissions: permissionBits(["manage_messages"]) } : {});

export const snipeModule = defineDcModule({
  id: "snipe",
  name: "Snipe",
  description: "/snipe and /editsnipe: a channel's last deleted message and last edit, kept a few minutes. Reads message text (Message Content intent).",
  config: SnipeConfig,
  intents: INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT,
  events: ["MESSAGE_CREATE", "MESSAGE_UPDATE", "MESSAGE_DELETE"],
  commands: (config) => [
    { name: "snipe", description: "The last deleted message in this channel", type: 1, ...snipeGate(config) },
    { name: "editsnipe", description: "The last edited message in this channel, before and after", type: 1, ...snipeGate(config) },
  ],
  plan: () => ({ reply: true, ephemeral: false }),

  async onCommand(invocation, config, rt) {
    if (!rt.user) return null;
    if (config.staffOnly && !hasPermissions(rt.memberPermissions, ["manage_messages"])) return ME(rt.t("Only the staff (Manage Messages) can snipe here."));
    if (!rt.channelId) return ME(rt.t("Run it in a channel."));
    if (config.exemptChannelIds.includes(rt.channelId)) return ME(rt.t("Nothing is sniped in this channel."));
    if (invocation.name === "snipe") {
      const s = await freshSlot(rt, config, `del:${rt.channelId}`);
      if (!s) return ME(rt.t("Nothing to snipe here."));
      return {
        embeds: [
          {
            description: clip(s.content || rt.t("(no text kept)"), 4000),
            color: RED,
            fields: [field(rt.t("Deleted message by"), `<@${s.authorId}>`)],
            timestamp: new Date(s.at).toISOString(),
          },
        ],
      };
    }
    if (invocation.name === "editsnipe") {
      const s = await freshSlot(rt, config, `edit:${rt.channelId}`);
      if (!s) return ME(rt.t("Nothing to snipe here."));
      const link = `https://discord.com/channels/${rt.guildId}/${rt.channelId}/${s.messageId}`;
      return {
        embeds: [
          {
            description: `<@${s.authorId}> · [${rt.t("Jump to the message")}](${link})`,
            color: GREY,
            fields: [field(rt.t("Before the edit"), clip(s.before || rt.t("(no text kept)"), 1024), false), field(rt.t("After the edit"), clip(s.content || rt.t("(no text kept)"), 1024), false)],
            timestamp: new Date(s.at).toISOString(),
          },
        ],
      };
    }
    return null;
  },

  async onEvent(event, config, rt) {
    const channelId = event.channelId;
    if (!channelId || !event.messageId || config.exemptChannelIds.includes(channelId)) return;
    const at = rt.now().getTime();
    const hours = Math.max(1, Math.ceil(config.keepMinutes / 60));
    if (event.type === "MESSAGE_CREATE") {
      if (!event.user || event.isBot || !event.content) return;
      // The Logs module may keep it longer already: never shorten its time.
      if (await rt.messages.recall(event.messageId)) return;
      await rt.messages.remember({ messageId: event.messageId, channelId, authorId: event.user.id, content: event.content }, hours);
      return;
    }
    if (event.type === "MESSAGE_UPDATE") {
      // An embed loading also arrives as an edit, with no author or text.
      if (!event.user || event.isBot || event.content === null) return;
      const was = await rt.messages.recall(event.messageId);
      // The new text is not written back: the Logs module compares the edit against the old one.
      if (!was || was.content === event.content) return;
      await keepSlot(rt, config, "edit", channelId, {
        messageId: event.messageId,
        authorId: event.user.id,
        before: was.content.slice(0, 4000),
        content: event.content.slice(0, 4000),
        at,
      });
      return;
    }
    if (event.type === "MESSAGE_DELETE") {
      const was = await rt.messages.recall(event.messageId);
      if (!was) return;
      // Edited since: the text it had last. (Not forgotten here: the Logs module may still read it; it expires.)
      const edited = await freshSlot(rt, config, `edit:${channelId}`);
      const content = edited && edited.messageId === event.messageId ? edited.content : was.content;
      await keepSlot(rt, config, "del", channelId, { messageId: event.messageId, authorId: was.authorId, content: content.slice(0, 4000), at });
    }
  },

  async onSchedule(_key, payload, config, rt) {
    const kind = payload.kind === "edit" ? "edit" : "del";
    const channelId = idOf(payload.channelId);
    if (channelId) await freshSlot(rt, config, `${kind}:${channelId}`);
  },
});

// ── Reports ─────────────────────────────────────────────────────────────────────────────────────

const ReportsConfig = z
  .object({
    channelId: Snowflake.meta({ title: "Reports channel id", description: "Where the staff sees reports" }),
    cooldownSeconds: z.number().int().min(0).max(3600).default(60).meta({ title: "Seconds between two reports of a member", description: "0 = no wait" }),
    dmOnResolve: z.boolean().default(false).meta({ title: "Tell the reporter by DM when it is resolved" }),
  })
  .strict();
type ReportsConfig = z.output<typeof ReportsConfig>;

interface Report {
  n: number;
  reporterId: string;
  targetId: string;
  reason: string;
  channelId: string | null;
  messageId: string | null;
  excerpt: string;
  at: number;
  postId: string | null;
  status: "open" | "resolved" | "dismissed";
  log: string[];
}

/** Who handles reports: Timeout Members or Manage Messages. */
const isReportStaff = (permissions: string | null) => hasPermissions(permissions, ["moderate_members"]) || hasPermissions(permissions, ["manage_messages"]);

function reportMessage(r: Report, t: ModuleRuntime["t"], guildId: string): MessagePayload {
  const link = r.channelId && r.messageId ? `https://discord.com/channels/${guildId}/${r.channelId}/${r.messageId}` : null;
  const fields = [
    field(t("Reported member"), `<@${r.targetId}>`),
    field(t("Reported by"), `<@${r.reporterId}>`),
    field(t("Reported for"), clip(r.reason, 1024), false),
    ...(link ? [field(t("Reported message"), `[${t("Jump to the message")}](${link})`)] : []),
    ...(r.excerpt ? [field(t("Message excerpt"), clip(r.excerpt, 1024), false)] : []),
    ...(r.log.length ? [field(t("Staff actions"), clip(r.log.join("\n"), 1024), false)] : []),
  ];
  const status = r.status === "resolved" ? t("Closed as resolved") : r.status === "dismissed" ? t("Closed as dismissed") : t("Waiting for the staff");
  const color = r.status === "resolved" ? GREEN : r.status === "dismissed" ? GREY : RED;
  const button = (id: string, label: string, style: number) => ({ type: 2, style, label: clip(label, 80), custom_id: customId("reports", `${id}-${r.n}`) });
  return {
    embeds: [{ title: clip(`${t("Report #{n}", { n: r.n })} · ${status}`, 256), color, fields, timestamp: new Date(r.at).toISOString() }],
    components:
      r.status === "open"
        ? [
            {
              type: 1,
              components: [
                button("res", t("Mark resolved"), 3),
                button("dis", t("Dismiss"), 2),
                button("to", t("Timeout 1h"), 4),
                ...(r.messageId ? [button("del", t("Delete the message"), 4)] : []),
              ],
            },
          ]
        : [],
  };
}

/** The member outranks the target (the owner outranks all; nobody acts on the owner, the bot or themselves). */
async function outranks(rt: ModuleRuntime, target: string): Promise<string | null> {
  const me = rt.user?.id;
  if (!me) return rt.t("You do not have the permission for that.");
  if (target === me) return rt.t("You cannot time yourself out.");
  if (rt.botUserId && target === rt.botUserId) return rt.t("The bot cannot be timed out.");
  const owner = await rt.rest.getGuildOwner(rt.guildId);
  if (target === owner) return rt.t("The server's owner cannot be timed out.");
  if (me === owner) return null;
  const roles = await rt.rest.listRoles(rt.guildId);
  const place = (ids: string[]) => Math.max(0, ...roles.filter((r) => ids.includes(r.id)).map((r) => r.position));
  const theirs = await rt.rest.getMember(rt.guildId, target).then((m) => m.roles, () => [] as string[]);
  if (place(theirs) >= place(rt.memberRoles)) return rt.t("Their highest role is not below yours: you cannot time them out.");
  return null;
}

async function fileReport(
  rt: ModuleRuntime,
  config: ReportsConfig,
  input: { targetId: string; reason: string; channelId: string | null; messageId: string | null; excerpt: string }
): Promise<Reply> {
  const me = rt.user!.id;
  if (input.targetId === me) return ME(rt.t("You cannot report yourself."));
  const reason = input.reason.trim().slice(0, 400);
  if (!reason) return ME(rt.t("Say why you report it."));
  const wait = await claimCooldown(rt.kv, `cd:${me}`, config.cooldownSeconds, nowSec(rt));
  if (wait > 0) return ME(rt.t("You can send another report in {time}.", { time: duration(wait) }));
  const n = await rt.kv.incr("seq", 1);
  const r: Report = {
    n,
    reporterId: me,
    targetId: input.targetId,
    reason,
    channelId: input.channelId,
    messageId: input.messageId,
    excerpt: input.excerpt.slice(0, 300),
    at: rt.now().getTime(),
    postId: null,
    status: "open",
    log: [],
  };
  try {
    r.postId = (await rt.rest.sendMessage(config.channelId, reportMessage(r, rt.t, rt.guildId))).id;
  } catch (err) {
    rt.logger.warn("Reports: the reports channel refused", { message: messageOf(err) });
    // It reached nobody: the member may try again at once.
    await rt.kv.set(`cd:${me}`, 0);
    return ME(rt.t("The report could not reach the staff. Tell a moderator."));
  }
  await rt.kv.set(`r:${n}`, JSON.stringify(r));
  rt.emit("dc:report:created", { guildId: rt.guildId, reportId: n, reporterId: me, targetId: input.targetId });
  return ME(rt.t("Thanks: report #{n} went to the staff.", { n }));
}

const reportModal = (messageId: string, title: string, label: string): ModalPayload => ({
  custom_id: customId("reports", `msg-${messageId}`),
  title: clip(title, 45),
  components: [{ type: 1, components: [{ type: 4, custom_id: "reason", label: clip(label, 45), style: 2, required: true, max_length: 400 }] }],
});

export const reportsModule = defineDcModule({
  id: "reports",
  name: "Reports",
  description: "/report and a 'Report message' context menu: reports reach a staff channel with Resolve, Dismiss, Timeout 1h and Delete message buttons.",
  config: ReportsConfig,
  intents: 0,
  events: [],
  commands: () => [
    {
      name: "report",
      description: "Report a member to the staff",
      type: 1,
      options: [
        { name: "member", description: "Who", type: 6, required: true },
        { name: "reason", description: "What happened", type: 3, required: true, max_length: 400 },
      ],
    },
    { name: "Report message", description: "", type: 3 },
  ],
  plan(target, _config, where, full) {
    const lang = langOf(where.locale);
    if (target.kind === "command" && target.type === 3 && target.name === "Report message") {
      const messageId = idOf(target.target?.id);
      if (!messageId) return { deny: translate(lang, "Discord did not say which message.") };
      const modal = reportModal(messageId, translate(lang, "Report a message"), translate(lang, "Why do you report it?"));
      if (!full || !where.user) return { modal };
      const key = `ctx:${where.user.id}:${messageId}`;
      const saved = JSON.stringify({ authorId: idOf(target.target?.authorId), excerpt: (target.target?.content ?? "").slice(0, 300) });
      return {
        reply: true,
        ephemeral: true,
        // Who wrote it and what it said, for the form's answer: Discord sends them only now.
        modalAsync: async () => {
          await full().kv.set(key, saved);
          return modal;
        },
      };
    }
    // A button edits the report it is on (also when the answer is late); a refusal goes apart, privately.
    if (target.kind === "component") return { reply: false, ephemeral: true };
    return { reply: true, ephemeral: true };
  },

  async onCommand(invocation, config, rt) {
    if (!rt.user || invocation.name !== "report") return null;
    const target = idOf(invocation.options.member);
    if (!target) return ME(rt.t("Pick a member."));
    return fileReport(rt, config, { targetId: target, reason: String(invocation.options.reason ?? ""), channelId: rt.channelId, messageId: null, excerpt: "" });
  },

  async onModal(submit, config, rt) {
    if (!rt.user || !submit.id.startsWith("msg-")) return null;
    const messageId = idOf(submit.id.slice(4));
    if (!messageId || !rt.channelId) return ME(rt.t("Discord did not say which message."));
    const key = `ctx:${rt.user.id}:${messageId}`;
    let ctx = await readJson<{ authorId: string | null; excerpt: string }>(rt.kv, key);
    await rt.kv.set(key, "");
    if (!ctx?.authorId) {
      try {
        const m = await rt.rest.getMessage(rt.channelId, messageId);
        ctx = { authorId: m.authorId, excerpt: m.content };
      } catch (err) {
        rt.logger.info("Reports: the reported message could not be read", { message: messageOf(err) });
      }
    }
    if (!ctx?.authorId) return ME(rt.t("That message is gone."));
    return fileReport(rt, config, { targetId: ctx.authorId, reason: submit.fields.reason ?? "", channelId: rt.channelId, messageId, excerpt: ctx.excerpt ?? "" });
  },

  async onComponent(use, config, rt) {
    if (!rt.user) return null;
    const dash = use.id.indexOf("-");
    const action = use.id.slice(0, dash);
    const n = Number(use.id.slice(dash + 1));
    if (dash < 1 || !Number.isInteger(n) || n < 1) return null;
    if (!isReportStaff(rt.memberPermissions)) return ME(rt.t("Only the staff (Timeout Members or Manage Messages) can handle reports."));
    const r = await readJson<Report>(rt.kv, `r:${n}`);
    if (!r) return ME(rt.t("That report is gone."));
    if (r.status !== "open") return ME(rt.t("That report is already closed."));
    const by = `<@${rt.user.id}>`;
    try {
      switch (action) {
        case "res":
        case "dis": {
          // One click closes it, even when two moderators press at once.
          if ((await rt.kv.incr(`done:${n}`, 1)) !== 1) return ME(rt.t("That report is already closed."));
          r.status = action === "res" ? "resolved" : "dismissed";
          r.log.push(`${r.status === "resolved" ? "✅" : "✖️"} ${by}`);
          await rt.kv.set(`r:${n}`, JSON.stringify(r));
          rt.emit("dc:report:closed", { guildId: rt.guildId, reportId: n, status: r.status, moderatorId: rt.user.id });
          if (r.status === "resolved" && config.dmOnResolve) {
            try {
              await rt.rest.sendMessage(await rt.rest.openDm(r.reporterId), clip(rt.t("Your report #{n} was resolved by the staff. Thank you.", { n })));
            } catch {
              /* closed DMs */
            }
          }
          return { ...reportMessage(r, rt.t, rt.guildId), update: true };
        }
        case "to": {
          if (!hasPermissions(rt.memberPermissions, ["moderate_members"])) return ME(rt.t("You need Timeout Members for that."));
          const blocked = await outranks(rt, r.targetId);
          if (blocked) return ME(blocked);
          const until = new Date(rt.now().getTime() + 3_600_000).toISOString();
          await rt.rest.editMember(rt.guildId, r.targetId, { communicationDisabledUntil: until }, `Report #${n}: ${rt.user.name}`.slice(0, 400));
          r.log.push(`⏱️ ${rt.t("Timed out for 1 hour by {who}", { who: by })}`);
          await rt.kv.set(`r:${n}`, JSON.stringify(r));
          return { ...reportMessage(r, rt.t, rt.guildId), update: true };
        }
        case "del": {
          if (!hasPermissions(rt.memberPermissions, ["manage_messages"])) return ME(rt.t("You need Manage Messages for that."));
          if (!r.channelId || !r.messageId) return ME(rt.t("This report has no message."));
          await rt.rest.deleteMessage(r.channelId, r.messageId).catch((err) => {
            // Already gone is what was wanted.
            if (!(err instanceof DiscordApiError && err.status === 404)) throw err;
          });
          r.log.push(`🗑️ ${rt.t("Message deleted by {who}", { who: by })}`);
          await rt.kv.set(`r:${n}`, JSON.stringify(r));
          return { ...reportMessage(r, rt.t, rt.guildId), update: true };
        }
      }
    } catch (err) {
      rt.logger.warn("Reports: the action failed", { action, message: messageOf(err) });
      return ME(refusal(rt, err));
    }
    return null;
  },
});

// ── Channel tools ───────────────────────────────────────────────────────────────────────────────

const ChannelToolsConfig = z
  .object({
    timerStaffOnly: z
      .boolean()
      .default(false)
      .meta({ title: "Timers: only the staff (Manage Messages) can start one", description: "Off = every member can start a /timer" }),
    timerCooldownSeconds: z
      .number()
      .int()
      .min(0)
      .max(3600)
      .default(60)
      .meta({ title: "Timers: seconds between two timers of a member", description: "0 = no wait" }),
  })
  .strict();
type ChannelToolsConfig = z.output<typeof ChannelToolsConfig>;

// ── Timers (/timer, /timer-cancel) ──

/** Timers running at once in a server. */
export const MAX_TIMERS = 10;
const TIMER_MIN_MS = 10_000;
const TIMER_MAX_MS = 7 * 86_400_000;
/** A slot whose timer should have fired this long ago is free again (a lost schedule never holds it). */
const TIMER_STALE_MS = 10 * 60_000;

interface TimerRec {
  n: number;
  slot: number;
  channelId: string;
  messageId: string | null;
  authorId: string;
  label: string;
  endsAt: number;
}

const timerKey = (n: number) => `timer:${n}`;
const slotKey = (i: number) => `timer-slot:${i}`;
const timerSchedule = (n: number) => `timer-${n}`;

/** A slot's timer, or null when the slot is free (empty, or its timer is long past). */
function slotHolder(raw: unknown, now: number): { n: number; endsAt: number } | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const s = JSON.parse(raw) as { n?: unknown; endsAt?: unknown };
    if (typeof s.n !== "number" || typeof s.endsAt !== "number") return null;
    return s.endsAt + TIMER_STALE_MS < now ? null : { n: s.n, endsAt: s.endsAt };
  } catch {
    return null;
  }
}

/** Claims one of the server's MAX_TIMERS slots for timer `n` with a compare-and-set: the slot, or null when all are taken. */
async function claimTimerSlot(rt: ModuleRuntime, n: number, endsAt: number): Promise<number | null> {
  const now = rt.now().getTime();
  const value = JSON.stringify({ n, endsAt });
  for (let i = 0; i < MAX_TIMERS; i++) {
    const raw = await rt.kv.get(slotKey(i));
    if (slotHolder(raw, now)) continue;
    if (!rt.kv.swap) {
      await rt.kv.set(slotKey(i), value);
      return i;
    }
    if (await rt.kv.swap(slotKey(i), raw, value)) return i;
  }
  return null;
}

/** Frees timer `n`'s slot, if it still holds it. */
async function freeTimerSlot(rt: ModuleRuntime, rec: Pick<TimerRec, "n" | "slot">) {
  const raw = await rt.kv.get(slotKey(rec.slot));
  if (slotHolder(raw, 0)?.n !== rec.n) return;
  if (rt.kv.swap) await rt.kv.swap(slotKey(rec.slot), raw, "");
  else await rt.kv.set(slotKey(rec.slot), "");
}

/**
 * Takes timer `n`'s record for whoever finishes it (the schedule firing, or a cancel): one wins the
 * compare-and-set, so a timer never ends twice.
 */
async function takeTimer(rt: ModuleRuntime, n: number): Promise<TimerRec | null> {
  const raw = await rt.kv.get(timerKey(n));
  if (typeof raw !== "string" || !raw) return null;
  let rec: TimerRec;
  try {
    rec = JSON.parse(raw) as TimerRec;
  } catch {
    return null;
  }
  if (rt.kv.swap) {
    if (!(await rt.kv.swap(timerKey(n), raw, ""))) return null;
  } else await rt.kv.set(timerKey(n), "");
  await freeTimerSlot(rt, rec);
  return rec;
}

const timerLine = (rt: ModuleRuntime, rec: Pick<TimerRec, "n" | "label" | "endsAt">) => {
  const at = Math.floor(rec.endsAt / 1000);
  return rec.label
    ? rt.t("⏳ Timer #{n} · **{label}** · ends <t:{at}:R> (<t:{at}:T>)", { n: rec.n, label: rec.label, at })
    : rt.t("⏳ Timer #{n} · ends <t:{at}:R> (<t:{at}:T>)", { n: rec.n, at });
};

async function startTimer(options: Record<string, unknown>, config: ChannelToolsConfig, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  if (config.timerStaffOnly && !hasPermissions(rt.memberPermissions, ["manage_messages"])) return ME(rt.t("Only the staff (Manage Messages) can start timers here."));
  const channelId = rt.channelId;
  if (!channelId) return ME(rt.t("Run it in a channel."));
  const ms = parseDuration(String(options.duration ?? ""));
  if (!ms) return ME(rt.t("Write the duration like 30m, 2h, 7d or 1d12h."));
  if (ms < TIMER_MIN_MS || ms > TIMER_MAX_MS) return ME(rt.t("A timer runs from 10 seconds to 7 days."));
  const label = clip(String(options.label ?? "").trim(), 100);
  const cdKey = `timer-cd:${user.id}`;
  const wait = await claimCooldown(rt.kv, cdKey, config.timerCooldownSeconds, nowSec(rt));
  if (wait > 0) return ME(rt.t("Wait {time} before starting another timer.", { time: duration(wait) }));
  const n = await rt.kv.incr("timer-seq", 1);
  const endsAt = rt.now().getTime() + ms;
  const slot = await claimTimerSlot(rt, n, endsAt);
  if (slot === null) {
    // Refused: the member's wait is given back.
    await rt.kv.set(cdKey, 0);
    return ME(rt.t("This server already has {max} timers running. Wait for one to end, or cancel one with /timer-cancel.", { max: MAX_TIMERS }));
  }
  const rec: TimerRec = { n, slot, channelId, messageId: null, authorId: user.id, label, endsAt };
  try {
    const sent = await rt.rest.sendMessage(channelId, clip(`${timerLine(rt, rec)}\n-# ${rt.t("Started by <@{who}>", { who: user.id })}`));
    rec.messageId = sent.id;
  } catch (err) {
    rt.logger.warn("Channel tools: the timer could not be posted", { message: messageOf(err) });
    await freeTimerSlot(rt, rec);
    await rt.kv.set(cdKey, 0);
    return ME(refusal(rt, err));
  }
  await rt.kv.set(timerKey(n), JSON.stringify(rec));
  await rt.schedule.at(new Date(endsAt), { n }, timerSchedule(n));
  rt.emit("dc:timer:started", { guildId: rt.guildId, channelId, n, by: user.id, endsAt: new Date(endsAt).toISOString() });
  return ME(rt.t("Timer #{n} started: it ends <t:{at}:R>. /timer-cancel id:{n} stops it.", { n, at: Math.floor(endsAt / 1000) }));
}

async function cancelTimer(options: Record<string, unknown>, rt: ModuleRuntime): Promise<Reply> {
  const user = rt.user!;
  const n = Math.trunc(Number(options.id));
  const rec = Number.isSafeInteger(n) && n > 0 ? await readJson<TimerRec>(rt.kv, timerKey(n)) : null;
  if (!rec || typeof rec !== "object") return ME(rt.t("No running timer with that number."));
  if (rec.authorId !== user.id && !hasPermissions(rt.memberPermissions, ["manage_messages"])) {
    return ME(rt.t("Only who started it and the staff (Manage Messages) can cancel a timer."));
  }
  const taken = await takeTimer(rt, n);
  if (!taken) return ME(rt.t("No running timer with that number."));
  await rt.schedule.cancel(timerSchedule(n));
  if (taken.messageId) {
    const content = taken.label ? rt.t("🛑 Timer #{n} · **{label}** · cancelled", { n, label: taken.label }) : rt.t("🛑 Timer #{n} · cancelled", { n });
    await rt.rest.editMessage(taken.channelId, taken.messageId, { content: clip(content) }).catch(() => undefined);
  }
  rt.emit("dc:timer:cancelled", { guildId: rt.guildId, n, by: user.id });
  return ME(rt.t("Timer #{n} cancelled.", { n }));
}

/** The timer's end: its countdown message says so, and a new message tells its author. */
async function finishTimer(n: number, rt: ModuleRuntime) {
  const rec = await takeTimer(rt, n);
  if (!rec) return;
  const at = Math.floor(rec.endsAt / 1000);
  if (rec.messageId) {
    const content = rec.label
      ? rt.t("⌛ Timer #{n} · **{label}** · ended <t:{at}:R>", { n, label: rec.label, at })
      : rt.t("⌛ Timer #{n} · ended <t:{at}:R>", { n, at });
    await rt.rest.editMessage(rec.channelId, rec.messageId, { content: clip(content) }).catch(() => undefined);
  }
  const up = rec.label ? rt.t("⏰ Time's up: **{label}** · <@{who}>", { label: rec.label, who: rec.authorId }) : rt.t("⏰ Time's up · <@{who}>", { who: rec.authorId });
  await rt.rest.sendMessage(rec.channelId, clip(up)).catch((err: unknown) => {
    rt.logger.warn("Channel tools: the timer's end could not be posted", { channelId: rec.channelId, message: messageOf(err) });
  });
  rt.emit("dc:timer:ended", { guildId: rt.guildId, channelId: rec.channelId, n });
}

/** Discord's Manage Expressions (emojis, stickers, sounds): not among the gate permissions. */
const MANAGE_EXPRESSIONS = 1n << 30n;
const ADMINISTRATOR = 1n << 3n;
function canManageExpressions(bitfield: string | null): boolean {
  try {
    const bits = BigInt(bitfield ?? "0");
    return (bits & ADMINISTRATOR) === ADMINISTRATOR || (bits & MANAGE_EXPRESSIONS) === MANAGE_EXPRESSIONS;
  } catch {
    return false;
  }
}

/** Channel kinds a clone can make (threads belong to a channel or a message: not cloned). */
const CLONABLE = new Set([0, 2, 4, 5, 13, 15, 16]);

/** Discord's rule for emoji names: 2-32 letters, digits or `_`. */
const emojiName = (s: string) => /^[A-Za-z0-9_]{2,32}$/.test(s);

/**
 * An emoji as people paste it: `<:name:id>`, `<a:name:id>`, `name:id` or a bare id. Plain string
 * operations; the id must be digits.
 */
export function parseEmojiRef(text: string): { id: string; name: string | null; animated: boolean } | null {
  let s = text.trim();
  if (s.length > 100) return null;
  let animated = false;
  if (s.startsWith("<") && s.endsWith(">")) {
    s = s.slice(1, -1);
    if (s.startsWith("a:")) {
      animated = true;
      s = s.slice(1);
    }
    if (!s.startsWith(":")) return null;
    s = s.slice(1);
  }
  const colon = s.lastIndexOf(":");
  const id = colon === -1 ? s : s.slice(colon + 1);
  const name = colon === -1 ? null : s.slice(0, colon);
  if (!/^\d{15,20}$/.test(id)) return null;
  return { id, name: name && emojiName(name) ? name : null, animated };
}

/** Discord's refusal of a new emoji, in words. */
function emojiRefusal(rt: ModuleRuntime, err: unknown): string {
  if (err instanceof DiscordApiError) {
    if (err.body.includes("30008") || err.body.includes("Maximum number of emojis")) return rt.t("This server has no free emoji slots.");
    if (err.body.includes("50045") || err.body.includes("256")) return rt.t("That emoji's image is too big for Discord (256 KB at most).");
    if (err.status === 403) return rt.t("Discord refused: I need Manage Expressions.");
    if (err.status === 400) return rt.t("Discord refused that emoji.");
  }
  const text = messageOf(err);
  if (text.includes("256 KB")) return rt.t("That emoji's image is too big for Discord (256 KB at most).");
  if (text.includes("no emoji")) return rt.t("Discord has no emoji with that id.");
  return rt.t("Something went wrong talking to Discord.");
}

export const channelToolsModule = defineDcModule({
  id: "channel-tools",
  name: "Channel tools",
  description: "Staff: /clone a channel (type, category, permissions) and /stealemoji another server's emoji. Everyone: /timer, a countdown that says when time is up.",
  config: ChannelToolsConfig,
  intents: 0,
  events: [],
  commands: (config) => [
    {
      name: "clone",
      description: "Staff: copy a channel with its category and permissions",
      type: 1,
      default_member_permissions: permissionBits(["manage_channels"]),
      options: [
        { name: "channel", description: "Which channel (this one, if empty)", type: 7 },
        { name: "name", description: "The copy's name (the same, if empty)", type: 3, max_length: 100 },
      ],
    },
    {
      name: "stealemoji",
      description: "Staff: add another server's emoji to this one",
      type: 1,
      default_member_permissions: String(MANAGE_EXPRESSIONS),
      options: [
        { name: "emoji", description: "The emoji, or its id", type: 3, required: true, max_length: 100 },
        { name: "name", description: "Its name here (2-32 letters, digits or _)", type: 3, max_length: 32 },
      ],
    },
    {
      name: "timer",
      description: "Start a countdown in this channel; it says when time is up",
      type: 1,
      ...(config.timerStaffOnly ? { default_member_permissions: permissionBits(["manage_messages"]) } : {}),
      options: [
        { name: "duration", description: "How long: 30s, 10m, 1h30m, 2d (10 seconds to 7 days)", type: 3, required: true, max_length: 32 },
        { name: "label", description: "What it is for", type: 3, max_length: 100 },
      ],
    },
    {
      name: "timer-cancel",
      description: "Stop a running timer (yours, or any with Manage Messages)",
      type: 1,
      options: [{ name: "id", description: "The timer's number (on its message)", type: 4, required: true, min_value: 1 }],
    },
  ],
  plan: () => ({ reply: true, ephemeral: true }),

  async onCommand(invocation, config, rt) {
    if (!rt.user) return null;
    if (invocation.name === "timer") return startTimer(invocation.options, config, rt);
    if (invocation.name === "timer-cancel") return cancelTimer(invocation.options, rt);
    if (invocation.name === "clone") {
      if (!hasPermissions(rt.memberPermissions, ["manage_channels"])) return ME(rt.t("You need Manage Channels for that."));
      const source = idOf(invocation.options.channel) ?? rt.channelId;
      if (!source) return ME(rt.t("Run it in a channel."));
      try {
        const c = await rt.rest.getChannel(source);
        if (c.guildId && c.guildId !== rt.guildId) return ME(rt.t("That channel is not in this server."));
        if (!CLONABLE.has(c.type)) return ME(rt.t("Threads cannot be cloned."));
        const all = await rt.rest.listChannels(rt.guildId).catch(() => []);
        const original = all.find((x) => x.id === c.id)?.name ?? "channel";
        const typed = String(invocation.options.name ?? "").trim();
        const slow = slowmodeOf(c);
        const created = await rt.rest.createChannel(rt.guildId, {
          name: clip(typed || original, 100),
          type: c.type,
          parentId: c.parentId,
          overwrites: c.overwrites,
        });
        // Creating takes no slowmode in this REST layer: set it after, when it is known.
        if (slow) await rt.rest.editChannel(created.id, { slowmode: slow }).catch(() => undefined);
        rt.emit("dc:channel:cloned", { guildId: rt.guildId, from: c.id, channelId: created.id, by: rt.user.id });
        return ME(rt.t("Cloned <#{from}> as <#{to}>.", { from: c.id, to: created.id }));
      } catch (err) {
        rt.logger.warn("Channel tools: clone failed", { message: messageOf(err) });
        return ME(refusal(rt, err));
      }
    }
    if (invocation.name === "stealemoji") {
      if (!canManageExpressions(rt.memberPermissions)) return ME(rt.t("You need Manage Expressions for that."));
      const ref = parseEmojiRef(String(invocation.options.emoji ?? ""));
      if (!ref) return ME(rt.t("That is not a custom emoji. Paste one like <:name:id>, or its id."));
      const typed = String(invocation.options.name ?? "").trim();
      if (typed && !emojiName(typed)) return ME(rt.t("An emoji name is 2-32 letters, digits or _."));
      const name = typed || ref.name || `emoji_${ref.id.slice(-6)}`;
      try {
        const image = await discordEmojiImage(ref.id, ref.animated);
        const made = await rt.rest.createEmoji(rt.guildId, name, image, `/stealemoji by ${rt.user.name}`.slice(0, 400));
        return ME(rt.t("Added {emoji} as :{name}:.", { emoji: `<${made.animated ? "a" : ""}:${made.name}:${made.id}>`, name: made.name }));
      } catch (err) {
        rt.logger.warn("Channel tools: stealemoji failed", { message: messageOf(err) });
        return ME(emojiRefusal(rt, err));
      }
    }
    return null;
  },

  async onSchedule(key, payload, _config, rt) {
    const n = typeof payload.n === "number" ? payload.n : NaN;
    if (key.startsWith("timer-") && Number.isSafeInteger(n)) await finishTimer(n, rt);
  },
});

export const INFO_MODULES: DcModule[] = [infoModule, snipeModule, reportsModule, channelToolsModule] as DcModule[];

for (const m of INFO_MODULES) registerDcModule(m);
