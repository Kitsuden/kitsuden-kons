/**
 * kon-dc — web services the API's operator switches on with keys
 * ============================================================================
 *
 *   kick      who is live on Kick: its public API with an app token (KICK_CLIENT_ID, KICK_CLIENT_SECRET)
 *   bridge    an RSSHub instance (DISCORD_FEEDS_BRIDGE_URL) that turns TikTok, X and Instagram
 *             profiles into feeds: those networks publish none and their APIs are closed or paid
 *   search    web search for /search: a SearXNG instance (DISCORD_SEARCH_SEARXNG_URL) or Brave's
 *             API (BRAVE_SEARCH_API_KEY)
 *   youtube   the YouTube Data API (YOUTUBE_API_KEY): /youtube and subscriber counters
 *
 * Every URL here comes from the operator's environment or is a fixed host, never from a server's
 * settings: that is why these use a plain `fetch` (an operator's RSSHub or SearXNG often lives on a
 * private network), with the same 8 s and 1 MB caps as dc.http. Feeds a server owner writes still go
 * through dc.http's checked fetch. Keys never appear in errors or logs.
 */

import type { LiveStream } from "./dc.feeds";
import type { TextFetcher } from "./dc.http";

/** Who of these channels is live. */
export type LiveClient = (logins: string[]) => Promise<LiveStream[]>;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export type SafeSearch = "strict" | "moderate";

export type WebSearch = (query: string, safe: SafeSearch) => Promise<SearchHit[]>;

export interface VideoHit {
  id: string;
  title: string;
  channel: string;
  url: string;
}

export interface YouTubeClient {
  search(query: string, safe: SafeSearch): Promise<VideoHit[]>;
  /** A channel's subscriber count, or null when it hides it or does not exist. */
  subscribers(channelId: string): Promise<number | null>;
}

/** An RSSHub instance and how to read it. */
export interface FeedBridge {
  base: string;
  fetchText: TextFetcher;
}

export interface WebServices {
  kick: LiveClient | null;
  bridge: FeedBridge | null;
  search: WebSearch | null;
  youtube: YouTubeClient | null;
}

const TIMEOUT_MS = 8000;
const MAX_BYTES = 1024 * 1024;

/** The answer as text, refused past 1 MB. */
async function capped(res: Response): Promise<string> {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new Error("The answer is too large");
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("The answer is too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** GET a JSON document from a URL the operator set or a fixed host. `what` names it in errors (never the URL: it may hold a key). */
async function getJson(url: string, what: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${what} answered ${res.status}`);
  return JSON.parse(await capped(res));
}

/** An http(s) origin from the environment, or null (a path is kept: RSSHub may live under one). */
export function baseUrl(value: string | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password || u.search) return null;
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

// ── Kick ────────────────────────────────────────────────────────────────────────────────────────

/** Kick's channels by slug (up to 50 a call), with an app token from client credentials. */
export function kickClient(env: Record<string, string | undefined> = process.env): LiveClient | null {
  const id = env.KICK_CLIENT_ID?.trim();
  const secret = env.KICK_CLIENT_SECRET?.trim();
  if (!id || !secret) return null;
  let token: { value: string; until: number } | null = null;
  return async (slugs) => {
    if (!slugs.length) return [];
    if (!token || token.until < Date.now()) {
      const res = await fetch("https://id.kick.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Kick refused the app credentials (${res.status})`);
      const t = (await res.json()) as { access_token: string; expires_in?: number };
      token = { value: t.access_token, until: Date.now() + Math.max(60, (t.expires_in ?? 3600) - 60) * 1000 };
    }
    const q = slugs.slice(0, 50).map((s) => `slug=${encodeURIComponent(s)}`).join("&");
    const data = (await getJson(`https://api.kick.com/public/v1/channels?${q}`, "Kick", { authorization: `Bearer ${token.value}` })) as {
      data?: Array<{ slug: string; stream_title?: string; category?: { name?: string }; stream?: { is_live?: boolean; start_time?: string; thumbnail?: string } }>;
    };
    return (data.data ?? [])
      .filter((c) => c.stream?.is_live)
      .map((c) => ({
        login: c.slug.toLowerCase(),
        name: c.slug,
        title: c.stream_title ?? "",
        game: c.category?.name ?? "",
        startedAt: c.stream?.start_time ?? "",
        thumbnail: c.stream?.thumbnail ?? "",
      }));
  };
}

// ── The feed bridge (RSSHub) ────────────────────────────────────────────────────────────────────

export function feedBridge(env: Record<string, string | undefined> = process.env): FeedBridge | null {
  const base = baseUrl(env.DISCORD_FEEDS_BRIDGE_URL);
  if (!base) return null;
  return {
    base,
    fetchText: async (url) => {
      // Only the operator's bridge: a feed URL is built from its base, never taken from a server.
      if (!url.startsWith(`${base}/`)) throw new Error("Not a bridge URL");
      const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS * 2), headers: { accept: "application/rss+xml, application/xml, text/xml" } });
      return { status: res.status, text: await capped(res), contentType: res.headers.get("content-type") ?? "" };
    },
  };
}

// ── Web search ──────────────────────────────────────────────────────────────────────────────────

export function webSearch(env: Record<string, string | undefined> = process.env): WebSearch | null {
  const searx = baseUrl(env.DISCORD_SEARCH_SEARXNG_URL);
  if (searx) {
    return async (query, safe) => {
      const q = new URLSearchParams({ q: query, format: "json", safesearch: safe === "strict" ? "2" : "1" });
      const data = (await getJson(`${searx}/search?${q}`, "SearXNG")) as { results?: Array<{ title?: string; url?: string; content?: string }> };
      return (data.results ?? []).filter((r) => r.url?.startsWith("http")).slice(0, 5).map((r) => ({ title: r.title ?? r.url!, url: r.url!, snippet: r.content ?? "" }));
    };
  }
  const brave = env.BRAVE_SEARCH_API_KEY?.trim();
  if (brave) {
    return async (query, safe) => {
      const q = new URLSearchParams({ q: query, count: "5", safesearch: safe });
      const data = (await getJson(`https://api.search.brave.com/res/v1/web/search?${q}`, "Brave Search", { "x-subscription-token": brave })) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
      };
      return (data.web?.results ?? []).filter((r) => r.url?.startsWith("http")).slice(0, 5).map((r) => ({ title: r.title ?? r.url!, url: r.url!, snippet: r.description ?? "" }));
    };
  }
  return null;
}

// ── YouTube ─────────────────────────────────────────────────────────────────────────────────────

export function youtubeClient(env: Record<string, string | undefined> = process.env): YouTubeClient | null {
  const key = env.YOUTUBE_API_KEY?.trim();
  if (!key) return null;
  const api = "https://www.googleapis.com/youtube/v3";
  return {
    async search(query, safe) {
      const q = new URLSearchParams({ part: "snippet", type: "video", maxResults: "5", q: query, safeSearch: safe, key });
      const data = (await getJson(`${api}/search?${q}`, "YouTube")) as { items?: Array<{ id?: { videoId?: string }; snippet?: { title?: string; channelTitle?: string } }> };
      return (data.items ?? [])
        .filter((i) => i.id?.videoId && /^[\w-]{11}$/.test(i.id.videoId))
        .map((i) => ({ id: i.id!.videoId!, title: i.snippet?.title ?? "", channel: i.snippet?.channelTitle ?? "", url: `https://www.youtube.com/watch?v=${i.id!.videoId}` }));
    },
    async subscribers(channelId) {
      const q = new URLSearchParams({ part: "statistics", id: channelId, key });
      const data = (await getJson(`${api}/channels?${q}`, "YouTube")) as { items?: Array<{ statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean } }> };
      const s = data.items?.[0]?.statistics;
      if (!s || s.hiddenSubscriberCount || s.subscriberCount === undefined) return null;
      const n = Number(s.subscriberCount);
      return Number.isFinite(n) ? n : null;
    },
  };
}

/** Everything the environment switches on. */
export function webServices(env: Record<string, string | undefined> = process.env): WebServices {
  return { kick: kickClient(env), bridge: feedBridge(env), search: webSearch(env), youtube: youtubeClient(env) };
}
