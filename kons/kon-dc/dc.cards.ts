/**
 * kon-dc — image cards (rank, wallet, leaderboard, a stat card)
 * ============================================================================
 *
 * A card is SVG drawn here (fixed layouts, escaped text, colours from a validated theme) and turned
 * into PNG by a renderer: `sharp` (libvips + librsvg), which the API already ships. Kitsuden's API
 * resolves it at run time; with no renderer the modules fall back to embeds, never to an error.
 *
 *   · Avatars are fetched from Discord's CDN ONLY (cdn.discordapp.com), as PNG, at most 1 MB and
 *     3 s, and inlined as data URIs: the SVG never makes the renderer fetch anything itself.
 *   · Text needs a font in the image the API runs in: Debian has DejaVu; on Alpine add
 *     `font-dejavu` (or Noto). With no font, librsvg draws boxes, not text.
 *   · Nothing user-written becomes markup: every text goes through `xml()`, every colour through
 *     `hex()`, every number through `Number()`.
 *
 * The rank and welcome cards share a STYLE (`CardStyle`): a background from the built-in gallery
 * (`CARD_BACKDROPS`, drawn here as SVG: gradients and patterns, no third-party pictures), a plain
 * colour, or a picture the server uploaded; how solid the panel over it is; the avatar's shape. With
 * no style a card is drawn byte for byte as before. A picture is a paid feature (`cardImagesAllowed`
 * in dc.extensions.ts): it is downloaded once from Discord's CDN (an attachment of a command), checked
 * by its magic number, re-encoded to the card's size with sharp, kept in the kon's storage
 * (`ctx.storage`, under `private/kon-dc/cards/`) and inlined as a data URI when the card is drawn.
 */

import { randomInt } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";

import { z } from "@kitsuden/kon-sdk/zod";

import { cardImagesAllowedOf } from "./dc.extensions";
import type { DiscordFile, DiscordRest } from "./dc.rest";

// ── Renderer ────────────────────────────────────────────────────────────────────────────────────

/** SVG in, PNG out. */
export type PngRenderer = (svg: string) => Promise<Uint8Array>;

/** A picture in (PNG, JPEG or WebP), the same picture out as JPEG, cropped to `width` × `height`. */
export type ImageProcessor = (bytes: Uint8Array, width: number, height: number) => Promise<Uint8Array>;

interface SharpChain {
  png(): SharpChain;
  jpeg(options?: Record<string, unknown>): SharpChain;
  rotate(): SharpChain;
  resize(width: number, height: number, options?: Record<string, unknown>): SharpChain;
  toBuffer(): Promise<Buffer>;
}
type Sharp = (input: Buffer, opts?: Record<string, unknown>) => SharpChain;

let sharpModule: Promise<Sharp | null> | null = null;
let sharpLoad: Promise<PngRenderer | null> | null = null;
let sharpImages: Promise<ImageProcessor | null> | null = null;

/** `sharp` itself: from the kon's own location, or from the API's working directory. */
function loadSharp(): Promise<Sharp | null> {
  sharpModule ??= (async () => {
    const name = "sharp";
    const attempts: Array<() => Promise<unknown>> = [
      () => import(/* @vite-ignore */ name),
      async () => createRequire(join(process.cwd(), "index.js"))(name),
    ];
    for (const attempt of attempts) {
      try {
        const mod = (await attempt()) as { default?: Sharp } & Sharp;
        const sharp = (mod.default ?? mod) as Sharp;
        if (typeof sharp !== "function") continue;
        return sharp;
      } catch {
        /* try the next place */
      }
    }
    return null;
  })();
  return sharpModule;
}

/**
 * `sharp` as a renderer, if this process can load it: from the kon's own location, or from the
 * API's working directory (kons run inside the API, which depends on sharp). Null when neither has it.
 */
export function sharpRenderer(): Promise<PngRenderer | null> {
  sharpLoad ??= loadSharp().then((sharp) => (sharp ? async (svg: string) => new Uint8Array(await sharp(Buffer.from(svg), { density: 96 }).png().toBuffer()) : null));
  return sharpLoad;
}

/** Pixels a background picture may have before it is decoded (a 1 MB file can claim a huge size). */
const MAX_INPUT_PIXELS = 40_000_000;

/** `sharp` as the processor of background pictures; null without sharp (pictures are then refused). */
export function sharpProcessor(): Promise<ImageProcessor | null> {
  sharpImages ??= loadSharp().then((sharp) =>
    sharp
      ? async (bytes: Uint8Array, width: number, height: number) =>
          new Uint8Array(
            await sharp(Buffer.from(bytes), { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
              .rotate()
              .resize(width, height, { fit: "cover", position: "centre" })
              .jpeg({ quality: 85, mozjpeg: true })
              .toBuffer()
          )
      : null
  );
  return sharpImages;
}

// ── Avatars ─────────────────────────────────────────────────────────────────────────────────────

export interface CardUser {
  id: string;
  name: string;
  /** Discord's avatar hash (null = the default avatar). */
  avatar?: string | null;
  /** A server avatar hash, when the member set one (needs the guild id). */
  guildAvatar?: string | null;
}

/** Fetches an image. Injected in tests; the default only reaches Discord's CDN. */
export type ImageFetcher = (url: string) => Promise<Uint8Array | null>;

const CDN = "https://cdn.discordapp.com/";
const MAX_AVATAR_BYTES = 1024 * 1024;

export function avatarUrl(user: CardUser, guildId?: string): string {
  if (user.guildAvatar && guildId) return `${CDN}guilds/${guildId}/users/${user.id}/avatars/${user.guildAvatar}.png?size=128`;
  if (user.avatar && /^(a_)?[0-9a-f]{32}$/.test(user.avatar)) return `${CDN}avatars/${user.id}/${user.avatar}.png?size=128`;
  // The default avatars: (id >> 22) % 6 for the new usernames.
  const index = /^\d{15,20}$/.test(user.id) ? Number((BigInt(user.id) >> 22n) % 6n) : 0;
  return `${CDN}embed/avatars/${index}.png`;
}

/**
 * Where card images may come from: Discord's CDN and media proxy, plus the hosts an installation
 * names in DISCORD_CARD_IMAGE_HOSTS (comma-separated, e.g. its own media host for item art).
 */
export function imageHostAllowed(url: string, env: Record<string, string | undefined> = process.env): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const extra = (env.DISCORD_CARD_IMAGE_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return ["cdn.discordapp.com", "media.discordapp.net", ...extra].includes(u.hostname.toLowerCase());
}

export const fetchDiscordImage: ImageFetcher = async (url) => {
  if (!imageHostAllowed(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: "error" });
    if (!res.ok || !/^image\/(png|jpeg)/.test(res.headers.get("content-type") ?? "")) return null;
    const length = Number(res.headers.get("content-length") ?? 0);
    if (length > MAX_AVATAR_BYTES) return null;
    const data = new Uint8Array(await res.arrayBuffer());
    return data.byteLength <= MAX_AVATAR_BYTES ? data : null;
  } catch {
    return null;
  }
};

const dataUri = (png: Uint8Array) => `data:image/png;base64,${Buffer.from(png).toString("base64")}`;

// ── Background pictures ─────────────────────────────────────────────────────────────────────────

/** The largest picture a member or a server may upload for a card. */
export const MAX_CARD_IMAGE_BYTES = 1024 * 1024;

/** What a picture's first bytes say it is: PNG, JPEG or WebP, or null (the name and the header are not trusted). */
export function imageType(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** A picture as a data URI, or null when its bytes are not PNG, JPEG or WebP. */
function pictureUri(bytes: Uint8Array): string | null {
  const type = imageType(bytes);
  return type ? `data:${type};base64,${Buffer.from(bytes).toString("base64")}` : null;
}

/** Where a command's attachment may be downloaded from: Discord's CDN and media proxy, nothing else. */
export function attachmentHostAllowed(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  return u.hostname === "cdn.discordapp.com" || u.hostname === "media.discordapp.net";
}

/** Downloads an attachment: its bytes, "too-big" past 1 MB, or null (not Discord's CDN, an error). */
export type AttachmentFetcher = (url: string) => Promise<Uint8Array | "too-big" | null>;

export const fetchDiscordAttachment: AttachmentFetcher = async (url) => {
  if (!attachmentHostAllowed(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!res.ok || !res.body) return null;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_CARD_IMAGE_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return "too-big";
    }
    // The header can lie or be missing: the body is counted as it arrives.
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CARD_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return "too-big";
      }
      chunks.push(value);
    }
    return new Uint8Array(Buffer.concat(chunks));
  } catch {
    return null;
  }
};

/** Where a picture is kept: the kon's storage (`ctx.storage`), which picks the bucket. */
export interface CardStore {
  put(key: string, content: Buffer, contentType: string): Promise<unknown>;
  get(key: string): Promise<Buffer | Uint8Array | null>;
  delete(key: string): Promise<void>;
}

/** Whose picture: a member's on their rank card, or the server's on the welcome card. */
export type CardImageSlot = { card: "rank"; userId: string } | { card: "welcome" };

/** The size a slot's picture is cut to: the card's own. */
export const CARD_IMAGE_SIZE = { rank: [934, 282], welcome: [720, 240] } as const;

/** The storage key of a slot (null for ids that are not Discord's): nothing typed by a person is in it. */
export function cardImageKey(guildId: string, slot: CardImageSlot): string | null {
  if (!/^\d{15,20}$/.test(guildId)) return null;
  if (slot.card === "welcome") return `private/kon-dc/cards/${guildId}/welcome.jpg`;
  return /^\d{15,20}$/.test(slot.userId) ? `private/kon-dc/cards/${guildId}/rank/${slot.userId}.jpg` : null;
}

/** Why a picture was not saved. */
export type CardImageRefusal = "plan" | "unavailable" | "fetch" | "size" | "type";

// ── Safe pieces of SVG ──────────────────────────────────────────────────────────────────────────

/** Text for markup: escaped, without control characters, cut to `max`. */
export function xml(text: unknown, max = 60): string {
  const s = String(text ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
  const cut = [...s].length > max ? `${[...s].slice(0, max - 1).join("")}…` : s;
  return cut.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A colour, or the fallback: only `#rrggbb` passes. */
export function hex(value: unknown, fallback: string): string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

const num = (n: unknown) => (Number.isFinite(Number(n)) ? Number(n) : 0);
const fmt = (n: unknown) => new Intl.NumberFormat("en-US", { notation: num(n) >= 1e6 ? "compact" : "standard", maximumFractionDigits: 1 }).format(num(n));

/** Colours of a card. Every field is checked by `hex()`. */
export interface CardTheme {
  background?: string;
  panel?: string;
  accent?: string;
  text?: string;
  muted?: string;
}

const DEFAULT_THEME: Required<CardTheme> = {
  background: "#1e1f22",
  panel: "#2b2d31",
  accent: "#5865f2",
  text: "#f2f3f5",
  muted: "#b5bac1",
};

function themeOf(t: CardTheme | undefined): Required<CardTheme> {
  return {
    background: hex(t?.background, DEFAULT_THEME.background),
    panel: hex(t?.panel, DEFAULT_THEME.panel),
    accent: hex(t?.accent, DEFAULT_THEME.accent),
    text: hex(t?.text, DEFAULT_THEME.text),
    muted: hex(t?.muted, DEFAULT_THEME.muted),
  };
}

const FONT = `font-family="DejaVu Sans, Noto Sans, Segoe UI, Arial, sans-serif"`;

// ── Card style: the gallery, the panel's opacity, the avatar's shape ────────────────────────────

/** The built-in backgrounds, drawn below as SVG. Their ids are stored: never rename one. */
export const CARD_BACKDROPS = ["aurora", "sunset", "ocean", "forest", "midnight", "candy", "ember", "grid", "dots", "stripes", "waves", "neon"] as const;
export type CardBackdrop = (typeof CARD_BACKDROPS)[number];

/** The gallery's names as members read them (English; the bot translates them). */
export const CARD_BACKDROP_NAMES: Record<CardBackdrop, string> = {
  aurora: "Aurora",
  sunset: "Sunset",
  ocean: "Ocean",
  forest: "Forest",
  midnight: "Starry night",
  candy: "Candy",
  ember: "Embers",
  grid: "Grid",
  dots: "Dots",
  stripes: "Stripes",
  waves: "Waves",
  neon: "Neon",
};

export const AVATAR_SHAPES = ["circle", "rounded"] as const;
export type AvatarShape = (typeof AVATAR_SHAPES)[number];

export const isBackdrop = (v: unknown): v is CardBackdrop => typeof v === "string" && (CARD_BACKDROPS as readonly string[]).includes(v);
export const isAvatarShape = (v: unknown): v is AvatarShape => v === "circle" || v === "rounded";

/** How a card is drawn beyond its colours. Every field optional; none at all = the card as it always was. */
export interface CardStyle {
  /** A background from the gallery. */
  backdrop?: CardBackdrop | null;
  /** A background picture (PNG, JPEG or WebP bytes, already checked and cut to size): wins over `backdrop`. */
  image?: Uint8Array | null;
  /** How solid the panel over the background is, 0-100 (default 70 over a gallery background or a picture). */
  overlay?: number | null;
  avatar?: AvatarShape | null;
}

/** A style as modules give it: the picture by its slot, read from storage by the kit (if the plan allows it). */
export interface CardStyleInput extends Omit<CardStyle, "image"> {
  imageSlot?: CardImageSlot | null;
}

const DEFAULT_OVERLAY = 70;

type Stop = readonly [offset: number, colour: string, opacity?: number];
const stops = (list: readonly Stop[]) => list.map(([o, c, a]) => `<stop offset="${o}" stop-color="${c}"${a === undefined ? "" : ` stop-opacity="${a}"`}/>`).join("");
const linear = (id: string, list: readonly Stop[], x2 = 1, y2 = 1) => `<linearGradient id="${id}" x1="0" y1="0" x2="${x2}" y2="${y2}">${stops(list)}</linearGradient>`;
const radial = (id: string, list: readonly Stop[]) => `<radialGradient id="${id}" cx="0.5" cy="0.5" r="0.5">${stops(list)}</radialGradient>`;
const r1 = (n: number) => Math.round(n * 10) / 10;

/** A fixed pseudo-random sequence (stars, sparks, trees): the same picture every time. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A filled wave across the card: the area under a sine line, from `base` (y) with `amp`. */
function wave(W: number, H: number, base: number, amp: number, period: number, phase: number, fill: string, opacity: number): string {
  const points: string[] = [];
  for (let x = 0; x <= W; x += 20) points.push(`${x},${r1(base + amp * Math.sin(x / period + phase))}`);
  return `<path d="M0,${H} L${points.join(" L")} L${W},${H} Z" fill="${fill}" fill-opacity="${opacity}"/>`;
}

type Drawing = { defs: string; body: string };

/** The gallery: each background for a card of W × H. Fixed colours: no theme or text reaches them. */
const GALLERY: Record<CardBackdrop, (W: number, H: number) => Drawing> = {
  aurora: (W, H) => ({
    defs:
      linear("bd-base", [[0, "#07141f"], [1, "#16324a"]]) +
      radial("bd-a", [[0, "#2de2a6", 0.6], [1, "#2de2a6", 0]]) +
      radial("bd-b", [[0, "#29b6f6", 0.5], [1, "#29b6f6", 0]]) +
      radial("bd-c", [[0, "#8e5cf7", 0.5], [1, "#8e5cf7", 0]]),
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><ellipse cx="${r1(W * 0.25)}" cy="${r1(H * 0.35)}" rx="${r1(W * 0.35)}" ry="${r1(H * 0.45)}" fill="url(#bd-a)"/><ellipse cx="${r1(W * 0.6)}" cy="${r1(H * 0.2)}" rx="${r1(W * 0.3)}" ry="${r1(H * 0.4)}" fill="url(#bd-b)"/><ellipse cx="${r1(W * 0.85)}" cy="${r1(H * 0.7)}" rx="${r1(W * 0.3)}" ry="${r1(H * 0.5)}" fill="url(#bd-c)"/>`,
  }),
  sunset: (W, H) => ({
    defs: linear("bd-base", [[0, "#2d1b4e"], [0.55, "#c2416b"], [1, "#f9a03f"]], 0, 1),
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><circle cx="${r1(W * 0.78)}" cy="${r1(H * 0.78)}" r="${r1(H * 0.32)}" fill="#ffd56b" fill-opacity="0.85"/><path d="M0,${H} L0,${r1(H * 0.8)} Q${r1(W * 0.2)},${r1(H * 0.62)} ${r1(W * 0.42)},${r1(H * 0.82)} T${r1(W * 0.8)},${r1(H * 0.84)} T${W},${r1(H * 0.76)} L${W},${H} Z" fill="#1d1033"/>`,
  }),
  ocean: (W, H) => ({
    defs: linear("bd-base", [[0, "#0f2a5f"], [1, "#1b8bb4"]]),
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/>${wave(W, H, H * 0.55, H * 0.06, 70, 0, "#ffffff", 0.07)}${wave(W, H, H * 0.68, H * 0.07, 90, 1.7, "#ffffff", 0.09)}${wave(W, H, H * 0.82, H * 0.05, 60, 3.1, "#ffffff", 0.12)}`,
  }),
  forest: (W, H) => {
    const rand = seeded(7);
    const trees: string[] = [];
    for (let x = -20; x < W + 20; x += 26 + Math.round(rand() * 18)) {
      const h = H * (0.25 + rand() * 0.35);
      const w = 22 + rand() * 18;
      trees.push(`<path d="M${r1(x)},${H} L${r1(x + w / 2)},${r1(H - h)} L${r1(x + w)},${H} Z" fill="#0b2a20" fill-opacity="${r1(0.6 + rand() * 0.4)}"/>`);
    }
    return { defs: linear("bd-base", [[0, "#1c5a45"], [1, "#71b280"]], 0, 1), body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/>${trees.join("")}` };
  },
  midnight: (W, H) => {
    const rand = seeded(42);
    const stars = Array.from({ length: 90 }, () => `<circle cx="${r1(rand() * W)}" cy="${r1(rand() * H)}" r="${r1(0.6 + rand() * 1.6)}" fill="#ffffff" fill-opacity="${r1(0.3 + rand() * 0.7)}"/>`).join("");
    return {
      defs: linear("bd-base", [[0, "#0b0b2b"], [0.6, "#2b1f5c"], [1, "#1a1033"]]),
      body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/>${stars}<circle cx="${r1(W * 0.88)}" cy="${r1(H * 0.22)}" r="${r1(H * 0.1)}" fill="#f4f1c9" fill-opacity="0.9"/>`,
    };
  },
  candy: (W, H) => ({
    defs: linear("bd-base", [[0, "#ff9a9e"], [0.5, "#fad0c4"], [1, "#a18cd1"]]),
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><circle cx="${r1(W * 0.12)}" cy="${r1(H * 0.2)}" r="${r1(H * 0.35)}" fill="#ffffff" fill-opacity="0.18"/><circle cx="${r1(W * 0.7)}" cy="${r1(H * 0.95)}" r="${r1(H * 0.45)}" fill="#ffffff" fill-opacity="0.14"/><circle cx="${r1(W * 0.95)}" cy="${r1(H * 0.1)}" r="${r1(H * 0.25)}" fill="#ffffff" fill-opacity="0.16"/>`,
  }),
  ember: (W, H) => {
    const rand = seeded(1234);
    const sparks = Array.from({ length: 50 }, () => `<circle cx="${r1(rand() * W)}" cy="${r1(H * (0.3 + rand() * 0.7))}" r="${r1(0.8 + rand() * 2)}" fill="#ffb347" fill-opacity="${r1(0.3 + rand() * 0.6)}"/>`).join("");
    return {
      defs: linear("bd-base", [[0, "#140303"], [1, "#3a0a0a"]], 0, 1) + radial("bd-glow", [[0, "#ff5a1f", 0.75], [1, "#ff5a1f", 0]]),
      body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><ellipse cx="${r1(W / 2)}" cy="${H}" rx="${r1(W * 0.6)}" ry="${r1(H * 0.8)}" fill="url(#bd-glow)"/>${sparks}`,
    };
  },
  grid: (W, H) => ({
    defs:
      linear("bd-base", [[0, "#0d1117"], [1, "#161b22"]]) +
      `<pattern id="bd-p" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32,0 L0,0 L0,32" fill="none" stroke="#58a6ff" stroke-opacity="0.18" stroke-width="1"/></pattern>`,
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><rect width="${W}" height="${H}" fill="url(#bd-p)"/>`,
  }),
  dots: (W, H) => ({
    defs:
      linear("bd-base", [[0, "#1e1f22"], [1, "#313338"]]) +
      `<pattern id="bd-p" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="12" cy="12" r="2" fill="#b5bac1" fill-opacity="0.22"/></pattern>`,
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><rect width="${W}" height="${H}" fill="url(#bd-p)"/>`,
  }),
  stripes: (W, H) => ({
    defs:
      linear("bd-base", [[0, "#7b2ff7"], [1, "#f107a3"]]) +
      `<pattern id="bd-p" width="28" height="28" patternUnits="userSpaceOnUse" patternTransform="rotate(35)"><rect width="14" height="28" fill="#ffffff" fill-opacity="0.08"/></pattern>`,
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/><rect width="${W}" height="${H}" fill="url(#bd-p)"/>`,
  }),
  waves: (W, H) => ({
    defs: linear("bd-base", [[0, "#4e54c8"], [1, "#8f94fb"]]),
    body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/>${wave(W, H, H * 0.35, H * 0.1, 110, 0.5, "#ffffff", 0.1)}${wave(W, H, H * 0.55, H * 0.09, 80, 2, "#ffffff", 0.13)}${wave(W, H, H * 0.75, H * 0.08, 95, 4, "#ffffff", 0.16)}`,
  }),
  neon: (W, H) => {
    const lines: string[] = [];
    for (let i = -H; i < W; i += 60) {
      lines.push(`<line x1="${i}" y1="${H}" x2="${i + H}" y2="0" stroke="#ff2bd6" stroke-opacity="0.18" stroke-width="6"/><line x1="${i}" y1="${H}" x2="${i + H}" y2="0" stroke="#ff2bd6" stroke-opacity="0.7" stroke-width="1.5"/>`);
      lines.push(`<line x1="${i + 30}" y1="0" x2="${i + 30 + H}" y2="${H}" stroke="#00e5ff" stroke-opacity="0.12" stroke-width="6"/><line x1="${i + 30}" y1="0" x2="${i + 30 + H}" y2="${H}" stroke="#00e5ff" stroke-opacity="0.5" stroke-width="1.5"/>`);
    }
    return { defs: linear("bd-base", [[0, "#07070f"], [1, "#151530"]]), body: `<rect width="${W}" height="${H}" fill="url(#bd-base)"/>${lines.join("")}` };
  },
};

/** Whether a style changes the card at all (no style, or an empty one, draws the card as before). */
const styled = (s: CardStyle | undefined) => !!s && (s.overlay != null || isBackdrop(s.backdrop) || !!(s.image && imageType(s.image)));

/** The card's background: a picture, a gallery drawing, or the theme's colour (as it always was). */
function backgroundLayer(s: CardStyle | undefined, th: Required<CardTheme>, W: number, H: number): string {
  const plain = `<rect width="${W}" height="${H}" rx="24" fill="${th.background}"/>`;
  const picture = s?.image ? pictureUri(s.image) : null;
  const drawing = !picture && isBackdrop(s?.backdrop) ? GALLERY[s.backdrop](W, H) : null;
  if (!picture && !drawing) return plain;
  const clip = `<clipPath id="bd-clip"><rect width="${W}" height="${H}" rx="24"/></clipPath>`;
  if (picture) return `<defs>${clip}</defs>${plain}<image href="${picture}" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice" clip-path="url(#bd-clip)"/>`;
  return `<defs>${clip}${drawing!.defs}</defs><g clip-path="url(#bd-clip)">${drawing!.body}</g>`;
}

/** The panel's opacity as an attribute: nothing for an unstyled card. */
function overlayAttr(s: CardStyle | undefined): string {
  if (!styled(s)) return "";
  const pct = Math.max(0, Math.min(100, Math.round(num(s!.overlay ?? DEFAULT_OVERLAY))));
  return ` fill-opacity="${pct / 100}"`;
}

/** `#rrggbb` between a and b (t = 0 → a). */
function mix(a: string, b: string, t: number): string {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return `#${pa.map((v, i) => Math.round(v + (pb[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

// ── Card settings a module offers (the welcome card, the server's rank card) ────────────────────

const CardHex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "A colour as #rrggbb");

/** The style's settings: every one optional, so old settings parse and draw as before. */
export const cardStyleSettings = {
  cardBackdrop: z
    .enum(CARD_BACKDROPS)
    .optional()
    .meta({ title: "Card background picture", description: "A background from the gallery: aurora, sunset, ocean, forest, midnight, candy, ember, grid, dots, stripes, waves or neon; empty = the plain background colour" }),
  cardText: CardHex.optional().meta({ title: "Card text colour", description: "#rrggbb" }),
  cardOverlay: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .meta({ title: "Card panel opacity (%)", description: "How solid the panel over the background is: 0 = clear, 100 = solid; empty = 70 over a picture" }),
  cardAvatar: z.enum(AVATAR_SHAPES).optional().meta({ title: "Avatar shape", description: "circle or rounded (a rounded square)" }),
};

export interface CardLookSettings {
  cardAccent?: string;
  cardBackground?: string;
  cardText?: string;
  cardBackdrop?: string;
  cardOverlay?: number;
  cardAvatar?: string;
}

/** Colours from settings: the text colour also sets the muted one (a blend towards the background). */
export function cardThemeOf(c: CardLookSettings): CardTheme {
  const text = hex(c.cardText, "");
  return {
    accent: c.cardAccent,
    background: c.cardBackground,
    ...(text ? { text, muted: mix(text, hex(c.cardBackground, DEFAULT_THEME.background), 0.35) } : {}),
  };
}

/** The style from settings, or undefined when none is set (the card is then drawn as before). */
export function cardStyleOf(c: CardLookSettings): CardStyleInput | undefined {
  const s: CardStyleInput = {
    ...(isBackdrop(c.cardBackdrop) ? { backdrop: c.cardBackdrop } : {}),
    ...(typeof c.cardOverlay === "number" ? { overlay: c.cardOverlay } : {}),
    ...(isAvatarShape(c.cardAvatar) ? { avatar: c.cardAvatar } : {}),
  };
  return Object.keys(s).length ? s : undefined;
}

/**
 * An avatar at (x, y) with diameter d: the image, or the name's initial on the accent. Round, or a
 * rounded square.
 */
function avatar(id: string, png: Uint8Array | null, name: string, x: number, y: number, d: number, th: Required<CardTheme>, shape: AvatarShape = "circle"): string {
  const r = d / 2;
  const corner = Math.round(d * 0.22);
  const outline = shape === "rounded" ? `<rect x="${x}" y="${y}" width="${d}" height="${d}" rx="${corner}"` : `<circle cx="${x + r}" cy="${y + r}" r="${r}"`;
  const clip = `<clipPath id="${id}">${outline}/></clipPath>`;
  const inner = png
    ? `<image href="${dataUri(png)}" x="${x}" y="${y}" width="${d}" height="${d}" clip-path="url(#${id})" preserveAspectRatio="xMidYMid slice"/>`
    : `${outline} fill="${th.accent}"/><text x="${x + r}" y="${y + r + d * 0.17}" text-anchor="middle" font-size="${Math.round(d * 0.45)}" font-weight="700" fill="${th.text}" ${FONT}>${xml([...name][0]?.toUpperCase() ?? "?", 1)}</text>`;
  return `<defs>${clip}</defs>${inner}`;
}

// ── Templates ───────────────────────────────────────────────────────────────────────────────────

export interface RankCardData {
  user: CardUser;
  level: number;
  /** XP into this level, and how much the level takes. */
  current: number;
  needed: number;
  totalXp: number;
  rank: number;
  theme?: CardTheme;
  style?: CardStyle;
}

export function rankSvg(d: RankCardData, avatarPng: Uint8Array | null): string {
  const th = themeOf(d.theme);
  const shape = isAvatarShape(d.style?.avatar) ? d.style.avatar : "circle";
  const W = 934;
  const H = 282;
  const ratio = Math.max(0, Math.min(1, num(d.current) / Math.max(1, num(d.needed))));
  const barX = 268;
  const barW = 620;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
${backgroundLayer(d.style, th, W, H)}
<rect x="18" y="18" width="${W - 36}" height="${H - 36}" rx="18" fill="${th.panel}"${overlayAttr(d.style)}/>
${avatar("av", avatarPng, d.user.name, 54, 61, 160, th, shape)}
${shape === "rounded" ? `<rect x="52" y="59" width="164" height="164" rx="36"` : `<circle cx="134" cy="141" r="82"`} fill="none" stroke="${th.accent}" stroke-width="5"/>
<text x="${barX}" y="122" font-size="40" font-weight="700" fill="${th.text}" ${FONT}>${xml(d.user.name, 22)}</text>
<text x="${barX + barW}" y="78" text-anchor="end" font-size="26" fill="${th.muted}" ${FONT}>RANK <tspan font-size="46" font-weight="700" fill="${th.text}">#${fmt(d.rank)}</tspan>  LEVEL <tspan font-size="46" font-weight="700" fill="${th.accent}">${fmt(d.level)}</tspan></text>
<text x="${barX + barW}" y="122" text-anchor="end" font-size="24" fill="${th.muted}" ${FONT}><tspan fill="${th.text}">${fmt(d.current)}</tspan> / ${fmt(d.needed)} XP</text>
<rect x="${barX}" y="150" width="${barW}" height="38" rx="19" fill="${th.background}"/>
<rect x="${barX}" y="150" width="${Math.max(38, Math.round(barW * ratio))}" height="38" rx="19" fill="${th.accent}"/>
<text x="${barX}" y="230" font-size="22" fill="${th.muted}" ${FONT}>${fmt(d.totalXp)} XP in total</text>
</svg>`;
}

export interface WalletCardData {
  user: CardUser;
  currencyName: string;
  balance: number;
  rank: number;
  /** Small lines under the balance: "🔥 4-day streak", "3 items". Text only. */
  lines?: string[];
  /** After the rank: "in the server" (default), "across the bot". */
  place?: string;
  theme?: CardTheme;
}

export function walletSvg(d: WalletCardData, avatarPng: Uint8Array | null): string {
  const th = themeOf(d.theme);
  const W = 720;
  const H = 260;
  const lines = (d.lines ?? []).slice(0, 2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${th.panel}"/><stop offset="1" stop-color="${th.background}"/></linearGradient></defs>
<rect width="${W}" height="${H}" rx="24" fill="url(#g)"/>
<rect x="0" y="0" width="10" height="${H}" rx="5" fill="${th.accent}"/>
${avatar("av", avatarPng, d.user.name, 40, 40, 72, th)}
<text x="130" y="72" font-size="28" font-weight="700" fill="${th.text}" ${FONT}>${xml(d.user.name, 24)}</text>
<text x="130" y="104" font-size="20" fill="${th.muted}" ${FONT}>Wallet · #${fmt(d.rank)} ${xml(d.place ?? "in the server", 24)}</text>
<text x="40" y="190" font-size="64" font-weight="700" fill="${th.text}" ${FONT}>${fmt(d.balance)}<tspan dx="12" font-size="28" font-weight="400" fill="${th.accent}">${xml(d.currencyName, 20)}</tspan></text>
${lines.map((l, i) => `<text x="${W - 40}" y="${170 + i * 30}" text-anchor="end" font-size="20" fill="${th.muted}" ${FONT}>${xml(l, 34)}</text>`).join("\n")}
</svg>`;
}

export interface LeaderboardRow {
  user: CardUser;
  value: number;
  /** A second figure: "level 12". */
  sub?: string;
}

export interface LeaderboardCardData {
  title: string;
  unit: string;
  rows: LeaderboardRow[];
  theme?: CardTheme;
}

export function leaderboardSvg(d: LeaderboardCardData, avatars: Array<Uint8Array | null>): string {
  const th = themeOf(d.theme);
  const rows = d.rows.slice(0, 10);
  const W = 800;
  const H = 110 + Math.max(1, rows.length) * 70;
  const medal = ["#f1c40f", "#bdc3c7", "#cd7f32"];
  const body = rows.length
    ? rows
        .map((r, i) => {
          const y = 96 + i * 70;
          return `<rect x="24" y="${y}" width="${W - 48}" height="60" rx="14" fill="${th.panel}"/>
<text x="64" y="${y + 40}" text-anchor="middle" font-size="26" font-weight="700" fill="${medal[i] ?? th.muted}" ${FONT}>${i + 1}</text>
${avatar(`a${i}`, avatars[i] ?? null, r.user.name, 104, y + 8, 44, th)}
<text x="164" y="${y + 39}" font-size="24" font-weight="600" fill="${th.text}" ${FONT}>${xml(r.user.name, 26)}</text>
<text x="${W - 48}" y="${y + 39}" text-anchor="end" font-size="24" font-weight="700" fill="${th.text}" ${FONT}>${fmt(r.value)}<tspan dx="8" font-size="18" font-weight="400" fill="${th.muted}">${xml(r.sub ?? d.unit, 18)}</tspan></text>`;
        })
        .join("\n")
    : `<text x="${W / 2}" y="150" text-anchor="middle" font-size="24" fill="${th.muted}" ${FONT}>Nobody yet.</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="${W}" height="${H}" rx="24" fill="${th.background}"/>
<text x="32" y="62" font-size="34" font-weight="700" fill="${th.text}" ${FONT}>${xml(d.title, 32)}</text>
<rect x="32" y="74" width="80" height="5" rx="2.5" fill="${th.accent}"/>
${body}
</svg>`;
}

export interface StatCardData {
  title: string;
  value: string;
  subtitle?: string;
  user?: CardUser | null;
  theme?: CardTheme;
  style?: CardStyle;
}

/** A generic card for blueprints (and the welcome card): a title, a big value, a line under it, maybe a member. */
export function statSvg(d: StatCardData, avatarPng: Uint8Array | null): string {
  const th = themeOf(d.theme);
  const shape = isAvatarShape(d.style?.avatar) ? d.style.avatar : "circle";
  const W = 720;
  const H = 240;
  const x = d.user ? 150 : 40;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
${backgroundLayer(d.style, th, W, H)}
<rect x="16" y="16" width="${W - 32}" height="${H - 32}" rx="18" fill="${th.panel}"${overlayAttr(d.style)}/>
${d.user ? avatar("av", avatarPng, d.user.name, 40, 64, 96, th, shape) : ""}
<text x="${x}" y="80" font-size="26" fill="${th.muted}" ${FONT}>${xml(d.title, 40)}</text>
<text x="${x}" y="152" font-size="58" font-weight="700" fill="${th.text}" ${FONT}>${xml(d.value, 18)}</text>
${d.subtitle ? `<text x="${x}" y="194" font-size="22" fill="${th.accent}" ${FONT}>${xml(d.subtitle, 44)}</text>` : ""}
</svg>`;
}

export interface ProfileCardData {
  user: CardUser;
  bio?: string | null;
  rep: number;
  globalLevel: number;
  credits: number;
  creditsName?: string;
  /** This server: its level and place, when the member has XP here. */
  serverLevel?: number | null;
  serverRank?: number | null;
  /** Badges as short labels with a colour (catalog items). */
  badges?: Array<{ label: string; color?: string }>;
  /** A background image (PNG bytes, already fetched from an allowed place). */
  backgroundPng?: Uint8Array | null;
  theme?: CardTheme;
}

/** Splits text into at most `lines` lines of about `width` characters, on spaces. */
export function wrap(text: string, width: number, lines: number): string[] {
  const words = String(text ?? "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const out: string[] = [];
  let line = "";
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if ([...next].length > width && line) {
      out.push(line);
      line = w;
      if (out.length === lines) break;
    } else line = next;
  }
  if (out.length < lines && line) out.push(line);
  if (out.length === lines && words.join(" ").length > out.join(" ").length) out[lines - 1] = `${out[lines - 1].replace(/.?$/, "")}…`;
  return out.map((l) => [...l].slice(0, width + 1).join(""));
}

export function profileSvg(d: ProfileCardData, avatarPng: Uint8Array | null): string {
  const th = themeOf(d.theme);
  const W = 900;
  const H = 460;
  const banner = d.backgroundPng
    ? `<defs><clipPath id="bn"><rect width="${W}" height="160" rx="24"/></clipPath></defs><image href="${dataUri(d.backgroundPng)}" width="${W}" height="160" preserveAspectRatio="xMidYMid slice" clip-path="url(#bn)"/>`
    : `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${th.accent}"/><stop offset="1" stop-color="${th.panel}"/></linearGradient></defs><rect width="${W}" height="160" rx="24" fill="url(#bg)"/>`;
  const bio = wrap(d.bio || "No bio yet.", 52, 3);
  const tiles: Array<[string, string]> = [
    ["Global level", fmt(d.globalLevel)],
    [xml(d.creditsName ?? "Credits", 14), fmt(d.credits)],
    ["Reputation", `+${fmt(d.rep)}`],
    ["This server", d.serverLevel != null ? `Lv ${fmt(d.serverLevel)}${d.serverRank ? ` · #${fmt(d.serverRank)}` : ""}` : "—"],
  ];
  const tileW = (W - 80 - 3 * 16) / 4;
  const badges = (d.badges ?? []).slice(0, 6);
  let bx = W - 32;
  const pills = badges
    .map((b) => {
      const label = xml(b.label, 14);
      const w = 24 + [...b.label.slice(0, 14)].length * 11;
      bx -= w + 8;
      return `<rect x="${bx}" y="24" width="${w}" height="32" rx="16" fill="${hex(b.color, th.panel)}" fill-opacity="0.92"/><text x="${bx + w / 2}" y="46" text-anchor="middle" font-size="16" font-weight="600" fill="${th.text}" ${FONT}>${label}</text>`;
    })
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="${W}" height="${H}" rx="24" fill="${th.background}"/>
${banner}
${pills}
<circle cx="125" cy="160" r="86" fill="${th.background}"/>
${avatar("av", avatarPng, d.user.name, 45, 80, 160, th)}
<text x="230" y="205" font-size="38" font-weight="700" fill="${th.text}" ${FONT}>${xml(d.user.name, 24)}</text>
${bio.map((l, i) => `<text x="230" y="${242 + i * 28}" font-size="21" fill="${th.muted}" ${FONT}>${xml(l, 60)}</text>`).join("\n")}
${tiles
  .map(([label, value], i) => {
    const x = 40 + i * (tileW + 16);
    return `<rect x="${x}" y="340" width="${tileW}" height="88" rx="16" fill="${th.panel}"/>
<text x="${x + 18}" y="372" font-size="17" fill="${th.muted}" ${FONT}>${label}</text>
<text x="${x + 18}" y="410" font-size="28" font-weight="700" fill="${i === 0 ? th.accent : th.text}" ${FONT}>${xml(value, 16)}</text>`;
  })
  .join("\n")}
</svg>`;
}

/**
 * A verification code drawn so a script has to read an image: each letter turned and moved a
 * little, over noise lines. Not a wall against a determined bot, a filter for raid scripts.
 */
export function captchaSvg(code: string, rand: (max: number) => number = (m) => Math.floor(Math.random() * m)): string {
  const W = 360;
  const H = 120;
  const chars = [...code.slice(0, 8)];
  const step = (W - 60) / Math.max(1, chars.length);
  const noise = Array.from({ length: 7 }, () => `<line x1="${rand(W)}" y1="${rand(H)}" x2="${rand(W)}" y2="${rand(H)}" stroke="#${["5865f2", "eb459e", "57f287", "fee75c"][rand(4)]}" stroke-width="${2 + rand(3)}" opacity="0.7"/>`).join("");
  const dots = Array.from({ length: 60 }, () => `<circle cx="${rand(W)}" cy="${rand(H)}" r="${1 + rand(2)}" fill="#b5bac1" opacity="0.5"/>`).join("");
  const letters = chars
    .map((c, i) => {
      const x = 40 + i * step + rand(10);
      const y = 76 + rand(18) - 9;
      return `<text x="${x}" y="${y}" font-size="${46 + rand(12)}" font-weight="700" fill="#f2f3f5" transform="rotate(${rand(40) - 20} ${x} ${y})" ${FONT}>${xml(c, 1)}</text>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" rx="16" fill="#2b2d31"/>${dots}${letters}${noise}</svg>`;
}

// ── The kit a module uses ───────────────────────────────────────────────────────────────────────

/** What modules and blueprint steps call. Each method gives a PNG file, or null with no renderer. */
export interface CardKit {
  available(): Promise<boolean>;
  /** `style.imageSlot` is drawn only while the server's plan allows pictures (`imagesAllowed`). */
  rank(d: Omit<RankCardData, "user" | "style"> & { user: CardUser | string; style?: CardStyleInput }, name?: string): Promise<DiscordFile | null>;
  wallet(d: Omit<WalletCardData, "user"> & { user: CardUser | string }, name?: string): Promise<DiscordFile | null>;
  leaderboard(d: Omit<LeaderboardCardData, "rows"> & { rows: Array<Omit<LeaderboardRow, "user"> & { user: CardUser | string }> }, name?: string): Promise<DiscordFile | null>;
  stat(d: Omit<StatCardData, "user" | "style"> & { user?: CardUser | string | null; style?: CardStyleInput }, name?: string): Promise<DiscordFile | null>;
  /** A verification code as an image. */
  captcha(code: string, name?: string): Promise<DiscordFile | null>;
  /** `backgroundUrl` is fetched like an avatar (Discord's CDN or the catalog's allowed hosts). */
  profile(d: Omit<ProfileCardData, "user" | "backgroundPng"> & { user: CardUser | string; backgroundUrl?: string | null }, name?: string): Promise<DiscordFile | null>;
  /** Whether this server may put its own pictures on cards (an extension's plan: Plus and Pro). */
  imagesAllowed(): Promise<boolean>;
  /**
   * Downloads a command's attachment from Discord's CDN (1 MB at most), checks it is PNG, JPEG or WebP
   * by its bytes, cuts it to the card's size and keeps it in storage for `slot`. Refused without the
   * plan, sharp or storage.
   */
  saveImage(slot: CardImageSlot, url: string): Promise<{ ok: true } | { refused: CardImageRefusal }>;
  /**
   * The same for bytes already received (the admin's upload): the same plan, size, type and re-encoding
   * checks, without the download.
   */
  saveImageBytes(slot: CardImageSlot, bytes: Uint8Array): Promise<{ ok: true } | { refused: CardImageRefusal }>;
  /** A slot's stored picture (JPEG), or null when there is none or storage is off. */
  readImage(slot: CardImageSlot): Promise<Uint8Array | null>;
  /** Forgets a slot's picture (nothing when there is none). */
  removeImage(slot: CardImageSlot): Promise<void>;
}

export interface CardKitOptions {
  guildId: string;
  rest: Pick<DiscordRest, "getMember">;
  /** null: no images (the modules use embeds). */
  render: () => Promise<PngRenderer | null>;
  fetchImage?: ImageFetcher;
  /** Who acted: their name and avatar are known without a REST call. */
  known?: CardUser | null;
  /** Downloads attachments. Default: Discord's CDN only, 1 MB. */
  fetchAttachment?: AttachmentFetcher;
  /** Cuts background pictures to size. Default: sharp; null refuses pictures. */
  processImage?: () => Promise<ImageProcessor | null>;
  /** Where pictures are kept (the kon's `ctx.storage`); null refuses pictures. */
  store?: CardStore | null;
  /** Whether the server may use pictures. Default: the extensions (`cardImagesAllowed`), false without one. */
  imagesAllowed?: (guildId: string) => boolean | Promise<boolean>;
}

const FILE = /^[a-z0-9_-]{1,40}$/;

export function createCardKit(o: CardKitOptions): CardKit {
  const fetchImage = o.fetchImage ?? fetchDiscordImage;
  const people = new Map<string, CardUser>();
  if (o.known) people.set(o.known.id, o.known);

  /** A member's name and avatar: from what is known, or from Discord (a member who left keeps the id). */
  async function who(u: CardUser | string): Promise<CardUser> {
    if (typeof u !== "string") return u;
    const hit = people.get(u);
    if (hit) return hit;
    let found: CardUser = { id: u, name: u, avatar: null };
    try {
      const m = await o.rest.getMember(o.guildId, u);
      if (m.user) found = { id: u, name: m.user.name, avatar: m.user.avatar, guildAvatar: m.avatar ?? null };
    } catch {
      /* left the server, or no permission: the id stays */
    }
    people.set(u, found);
    return found;
  }

  const face = async (u: CardUser | null | undefined) => (u ? await fetchImage(avatarUrl(u, o.guildId)) : null);

  let allowed: Promise<boolean> | null = null;
  /** Asked once per kit; an extension that throws says no. */
  const imagesAllowed = () =>
    (allowed ??= (async () => {
      try {
        return (await (o.imagesAllowed ?? cardImagesAllowedOf)(o.guildId)) === true;
      } catch {
        return false;
      }
    })());

  /** A module's style with its picture read from storage, when there is one and the plan allows it. */
  async function styleOf(input: CardStyleInput | undefined): Promise<CardStyle | undefined> {
    if (!input) return undefined;
    const { imageSlot, ...rest } = input;
    const key = imageSlot ? cardImageKey(o.guildId, imageSlot) : null;
    if (!key || !o.store || !(await imagesAllowed())) return rest;
    try {
      const bytes = await o.store.get(key);
      return bytes && imageType(bytes) ? { ...rest, image: new Uint8Array(bytes) } : rest;
    } catch {
      return rest;
    }
  }

  async function png(svg: string, name: string): Promise<DiscordFile | null> {
    const render = await o.render();
    if (!render) return null;
    const safe = FILE.test(name) ? name : "card";
    return { name: `${safe}.png`, data: await render(svg), contentType: "image/png" };
  }

  return {
    async available() {
      return (await o.render()) !== null;
    },
    async rank(d, name = "rank") {
      if (!(await o.render())) return null;
      const user = await who(d.user);
      return png(rankSvg({ ...d, user, style: await styleOf(d.style) }, await face(user)), name);
    },
    async wallet(d, name = "wallet") {
      if (!(await o.render())) return null;
      const user = await who(d.user);
      return png(walletSvg({ ...d, user }, await face(user)), name);
    },
    async leaderboard(d, name = "leaderboard") {
      if (!(await o.render())) return null;
      const rows = await Promise.all(d.rows.slice(0, 10).map(async (r) => ({ ...r, user: await who(r.user) })));
      const faces = await Promise.all(rows.map((r) => face(r.user)));
      return png(leaderboardSvg({ ...d, rows }, faces), name);
    },
    async profile(d, name = "profile") {
      if (!(await o.render())) return null;
      const user = await who(d.user);
      const backgroundPng = d.backgroundUrl ? await fetchImage(d.backgroundUrl) : null;
      return png(profileSvg({ ...d, user, backgroundPng }, await face(user)), name);
    },
    async captcha(code, name = "captcha") {
      return png(captchaSvg(code, (m) => randomInt(0, m)), name);
    },
    async stat(d, name = "card") {
      if (!(await o.render())) return null;
      const user = d.user ? await who(d.user) : null;
      return png(statSvg({ ...d, user, style: await styleOf(d.style) }, await face(user)), name);
    },
    imagesAllowed,
    async saveImage(slot, url) {
      if (!(await imagesAllowed())) return { refused: "plan" };
      // Nothing is downloaded when it could not be kept.
      if (!cardImageKey(o.guildId, slot) || !o.store || !(await (o.processImage ?? sharpProcessor)())) return { refused: "unavailable" };
      let bytes: Uint8Array | "too-big" | null;
      try {
        bytes = await (o.fetchAttachment ?? fetchDiscordAttachment)(url);
      } catch {
        bytes = null;
      }
      if (bytes === "too-big") return { refused: "size" };
      if (!bytes) return { refused: "fetch" };
      return store(slot, bytes);
    },
    async saveImageBytes(slot, bytes) {
      if (!(await imagesAllowed())) return { refused: "plan" };
      return store(slot, bytes);
    },
    async readImage(slot) {
      const key = cardImageKey(o.guildId, slot);
      if (!key || !o.store) return null;
      try {
        const bytes = await o.store.get(key);
        return bytes && imageType(bytes) === "image/jpeg" ? new Uint8Array(bytes) : null;
      } catch {
        return null;
      }
    },
    async removeImage(slot) {
      const key = cardImageKey(o.guildId, slot);
      if (key && o.store) await o.store.delete(key).catch(() => undefined);
    },
  };

  /** Checks a picture's size and type by its bytes, cuts it to the card and stores it as JPEG. */
  async function store(slot: CardImageSlot, bytes: Uint8Array): Promise<{ ok: true } | { refused: CardImageRefusal }> {
    const key = cardImageKey(o.guildId, slot);
    const process = await (o.processImage ?? sharpProcessor)();
    if (!key || !process || !o.store) return { refused: "unavailable" };
    if (bytes.byteLength > MAX_CARD_IMAGE_BYTES) return { refused: "size" };
    if (!imageType(bytes)) return { refused: "type" };
    const [width, height] = CARD_IMAGE_SIZE[slot.card];
    let out: Uint8Array;
    try {
      out = await process(bytes, width, height);
    } catch {
      // sharp could not read it: a broken file, or more pixels than allowed.
      return { refused: "type" };
    }
    if (imageType(out) !== "image/jpeg") return { refused: "type" };
    try {
      await o.store.put(key, Buffer.from(out), "image/jpeg");
    } catch {
      return { refused: "unavailable" };
    }
    return { ok: true };
  }
}
