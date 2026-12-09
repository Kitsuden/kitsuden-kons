/**
 * kon-dc — feeds: new posts, videos and streams, said in a channel
 * ============================================================================
 *
 *   rss       any RSS or Atom URL (https; fetched through dc.http's checks: no private addresses)
 *   youtube   a channel id (UC…): its videos feed
 *   reddit    a subreddit: its new posts
 *   bluesky   a handle (name.bsky.social, @name…, a profile link) or a did:plc: its posts' RSS
 *   twitch    a login: when it goes live (needs TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in the API)
 *   kick      a channel slug: when it goes live (needs KICK_CLIENT_ID and KICK_CLIENT_SECRET)
 *   steam     a game's app id or store link: its news and patch notes (Steam's own news RSS)
 *   tiktok    a username: new videos  ┐ read through the operator's RSSHub (DISCORD_FEEDS_BRIDGE_URL):
 *   x         a handle: new posts     ├ these networks publish no feed, and their APIs are closed or
 *   instagram a username: new posts   ┘ paid
 *
 * Sources may be written loosely (a channel or profile link, `r/name`, `@handle`): `presetSource`
 * turns them into the id or name their public URL takes.
 *
 * Polled every N minutes (a recurring schedule). The first poll of a feed only remembers what is
 * already there, so switching it on never floods a channel. At most 3 new items per feed and poll.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { LocalId, Snowflake } from "./dc.contract";
import { parseFeed, type FeedEntry, type TextFetcher } from "./dc.http";
import { baseVars, clip, defineDcModule, messageOf, registerDcModule, render, type DcModule, type ModuleRuntime } from "./dc.modules";

// ── Twitch ──────────────────────────────────────────────────────────────────────────────────────

export interface LiveStream {
  login: string;
  name: string;
  title: string;
  game: string;
  startedAt: string;
  thumbnail: string;
}

/** Who of these logins is live. Injected in tests; the default asks Twitch's Helix API. */
export type TwitchClient = (logins: string[]) => Promise<LiveStream[]>;

let token: { value: string; until: number } | null = null;

export function twitchClient(env: Record<string, string | undefined> = process.env): TwitchClient | null {
  const id = env.TWITCH_CLIENT_ID?.trim();
  const secret = env.TWITCH_CLIENT_SECRET?.trim();
  if (!id || !secret) return null;
  return async (logins) => {
    if (!logins.length) return [];
    if (!token || token.until < Date.now()) {
      const res = await fetch("https://id.twitch.tv/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: "client_credentials" }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Twitch refused the app credentials (${res.status})`);
      const t = (await res.json()) as { access_token: string; expires_in: number };
      token = { value: t.access_token, until: Date.now() + (t.expires_in - 60) * 1000 };
    }
    const q = logins.slice(0, 100).map((l) => `user_login=${encodeURIComponent(l)}`).join("&");
    const res = await fetch(`https://api.twitch.tv/helix/streams?${q}`, {
      headers: { "client-id": id, authorization: `Bearer ${token.value}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Twitch answered ${res.status}`);
    const data = (await res.json()) as { data: Array<{ user_login: string; user_name: string; title: string; game_name: string; started_at: string; thumbnail_url: string }> };
    return data.data.map((s) => ({
      login: s.user_login.toLowerCase(),
      name: s.user_name,
      title: s.title,
      game: s.game_name,
      startedAt: s.started_at,
      thumbnail: s.thumbnail_url.replace("{width}", "640").replace("{height}", "360"),
    }));
  };
}

// ── The module ──────────────────────────────────────────────────────────────────────────────────

const KINDS = ["rss", "youtube", "reddit", "bluesky", "twitch", "kick", "steam", "tiktok", "x", "instagram"] as const;
type Kind = (typeof KINDS)[number];

/** Kinds read through the operator's RSSHub, and their route there. */
const BRIDGED: Partial<Record<Kind, (name: string) => string>> = {
  tiktok: (u) => `/tiktok/user/@${encodeURIComponent(u)}`,
  x: (h) => `/twitter/user/${encodeURIComponent(h)}`,
  instagram: (u) => `/instagram/user/${encodeURIComponent(u)}`,
};
/** Kinds checked for a live stream instead of read as a feed. */
const LIVE: readonly Kind[] = ["twitch", "kick"];

const DEFAULT_MESSAGE: Record<Kind, string> = {
  rss: "📰 **{{feed.title}}**\n{{feed.link}}",
  youtube: "▶️ New video from {{feed.author}}: **{{feed.title}}**\n{{feed.link}}",
  reddit: "New in r/{{feed.source}}: **{{feed.title}}**\n{{feed.link}}",
  bluesky: "🦋 New post from @{{feed.source}}:\n{{feed.title}}\n{{feed.link}}",
  twitch: "🔴 **{{stream.name}}** is live: {{stream.title}} ({{stream.game}})\nhttps://twitch.tv/{{stream.login}}",
  kick: "🟢 **{{stream.name}}** is live on Kick: {{stream.title}} ({{stream.game}})\nhttps://kick.com/{{stream.login}}",
  steam: "🎮 **{{feed.title}}**\n{{feed.link}}",
  tiktok: "🎵 New TikTok from @{{feed.source}}: {{feed.title}}\n{{feed.link}}",
  x: "New post from @{{feed.source}}:\n{{feed.title}}\n{{feed.link}}",
  instagram: "📷 New post from @{{feed.source}}:\n{{feed.title}}\n{{feed.link}}",
};

/** The part of a link after `marker` (`/channel/`, `/r/`, `/profile/`), up to the next `/`, `?` or `#`. */
function after(source: string, marker: string): string | null {
  const at = source.indexOf(marker);
  if (at === -1) return null;
  const rest = source.slice(at + marker.length);
  let end = rest.length;
  for (const stop of ["/", "?", "#"]) {
    const i = rest.indexOf(stop);
    if (i !== -1 && i < end) end = i;
  }
  return rest.slice(0, end);
}

/** A Bluesky handle (`name.bsky.social`, a custom domain) or a `did:plc:` id, in lower case. */
function blueskyId(value: string): string | null {
  const v = value.toLowerCase();
  if (/^did:plc:[a-z2-7]{24}$/.test(v)) return v;
  if (v.length > 253) return null;
  const labels = v.split(".");
  if (labels.length < 2) return null;
  const ok = labels.every((l) => /^[a-z0-9-]{1,63}$/.test(l) && !l.startsWith("-") && !l.endsWith("-"));
  return ok && /^[a-z]/.test(labels[labels.length - 1]) ? v : null;
}

/** The host of an https link, or null. */
function httpsHost(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * A feed's source as its public URL takes it, from what the staff typed; null when it is not one.
 *   youtube  UC… or https://www.youtube.com/channel/UC…
 *   reddit   name, r/name, /r/name or a link to the subreddit
 *   bluesky  name.bsky.social, @name.bsky.social, https://bsky.app/profile/<handle>, or did:plc:…
 */
/** A name after an optional `@`, or the first path part (without `@`) of a link on one of `hosts`. */
function handle(s: string, host: string | null, hosts: string[]): string | null {
  if (host) {
    if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) return null;
    const name = after(s, `${host}/`);
    return name ? (name.startsWith("@") ? name.slice(1) : name) : null;
  }
  return s.startsWith("@") ? s.slice(1) : s;
}

export function presetSource(kind: Kind, source: string): string | null {
  const s = source.trim();
  const host = s.startsWith("https://") ? httpsHost(s) : null;
  switch (kind) {
    case "rss":
      return host ? s : null;
    case "youtube": {
      const id = host ? (host === "youtube.com" || host.endsWith(".youtube.com") ? after(s, "/channel/") : null) : s;
      return id && /^UC[\w-]{22}$/.test(id) ? id : null;
    }
    case "reddit": {
      const name = host
        ? host === "reddit.com" || host.endsWith(".reddit.com")
          ? after(s, "/r/")
          : null
        : s.startsWith("/r/")
          ? s.slice(3)
          : s.startsWith("r/")
            ? s.slice(2)
            : s;
      return name && /^[A-Za-z0-9_]{2,21}$/.test(name) ? name : null;
    }
    case "bluesky": {
      const handle = host ? (host === "bsky.app" ? after(s, "/profile/") : null) : s.startsWith("@") ? s.slice(1) : s;
      return handle ? blueskyId(handle) : null;
    }
    case "twitch":
      return /^[a-zA-Z0-9_]{3,25}$/.test(s) ? s : null;
    case "kick": {
      const slug = handle(s, host, ["kick.com"]);
      return slug && /^[a-zA-Z0-9_-]{3,25}$/.test(slug) ? slug.toLowerCase() : null;
    }
    case "steam": {
      // An app id, or a store link: https://store.steampowered.com/app/570/Dota_2/
      const id = host ? (host === "store.steampowered.com" ? after(s, "/app/") : null) : s;
      return id && /^\d{1,10}$/.test(id) ? id : null;
    }
    case "tiktok": {
      const name = handle(s, host, ["tiktok.com"]);
      return name && /^[A-Za-z0-9_.]{2,24}$/.test(name) ? name : null;
    }
    case "x": {
      const name = handle(s, host, ["x.com", "twitter.com"]);
      return name && /^[A-Za-z0-9_]{1,15}$/.test(name) ? name : null;
    }
    case "instagram": {
      const name = handle(s, host, ["instagram.com"]);
      return name && /^[A-Za-z0-9_.]{1,30}$/.test(name) ? name.toLowerCase() : null;
    }
  }
}

const Feed = z
  .object({
    id: LocalId.meta({ title: "Id" }),
    kind: z.enum(KINDS).meta({ title: "Kind" }),
    source: z.string().min(1).max(500).meta({ title: "Source", description: "rss: an https URL · youtube: a channel id (UC…) or its link · reddit: a subreddit (r/name) · bluesky: a handle (@name.bsky.social) · twitch, kick: a channel name · steam: a game's app id or store link · tiktok, x, instagram: a @username or profile link" }),
    channelId: Snowflake.meta({ title: "Channel id" }),
    message: z.string().min(1).max(2000).optional().meta({ title: "Message", description: "{{feed.title}} {{feed.link}} {{feed.author}}; twitch and kick: {{stream.name}} {{stream.title}} {{stream.game}}" }),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (presetSource(f.kind, f.source) === null) ctx.addIssue({ code: "custom", path: ["source"], message: `Not a ${f.kind} source` });
  });
type Feed = z.output<typeof Feed>;

const FeedsConfig = z
  .object({
    feeds: z
      .array(Feed)
      .min(1)
      .max(25)
      .refine((f) => new Set(f.map((x) => x.id)).size === f.length, { message: "Two feeds with the same id" })
      .meta({ title: "Feeds" }),
    everyMinutes: z.number().int().min(5).max(1440).default(10).meta({ title: "Check every N minutes" }),
  })
  .strict();

/** The URL a feed is read from: null for live kinds, and for bridged kinds without a bridge. */
export function feedUrl(f: Pick<Feed, "kind" | "source">, bridge?: string | null): string | null {
  const source = presetSource(f.kind, f.source);
  if (!source) return null;
  const route = BRIDGED[f.kind];
  if (route) return bridge ? `${bridge}${route(source)}` : null;
  if (f.kind === "steam") return `https://store.steampowered.com/feeds/news/app/${source}/`;
  if (f.kind === "rss") return source;
  if (f.kind === "youtube") return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(source)}`;
  if (f.kind === "reddit") return `https://www.reddit.com/r/${encodeURIComponent(source)}/new/.rss`;
  // Bluesky serves an RSS feed of each profile's posts; a handle and a did:plc both work there.
  if (f.kind === "bluesky") return `https://bsky.app/profile/${source}/rss`;
  return null;
}

const SEEN_KEEP = 60;

/** A feed the installation cannot read (no bridge, no app keys): not the owner's to fix. */
class NotConfigured extends Error {}

/**
 * What Watchtower shows for a feed (`status:<id>` in this module's kv, read by dc.health.ts), and
 * the problem it opens or closes. `posted` = it said something in its channel this time.
 */
async function recordFeed(f: Feed, rt: ModuleRuntime, result: { ok: true; posted: boolean } | { ok: false; error: unknown }) {
  const key = `status:${f.id}`;
  const raw = await rt.kv.get(key);
  let before: { lastOkAt?: string | null; lastPostAt?: string | null; failures?: number } | undefined;
  try {
    before = typeof raw === "string" ? (JSON.parse(raw) as typeof before) : undefined;
  } catch {
    before = undefined;
  }
  const now = rt.now().toISOString();
  const source = `feed:${f.id}`;
  rt.problems.outcome("feeds", result.ok);
  if (result.ok) {
    await rt.kv.set(key, JSON.stringify({ state: "ok", lastCheckAt: now, lastOkAt: now, lastPostAt: result.posted ? now : (before?.lastPostAt ?? null), failures: 0, error: null, cause: null }));
    rt.problems.clear("feeds", source);
    return;
  }
  const notConfigured = result.error instanceof NotConfigured;
  const message = messageOf(result.error);
  const cause = notConfigured ? "not-configured" : null;
  await rt.kv.set(
    key,
    JSON.stringify({
      state: notConfigured ? "not-configured" : "failing",
      lastCheckAt: now,
      lastOkAt: before?.lastOkAt ?? null,
      lastPostAt: before?.lastPostAt ?? null,
      failures: (before?.failures ?? 0) + 1,
      error: message.slice(0, 300),
      cause,
    })
  );
  rt.problems.report({
    area: "feeds",
    source,
    error: result.error,
    ...(cause ? { cause } : {}),
    message: `Feed "${f.id}" (${f.kind} ${f.source}): ${message}`.slice(0, 500),
    detail: { feedId: f.id, kind: f.kind, feedChannelId: f.channelId },
  });
}

async function pollFeed(f: Feed, rt: ModuleRuntime, fetchText: TextFetcher): Promise<boolean> {
  const bridged = !!BRIDGED[f.kind];
  if (bridged && !rt.web.bridge) {
    rt.logger.warn("Feeds: TikTok, X and Instagram feeds need DISCORD_FEEDS_BRIDGE_URL (an RSSHub instance) in the API", { feed: f.id });
    throw new NotConfigured("TikTok, X and Instagram feeds need DISCORD_FEEDS_BRIDGE_URL (an RSSHub instance) in the API");
  }
  const url = feedUrl(f, rt.web.bridge?.base);
  if (!url) return false;
  const res = await (bridged ? rt.web.bridge!.fetchText : fetchText)(url);
  if (res.status !== 200) throw new Error(`answered ${res.status}`);
  const entries = parseFeed(res.text);
  const raw = await rt.kv.get(`seen:${f.id}`);
  const seen = new Set<string>(typeof raw === "string" ? (JSON.parse(raw) as string[]) : []);
  const first = raw === undefined;
  const fresh = entries.filter((e) => !seen.has(e.id));
  const remember = [...fresh.map((e) => e.id), ...seen].slice(0, SEEN_KEEP);
  await rt.kv.set(`seen:${f.id}`, JSON.stringify(remember));
  if (first) return false;
  // Oldest first, at most 3: a feed that was down for a day does not post 30 messages.
  const posting = fresh.slice(0, 3).reverse();
  for (const e of posting) await post(f, e, rt);
  return posting.length > 0;
}

async function post(f: Feed, e: FeedEntry, rt: ModuleRuntime) {
  const scope = { ...baseVars(rt), feed: { ...e, source: presetSource(f.kind, f.source) ?? f.source, id: f.id } };
  await rt.rest.sendMessage(f.channelId, clip(render(f.message ?? DEFAULT_MESSAGE[f.kind], scope)));
  rt.emit("dc:feed:new", { guildId: rt.guildId, feedId: f.id, kind: f.kind, link: e.link, title: e.title });
}

const LIVE_SITE = {
  twitch: { url: "https://twitch.tv/", color: 0x9146ff, keys: "TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET" },
  kick: { url: "https://kick.com/", color: 0x53fc18, keys: "KICK_CLIENT_ID and KICK_CLIENT_SECRET" },
} as const;

async function pollLive(kind: keyof typeof LIVE_SITE, feeds: Feed[], rt: ModuleRuntime, client: TwitchClient | null) {
  if (!feeds.length) return;
  const site = LIVE_SITE[kind];
  if (!client) {
    rt.logger.warn(`Feeds: ${kind} feeds need ${site.keys} in the API`);
    for (const f of feeds) await recordFeed(f, rt, { ok: false, error: new NotConfigured(`${kind} feeds need ${site.keys} in the API`) });
    return;
  }
  const login = (f: Feed) => (presetSource(f.kind, f.source) ?? f.source).toLowerCase();
  let live: Map<string, LiveStream>;
  try {
    live = new Map((await client(feeds.map(login))).map((s) => [s.login, s]));
  } catch (err) {
    // The site failed: every feed of that kind failed this time.
    for (const f of feeds) await recordFeed(f, rt, { ok: false, error: err });
    throw err;
  }
  for (const f of feeds) {
    try {
      await postIfLive(f, live.get(login(f)), site, kind, rt);
    } catch (err) {
      await recordFeed(f, rt, { ok: false, error: err });
    }
  }
}

/** One live feed: posts when a new stream started; records its state either way. */
async function postIfLive(f: Feed, s: LiveStream | undefined, site: (typeof LIVE_SITE)[keyof typeof LIVE_SITE], kind: keyof typeof LIVE_SITE, rt: ModuleRuntime) {
  const last = await rt.kv.get(`live:${f.id}`);
  if (!s) {
    if (last) await rt.kv.set(`live:${f.id}`, "");
    await recordFeed(f, rt, { ok: true, posted: false });
    return;
  }
  if (last === s.startedAt) {
    await recordFeed(f, rt, { ok: true, posted: false });
    return;
  }
  await rt.kv.set(`live:${f.id}`, s.startedAt);
  const link = `${site.url}${s.login}`;
  await rt.rest.sendMessage(f.channelId, {
    content: clip(render(f.message ?? DEFAULT_MESSAGE[kind], { ...baseVars(rt), stream: s })),
    embeds: [
      {
        title: clip(s.title || s.name, 256),
        url: link,
        color: site.color,
        ...(s.thumbnail.startsWith("https://") ? { image: { url: s.thumbnail } } : {}),
        ...(s.game ? { footer: { text: s.game } } : {}),
      },
    ],
  });
  rt.emit("dc:feed:new", { guildId: rt.guildId, feedId: f.id, kind, link, title: s.title });
  await recordFeed(f, rt, { ok: true, posted: true });
}

export const feedsModule = defineDcModule({
  id: "feeds",
  name: "Feeds",
  description: "Posts new RSS items, YouTube videos, Reddit, Bluesky, TikTok, X and Instagram posts, Steam game news and Twitch or Kick streams going live in a channel.",
  config: FeedsConfig,
  intents: 0,
  events: [],
  schedules: (config) => [{ key: "poll", schedule: { everyMinutes: config.everyMinutes, timezone: "UTC" } }],
  async onSchedule(key, _payload, config, rt) {
    if (key !== "poll") return;
    for (const f of config.feeds.filter((x) => !LIVE.includes(x.kind))) {
      try {
        await recordFeed(f, rt, { ok: true, posted: await pollFeed(f, rt, rt.fetchText) });
      } catch (err) {
        rt.logger.warn("Feeds: a feed failed", { feed: f.id, kind: f.kind, message: messageOf(err) });
        await recordFeed(f, rt, { ok: false, error: err }).catch(() => undefined);
      }
    }
    for (const [kind, client] of [
      ["twitch", rt.twitch],
      ["kick", rt.web.kick],
    ] as const) {
      try {
        await pollLive(kind, config.feeds.filter((x) => x.kind === kind), rt, client);
      } catch (err) {
        rt.logger.warn(`Feeds: ${kind} failed`, { message: messageOf(err) });
      }
    }
  },
});

export const FEED_MODULES: DcModule[] = [feedsModule as DcModule];
for (const m of FEED_MODULES) registerDcModule(m);
