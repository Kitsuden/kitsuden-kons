/**
 * kon-dc — fetching what a server owner points at (feeds), without becoming a proxy into the network
 * ============================================================================
 *
 * A feed URL is written by whoever configures a server, and the API fetches it: that is a server-side
 * request to an address someone else chose. So, before each request and each redirect:
 *
 *   · https only, no user:password, default port only;
 *   · the host's addresses are resolved and REFUSED when any is private, loopback, link-local
 *     (cloud metadata 169.254.169.254), CGNAT, multicast or unspecified, IPv4 or IPv6;
 *   · redirects are followed by hand (at most 3) and each target is checked again;
 *   · 8 s and 1 MB at most; only text answers.
 *
 * DNS can still answer differently between the check and the connection (rebinding); the window is
 * small and the answers are only parsed as feeds, never returned to the caller as they are.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class FetchRefused extends Error {}

/** Fetches a text resource. Injected in tests. */
export type TextFetcher = (url: string) => Promise<{ status: number; text: string; contentType: string }>;

const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 8000;

function v4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** An IPv6 address as eight 16-bit groups, or null when it is not one (handles `::` and a dotted tail). */
function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().replace(/%.*$/, "");
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const o = dotted.slice(1).map(Number);
    if (o.some((n) => n > 255)) return null;
    text = text.slice(0, dotted.index) + ((o[0]! << 8) | o[1]!).toString(16) + ":" + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}

const v4Of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/**
 * Is this address one a feed must never reach? IPv6 is read by value, not by its spelling: the URL
 * parser writes `::ffff:127.0.0.1` as `::ffff:7f00:1`, and an IPv4 address also hides inside
 * IPv4-compatible (`::7f00:1`), 6to4 (`2002:7f00:1::`), NAT64 (`64:ff9b::7f00:1`) and Teredo forms.
 */
export function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return v4Private(ip);
  const g = v6Groups(ip);
  if (!g) return true; // not an address we can read: refuse
  const first96Zero = g.slice(0, 6).every((x) => x === 0);
  if (first96Zero) return true; // ::, ::1 and the deprecated IPv4-compatible forms
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4Private(v4Of(g[6]!, g[7]!)); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64 (local-use prefix included)
  if (g[0] === 0x2002) return v4Private(v4Of(g[1]!, g[2]!)); // 6to4 embeds the IPv4 address
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  const top = g[0]!;
  return (
    (top & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (top & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (top & 0xffc0) === 0xfec0 || // fec0::/10 site-local
    (top & 0xff00) === 0xff00 || // multicast
    (top === 0x2001 && g[1] === 0xdb8) // documentation
  );
}

/** Throws FetchRefused unless the URL may be fetched. */
export async function checkUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchRefused("Not a URL");
  }
  if (url.protocol !== "https:") throw new FetchRefused("Only https feeds");
  if (url.username || url.password || url.port) throw new FetchRefused("No credentials or ports in feed URLs");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(privateAddress)) throw new FetchRefused("That host is not reachable from here");
  return url;
}

/** The default fetcher: checked, redirects by hand, time and size caps. */
export const safeFetchText: TextFetcher = async (raw) => {
  let url = await checkUrl(raw);
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "user-agent": "kon-dc feeds (+https://github.com/Kitsuden/kitsuden-kons)", accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, application/json;q=0.8, */*;q=0.5" },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = await checkUrl(new URL(res.headers.get("location")!, url).toString());
      continue;
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw new FetchRefused("Too large");
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new FetchRefused("Too large");
      }
      chunks.push(value);
    }
    return { status: res.status, text: new TextDecoder().decode(Buffer.concat(chunks)), contentType };
  }
  throw new FetchRefused("Too many redirects");
};

/**
 * A JSON document through the same checked fetcher (the levels import reads MEE6's public
 * leaderboard with it). Gives the status and the parsed body, or null when it is not JSON.
 */
export async function fetchJson(fetchText: TextFetcher, url: string): Promise<{ status: number; data: unknown }> {
  const res = await fetchText(url);
  let data: unknown = null;
  try {
    data = JSON.parse(res.text);
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

// ── Feeds: a small RSS / Atom reader ────────────────────────────────────────────────────────────

export interface FeedEntry {
  id: string;
  title: string;
  link: string;
  author: string;
  published: string;
  image: string;
}

/** Removes tags until none is left (a tag split by another, `<scr<b>ipt`, cannot survive one pass). */
function stripTags(s: string): string {
  let out = s;
  for (let i = 0; i < 10; i++) {
    const next = out.replace(/<[^<>]*>/g, "");
    if (next === out) break;
    out = next;
  }
  // What is left of a tag that never closed goes too: feed text is plain text for Discord.
  return out.replace(/</g, "‹");
}

const decode = (s: string) =>
  stripTags(
    s
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n) % 0x110000))
      .replace(/&amp;/g, "&")
  ).trim();

/** ASCII-only lowercase: same length as the input, so an index in one is an index in the other. */
const lowerAscii = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
const BOUNDARY = /[\s>/]/;

/**
 * The text inside the first <name>…</name>, found with indexOf: a regex with a lazy body tried from
 * every "<name" of a hostile feed (a megabyte of unclosed tags) rescans the rest each time, which is
 * quadratic. This reads the document once.
 */
function tag(block: string, name: string): string {
  const lower = lowerAscii(block);
  const n = name.toLowerCase();
  let i = lower.indexOf("<" + n);
  while (i >= 0 && !BOUNDARY.test(lower[i + n.length + 1] ?? "")) i = lower.indexOf("<" + n, i + 1);
  if (i < 0) return "";
  const gt = lower.indexOf(">", i);
  if (gt < 0) return "";
  const close = lower.indexOf("</" + n + ">", gt + 1);
  return close < 0 ? "" : decode(block.slice(gt + 1, close));
}

/** An entry larger than this is not a real entry: skipped, never parsed. */
const MAX_ENTRY_CHARS = 30_000;

/** The first 30 <item>/<entry> blocks, in one pass over the document. */
function entryBlocks(xml: string): string[] {
  const lower = lowerAscii(xml);
  const out: string[] = [];
  let from = 0;
  while (out.length < 30) {
    let start = -1;
    let name = "";
    for (const candidate of ["item", "entry"]) {
      let i = lower.indexOf("<" + candidate, from);
      while (i >= 0 && !BOUNDARY.test(lower[i + candidate.length + 1] ?? "")) i = lower.indexOf("<" + candidate, i + 1);
      if (i >= 0 && (start < 0 || i < start)) {
        start = i;
        name = candidate;
      }
    }
    if (start < 0) break;
    const close = lower.indexOf("</" + name + ">", start);
    if (close < 0) break;
    const end = close + name.length + 3;
    if (end - start <= MAX_ENTRY_CHARS) out.push(xml.slice(start, end));
    from = end;
  }
  return out;
}

function attr(block: string, name: string, attribute: string, where?: RegExp): string {
  const re = new RegExp(`<${name}\\b([^>]*)/?>`, "gi");
  for (const m of block.matchAll(re)) {
    if (where && !where.test(m[1])) continue;
    const a = new RegExp(`${attribute}="([^"]*)"`, "i").exec(m[1]);
    if (a) return decode(a[1]);
  }
  return "";
}

/** The entries of an RSS 2.0 or Atom document, newest first as the feed lists them (up to 30). */
export function parseFeed(xml: string): FeedEntry[] {
  const blocks = entryBlocks(xml);
  return blocks
    .map((b) => {
      const link = tag(b, "link") || attr(b, "link", "href", /rel="alternate"|^(?![\s\S]*rel=)/) || attr(b, "link", "href");
      const id = tag(b, "guid") || tag(b, "id") || tag(b, "yt:videoId") || link;
      return {
        id: id.slice(0, 300),
        // Bluesky posts (and some RSS items) have no title: their text stands in.
        title: (tag(b, "title") || tag(b, "description")).slice(0, 300),
        link: /^https?:\/\//.test(link) ? link.slice(0, 500) : "",
        author: (tag(b, "author") || tag(b, "dc:creator") || tag(b, "name")).slice(0, 100),
        published: tag(b, "pubDate") || tag(b, "published") || tag(b, "updated"),
        image: (attr(b, "media:thumbnail", "url") || attr(b, "enclosure", "url", /type="image/)).slice(0, 500),
      };
    })
    .filter((e) => e.id && (e.title || e.link));
}
