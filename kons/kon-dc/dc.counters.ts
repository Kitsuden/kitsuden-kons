/**
 * kon-dc — statistics channels: counters in a channel's name, kept up to date
 * ============================================================================
 *
 *   A counter renames a channel the staff picked (usually a locked voice channel at the top) to a
 *   name with a number in it: "Members: 1,204". What it counts:
 *
 *     members   members (Discord's approximate count)        online    members online (approximate)
 *     humans    members who are not bots  ┐ read from the     boosts    the server's boosts
 *     bots      bots                      ├ member list:      youtube   a channel's subscribers (YOUTUBE_API_KEY)
 *     role      members with a role       ┘ Server Members    bluesky   a profile's followers (public API)
 *
 * Discord lets a channel be renamed twice every 10 minutes: refreshes are at least 10 minutes apart,
 * and a channel is renamed only when its name would change. The member list is read at most up to
 * 25,000 members; past that, humans, bots and role counters are left as they are.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { INTENTS, LocalId, Snowflake } from "./dc.contract";
import { presetSource } from "./dc.feeds";
import { fetchJson } from "./dc.http";
import { defineDcModule, messageOf, registerDcModule, render, type DcModule, type ModuleRuntime } from "./dc.modules";

const METRICS = ["members", "humans", "bots", "online", "boosts", "role", "youtube", "bluesky"] as const;
type Metric = (typeof METRICS)[number];

/** Counters that read the member list (and so need the Server Members intent). */
const FROM_LIST: readonly Metric[] = ["humans", "bots", "role"];
const MAX_MEMBER_PAGES = 25;

/** The name a counter gets when the staff wrote none (translated with rt.t). */
const DEFAULT_NAME: Record<Exclude<Metric, "role">, string> = {
  members: "Members: {n}",
  humans: "Humans: {n}",
  bots: "Bots: {n}",
  online: "Online: {n}",
  boosts: "Boosts: {n}",
  youtube: "Subscribers: {n}",
  bluesky: "Followers: {n}",
};

const Counter = z
  .object({
    id: LocalId.meta({ title: "Id" }),
    channelId: Snowflake.meta({ title: "Channel id", description: "The channel renamed with the number (a locked voice channel works best)" }),
    metric: z.enum(METRICS).meta({ title: "What it counts" }),
    name: z
      .string()
      .min(1)
      .max(90)
      .optional()
      .meta({ title: "Name", description: "The channel's name, with {{count}} where the number goes. Empty = \"Members: 1,204\" and the like" }),
    roleId: Snowflake.optional().meta({ title: "Role id", description: "For a role counter: the role" }),
    source: z.string().min(1).max(200).optional().meta({ title: "Channel or profile", description: "youtube: a channel id (UC…) or its link · bluesky: a handle (@name.bsky.social)" }),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.metric === "role" && !c.roleId) ctx.addIssue({ code: "custom", path: ["roleId"], message: "A role counter needs a role" });
    if (c.metric === "youtube" && !(c.source && presetSource("youtube", c.source))) ctx.addIssue({ code: "custom", path: ["source"], message: "Not a YouTube channel id or link" });
    if (c.metric === "bluesky" && !(c.source && presetSource("bluesky", c.source))) ctx.addIssue({ code: "custom", path: ["source"], message: "Not a Bluesky handle" });
  });
type Counter = z.output<typeof Counter>;

const CountersConfig = z
  .object({
    counters: z
      .array(Counter)
      .min(1)
      .max(10)
      .refine((c) => new Set(c.map((x) => x.id)).size === c.length, { message: "Two counters with the same id" })
      .refine((c) => new Set(c.map((x) => x.channelId)).size === c.length, { message: "Two counters in the same channel" })
      .meta({ title: "Counters" }),
    everyMinutes: z.number().int().min(10).max(1440).default(15).meta({ title: "Refresh every N minutes", description: "10 at least: Discord allows two renames per channel every 10 minutes" }),
  })
  .strict();
type CountersConfig = z.output<typeof CountersConfig>;

/** "1,204" in English, "1.204" in Spanish and Portuguese. */
export function formatCount(n: number, lang: string): string {
  return new Intl.NumberFormat(lang === "en" ? "en-US" : lang, { useGrouping: "always" } as unknown as Intl.NumberFormatOptions).format(n);
}

/** Members, bots and role holders from the member list, or null past MAX_MEMBER_PAGES. */
async function memberTally(rt: ModuleRuntime): Promise<{ humans: number; bots: number; roles: Map<string, number> } | null> {
  const tally = { humans: 0, bots: 0, roles: new Map<string, number>() };
  let after: string | undefined;
  for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
    const rows = await rt.rest.listMembers(rt.guildId, after, 1000);
    for (const m of rows) {
      if (m.bot) tally.bots++;
      else tally.humans++;
      for (const r of m.roles) tally.roles.set(r, (tally.roles.get(r) ?? 0) + 1);
    }
    if (rows.length < 1000) return tally;
    after = rows[rows.length - 1]!.id;
  }
  return null;
}

async function blueskyFollowers(rt: ModuleRuntime, handle: string): Promise<number | null> {
  const res = await fetchJson(rt.fetchText, `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`);
  const n = (res.data as { followersCount?: unknown } | null)?.followersCount;
  return res.status === 200 && typeof n === "number" ? n : null;
}

/** Each counter's number now (missing when it could not be read this time). */
export async function countAll(counters: Counter[], rt: ModuleRuntime): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const wants = (metrics: readonly Metric[]) => counters.some((c) => metrics.includes(c.metric));
  if (wants(["members", "online", "boosts"])) {
    const g = await rt.rest.guildCounts(rt.guildId);
    for (const c of counters) {
      if (c.metric === "members") out.set(c.id, g.members);
      if (c.metric === "online") out.set(c.id, g.online);
      if (c.metric === "boosts") out.set(c.id, g.boosts);
    }
  }
  if (wants(FROM_LIST)) {
    const t = await memberTally(rt);
    if (!t) rt.logger.warn("Counters: the server has more than 25,000 members; humans, bots and role counters are left as they are");
    for (const c of counters) {
      if (!t) break;
      if (c.metric === "humans") out.set(c.id, t.humans);
      if (c.metric === "bots") out.set(c.id, t.bots);
      if (c.metric === "role" && c.roleId) out.set(c.id, t.roles.get(c.roleId) ?? 0);
    }
  }
  for (const c of counters) {
    try {
      if (c.metric === "youtube") {
        if (!rt.web.youtube) {
          rt.logger.warn("Counters: YouTube counters need YOUTUBE_API_KEY in the API");
          continue;
        }
        const n = await rt.web.youtube.subscribers(presetSource("youtube", c.source ?? "")!);
        if (n !== null) out.set(c.id, n);
      }
      if (c.metric === "bluesky") {
        const n = await blueskyFollowers(rt, presetSource("bluesky", c.source ?? "")!);
        if (n !== null) out.set(c.id, n);
      }
    } catch (err) {
      rt.logger.warn("Counters: a follower count failed", { counter: c.id, message: messageOf(err) });
    }
  }
  return out;
}

/** The channel name for a number: the staff's template, or the default in the server's language. */
export function counterName(c: Pick<Counter, "metric" | "name">, n: number, rt: Pick<ModuleRuntime, "lang" | "t">, roleName?: string): string {
  const count = formatCount(n, rt.lang);
  if (c.name) return render(c.name, { count }).slice(0, 100);
  if (c.metric === "role") return `${roleName ?? "Role"}: ${count}`.slice(0, 100);
  return rt.t(DEFAULT_NAME[c.metric], { n: count }).slice(0, 100);
}

async function refresh(config: CountersConfig, rt: ModuleRuntime) {
  const numbers = await countAll(config.counters, rt);
  const roleNames = config.counters.some((c) => c.metric === "role" && !c.name) ? new Map((await rt.rest.listRoles(rt.guildId)).map((r) => [r.id, r.name])) : new Map<string, string>();
  for (const c of config.counters) {
    const n = numbers.get(c.id);
    if (n === undefined) continue;
    const name = counterName(c, n, rt, c.roleId ? roleNames.get(c.roleId) : undefined);
    // Renaming is limited (two per 10 minutes): only when the name changes.
    if ((await rt.kv.get(`name:${c.id}:${c.channelId}`)) === name) continue;
    try {
      await rt.rest.editChannel(c.channelId, { name });
      await rt.kv.set(`name:${c.id}:${c.channelId}`, name);
    } catch (err) {
      rt.logger.warn("Counters: could not rename a channel (Manage Channels?)", { counter: c.id, message: messageOf(err) });
    }
  }
}

export const countersModule = defineDcModule({
  id: "stat-channels",
  name: "Statistics channels",
  description: "Channels whose name shows a number kept up to date: members, humans, bots, online, boosts, a role's members, YouTube subscribers or Bluesky followers.",
  config: CountersConfig,
  intents: 0,
  intentsFor: (config) => (config.counters.some((c) => FROM_LIST.includes(c.metric)) ? INTENTS.GUILD_MEMBERS : 0),
  events: [],
  schedules: (config) => [{ key: "refresh", schedule: { everyMinutes: config.everyMinutes, timezone: "UTC" } }],
  async onSchedule(key, _payload, config, rt) {
    if (key === "refresh") await refresh(config, rt);
  },
  async onConfigure(enabled, config, rt) {
    // Show the numbers now, not at the first refresh.
    if (enabled) await refresh(config, rt);
  },
});

export const COUNTER_MODULES: DcModule[] = [countersModule as DcModule];
for (const m of COUNTER_MODULES) registerDcModule(m);
