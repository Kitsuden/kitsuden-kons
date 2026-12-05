/**
 * kon-dc (cards): the shared card style of the rank and welcome cards. An unset style draws the cards
 * byte for byte as before; every gallery background is well-formed SVG (and renders, when sharp is
 * there); colours and text are escaped; a background picture is a paid feature (the
 * `cardImagesAllowed` hook), downloaded only from Discord's CDN, checked by its bytes, 1 MB at most,
 * cut to size and kept in the kon's storage.
 */

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  attachmentHostAllowed,
  CARD_BACKDROPS,
  CARD_IMAGE_SIZE,
  cardImageKey,
  cardStyleOf,
  cardThemeOf,
  createCardKit,
  imageType,
  MAX_CARD_IMAGE_BYTES,
  rankSvg,
  statSvg,
  type CardStore,
  type RankCardData,
} from "../../kons/kon-dc/dc.cards";
import { cardImagesAllowedOf, registerDcExtension } from "../../kons/kon-dc/dc.extensions";

const GUILD = "171717171717171717";
const USER = "444444444444444444";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const user = { id: USER, name: "Ana <&>", avatar: null };
const rank: RankCardData = { user, level: 7, current: 120, needed: 400, totalXp: 2345, rank: 3 };
const welcome = { title: "Welcome to the server!", value: "Beto", subtitle: "Member #1,204", user };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = new Uint8Array([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP"), 0x56, 0x50]);

/** A small well-formedness check: every tag closes, in order, and nothing is left open. */
function wellFormed(svg: string): boolean {
  const stack: string[] = [];
  for (const m of svg.matchAll(/<(\/?)([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g)) {
    const [, close, name, , self] = m;
    if (self) continue;
    if (close) {
      if (stack.pop() !== name) return false;
    } else stack.push(name!);
  }
  // Nothing outside the tags looks like a tag.
  const stripped = svg.replace(/<(\/?)([a-zA-Z][\w:-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g, "");
  return stack.length === 0 && !stripped.includes("<") && !stripped.includes(">");
}

/** sharp from the core's API, when this checkout has it: real renders of the gallery. */
function loadSharp(): ((input: Buffer, opts?: Record<string, unknown>) => { png(): { toBuffer(): Promise<Buffer> } }) | null {
  try {
    return createRequire(join(__dirname, "..", "..", ".kitsuden", "apps", "api", "package.json"))("sharp");
  } catch {
    return null;
  }
}

describe("kon-dc cards: an unset style draws the cards as before", () => {
  // The hashes of the SVG the cards drew before the style existed (same input).
  it("rank and welcome (stat) cards are byte for byte the old ones", () => {
    expect(sha(rankSvg(rank, null))).toBe("3582cfc70f4239709f631676ce92dad407d45053e6fad9f9ebcfeaeb978c0cad");
    expect(sha(rankSvg({ ...rank, theme: { accent: "#ff8800", background: "#101010" } }, new Uint8Array([1, 2, 3])))).toBe(
      "c34a3fc7dd01abf3c2ba73b4d6bd071867a66bb0761e63bdc2de040f68579399"
    );
    expect(sha(statSvg(welcome, null))).toBe("cc1d2b64e1b8ceeb6e0122948536a3a329809fc5ce1062d157c1f87ac2730b0a");
    expect(sha(statSvg(welcome, new Uint8Array([1, 2, 3])))).toBe("1b781c56e01af021b118505f46104a867c54ebc56a5a7a66c706537d265d22bb");
  });

  it("an empty style, unset settings or a picture that is not one change nothing", () => {
    const before = rankSvg(rank, null);
    expect(rankSvg({ ...rank, style: {} }, null)).toBe(before);
    expect(rankSvg({ ...rank, style: { backdrop: null, image: null } }, null)).toBe(before);
    expect(rankSvg({ ...rank, style: { image: new Uint8Array([1, 2, 3, 4]) } }, null)).toBe(before);
    expect(cardStyleOf({})).toBeUndefined();
    expect(cardThemeOf({})).toEqual({ accent: undefined, background: undefined });
    expect(statSvg({ ...welcome, theme: cardThemeOf({}) }, null)).toBe(statSvg(welcome, null));
  });
});

describe("kon-dc cards: the gallery", () => {
  it("has 8-12 backgrounds, each well-formed SVG on both cards, with no outside reference", () => {
    expect(CARD_BACKDROPS.length).toBeGreaterThanOrEqual(8);
    expect(CARD_BACKDROPS.length).toBeLessThanOrEqual(12);
    for (const backdrop of CARD_BACKDROPS) {
      for (const svg of [rankSvg({ ...rank, style: { backdrop } }, null), statSvg({ ...welcome, style: { backdrop, avatar: "rounded" } }, null)]) {
        expect(wellFormed(svg), backdrop).toBe(true);
        expect(svg).toContain('clip-path="url(#bd-clip)"');
        expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
        // Over a gallery background the panel lets it show (70% by default).
        expect(svg).toContain('fill-opacity="0.7"/>');
      }
    }
  });

  it("each background renders to PNG with sharp", async () => {
    const sharp = loadSharp();
    if (!sharp) return; // no sharp in this checkout: the well-formedness check above still ran
    for (const backdrop of CARD_BACKDROPS) {
      const png = await sharp(Buffer.from(rankSvg({ ...rank, style: { backdrop, overlay: 40 } }, null)), { density: 96 }).png().toBuffer();
      expect(imageType(png), backdrop).toBe("image/png");
    }
  });

  it("the avatar shape and the opacity change only what they name", () => {
    const rounded = rankSvg({ ...rank, style: { avatar: "rounded" } }, null);
    expect(rounded).toContain('<rect x="52" y="59" width="164" height="164" rx="36" fill="none"');
    expect(rounded).not.toContain('<circle cx="134" cy="141" r="82"');
    expect(rounded).not.toContain("fill-opacity");
    expect(rankSvg({ ...rank, style: { overlay: 250 } }, null)).toContain('fill-opacity="1"/>');
    expect(rankSvg({ ...rank, style: { overlay: -5, backdrop: "ocean" } }, null)).toContain('fill-opacity="0"/>');
  });

  it("a picture is inlined as a data URI of its own type, over the gallery", () => {
    const svg = statSvg({ ...welcome, style: { backdrop: "neon", image: JPEG } }, null);
    expect(svg).toContain(`href="data:image/jpeg;base64,${Buffer.from(JPEG).toString("base64")}"`);
    expect(svg).not.toContain("bd-base");
    expect(wellFormed(svg)).toBe(true);
  });
});

describe("kon-dc cards: what reaches the markup", () => {
  it("colours must be #rrggbb; text is escaped", () => {
    const theme = cardThemeOf({ cardAccent: 'red" onload="x', cardBackground: "#12345", cardText: "#FFEEDD" });
    const svg = statSvg({ title: '<script>alert("t")</script>', value: "A & B", subtitle: "x'y", user, theme, style: cardStyleOf({ cardBackdrop: "evil<", cardAvatar: "hexagon", cardOverlay: 50 }) }, null);
    expect(svg).not.toContain("onload");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;");
    expect(svg).toContain("A &amp; B");
    expect(svg).toContain("x&#39;y");
    expect(svg).toContain('fill="#FFEEDD"');
    expect(svg).toContain('fill="#1e1f22"'); // the bad background fell back
    expect(svg).not.toContain("bd-base"); // an unknown backdrop is no backdrop
    expect(wellFormed(svg)).toBe(true);
  });

  it("knows pictures by their bytes, and attachments only from Discord", () => {
    expect(imageType(PNG)).toBe("image/png");
    expect(imageType(JPEG)).toBe("image/jpeg");
    expect(imageType(WEBP)).toBe("image/webp");
    expect(imageType(Buffer.from("GIF89a......"))).toBeNull();
    expect(imageType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(attachmentHostAllowed("https://cdn.discordapp.com/attachments/1/2/a.png")).toBe(true);
    expect(attachmentHostAllowed("https://media.discordapp.net/attachments/1/2/a.png")).toBe(true);
    for (const bad of ["http://cdn.discordapp.com/a.png", "https://cdn.discordapp.com:8443/a.png", "https://evil.com/a.png", "https://cdn.discordapp.com.evil.com/a.png", "https://u:p@cdn.discordapp.com/a.png", "not a url"]) {
      expect(attachmentHostAllowed(bad), bad).toBe(false);
    }
    expect(cardImageKey(GUILD, { card: "rank", userId: USER })).toBe(`private/kon-dc/cards/${GUILD}/rank/${USER}.jpg`);
    expect(cardImageKey(GUILD, { card: "welcome" })).toBe(`private/kon-dc/cards/${GUILD}/welcome.jpg`);
    expect(cardImageKey(GUILD, { card: "rank", userId: "../../x" })).toBeNull();
    expect(cardImageKey("../x", { card: "welcome" })).toBeNull();
  });
});

describe("kon-dc cards: background pictures", () => {
  const removers: Array<() => void> = [];
  afterEach(() => {
    while (removers.length) removers.pop()!();
  });

  function setup(opts: { allowed?: boolean; download?: Uint8Array | "too-big" | null; processor?: boolean; store?: boolean } = {}) {
    const stored = new Map<string, { data: Buffer; type: string }>();
    const store: CardStore = {
      put: async (key, data, type) => void stored.set(key, { data, type }),
      get: async (key) => stored.get(key)?.data ?? null,
      delete: async (key) => void stored.delete(key),
    };
    const drawn: string[] = [];
    const processed: Array<[number, number]> = [];
    const kit = createCardKit({
      guildId: GUILD,
      rest: { getMember: async () => ({ roles: [], nick: null }) } as never,
      render: async () => async (svg) => (drawn.push(svg), PNG),
      fetchImage: async () => null,
      fetchAttachment: async () => (opts.download === undefined ? PNG : opts.download),
      processImage: async () => (opts.processor === false ? null : async (_b, w, h) => (processed.push([w, h]), JPEG)),
      store: opts.store === false ? null : store,
      ...(opts.allowed === undefined ? {} : { imagesAllowed: () => opts.allowed! }),
    });
    return { kit, stored, drawn, processed };
  }

  it("free (no extension): refused, nothing downloaded or kept, and a slot draws as before", async () => {
    expect(await cardImagesAllowedOf(GUILD)).toBe(false);
    const { kit, stored, drawn } = setup();
    expect(await kit.saveImage({ card: "rank", userId: USER }, "https://cdn.discordapp.com/attachments/1/2/a.png")).toEqual({ refused: "plan" });
    expect(stored.size).toBe(0);
    await kit.rank({ ...rank, user, style: { imageSlot: { card: "rank", userId: USER } } });
    expect(drawn[0]).toBe(rankSvg(rank, null));
  });

  it("a plan that allows pictures (the extension hook): kept as JPEG at the card's size and drawn", async () => {
    removers.push(registerDcExtension({ name: "cards-test-plan", cardImagesAllowed: (g) => g === GUILD }, () => undefined));
    expect(await cardImagesAllowedOf(GUILD)).toBe(true);
    expect(await cardImagesAllowedOf("181818181818181818")).toBe(false);
    const { kit, stored, drawn, processed } = setup();
    expect(await kit.saveImage({ card: "rank", userId: USER }, "https://cdn.discordapp.com/attachments/1/2/a.png")).toEqual({ ok: true });
    expect(processed).toEqual([[...CARD_IMAGE_SIZE.rank]]);
    expect(stored.get(`private/kon-dc/cards/${GUILD}/rank/${USER}.jpg`)?.type).toBe("image/jpeg");
    await kit.rank({ ...rank, user, style: { imageSlot: { card: "rank", userId: USER } } });
    expect(drawn[0]).toContain("data:image/jpeg;base64,");
    await kit.removeImage({ card: "rank", userId: USER });
    expect(stored.size).toBe(0);
  });

  it("a hook that throws grants nothing", async () => {
    removers.push(
      registerDcExtension(
        {
          name: "cards-test-broken",
          cardImagesAllowed: () => {
            throw new Error("billing down");
          },
        },
        () => undefined
      )
    );
    expect(await cardImagesAllowedOf(GUILD)).toBe(false);
  });

  it("refuses a file that is not a picture, one over 1 MB, a failed download, and no storage or sharp", async () => {
    const url = "https://cdn.discordapp.com/attachments/1/2/a.png";
    const slot = { card: "welcome" as const };
    expect(await setup({ allowed: true, download: Buffer.from("MZ\x90\x00 not a picture") }).kit.saveImage(slot, url)).toEqual({ refused: "type" });
    expect(await setup({ allowed: true, download: Buffer.from("<svg onload='x'/>") }).kit.saveImage(slot, url)).toEqual({ refused: "type" });
    expect(await setup({ allowed: true, download: "too-big" }).kit.saveImage(slot, url)).toEqual({ refused: "size" });
    const big = new Uint8Array(MAX_CARD_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(await setup({ allowed: true, download: big }).kit.saveImage(slot, url)).toEqual({ refused: "size" });
    expect(await setup({ allowed: true, download: null }).kit.saveImage(slot, url)).toEqual({ refused: "fetch" });
    expect(await setup({ allowed: true, store: false }).kit.saveImage(slot, url)).toEqual({ refused: "unavailable" });
    expect(await setup({ allowed: true, processor: false }).kit.saveImage(slot, url)).toEqual({ refused: "unavailable" });
    const ok = setup({ allowed: true, download: WEBP });
    expect(await ok.kit.saveImage(slot, url)).toEqual({ ok: true });
    expect(ok.processed).toEqual([[...CARD_IMAGE_SIZE.welcome]]);
  });

  it("an upload's bytes (the admin's route) go through the same checks, and the stored picture reads back", async () => {
    const slot = { card: "welcome" as const };
    expect(await cardImagesAllowedOf(GUILD)).toBe(false);
    const free = setup();
    expect(await free.kit.saveImageBytes(slot, PNG)).toEqual({ refused: "plan" });
    expect(free.stored.size).toBe(0);
    expect(await setup({ allowed: true }).kit.saveImageBytes(slot, Buffer.from("MZ\x90\x00 not a picture"))).toEqual({ refused: "type" });
    const big = new Uint8Array(MAX_CARD_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(await setup({ allowed: true }).kit.saveImageBytes(slot, big)).toEqual({ refused: "size" });
    expect(await setup({ allowed: true, store: false }).kit.saveImageBytes(slot, PNG)).toEqual({ refused: "unavailable" });
    expect(await setup({ allowed: true, processor: false }).kit.saveImageBytes(slot, PNG)).toEqual({ refused: "unavailable" });
    const ok = setup({ allowed: true });
    expect(await ok.kit.readImage(slot)).toBeNull();
    expect(await ok.kit.saveImageBytes(slot, WEBP)).toEqual({ ok: true });
    expect(ok.processed).toEqual([[...CARD_IMAGE_SIZE.welcome]]);
    expect(ok.stored.get(`private/kon-dc/cards/${GUILD}/welcome.jpg`)?.type).toBe("image/jpeg");
    expect(await ok.kit.readImage(slot)).toEqual(JPEG);
    await ok.kit.removeImage(slot);
    expect(await ok.kit.readImage(slot)).toBeNull();
  });

  it("the slash command downloads nothing when the picture could not be kept (no sharp)", async () => {
    let downloads = 0;
    const kit = createCardKit({
      guildId: GUILD,
      rest: {} as never,
      render: async () => null,
      fetchAttachment: async () => (downloads++, PNG),
      processImage: async () => null,
      store: { put: async () => undefined, get: async () => null, delete: async () => undefined },
      imagesAllowed: () => true,
    });
    expect(await kit.saveImage({ card: "welcome" }, "https://cdn.discordapp.com/attachments/1/2/a.png")).toEqual({ refused: "unavailable" });
    expect(downloads).toBe(0);
  });

  it("the default downloader never leaves Discord's CDN", async () => {
    const real = createCardKit({ guildId: GUILD, rest: {} as never, render: async () => null, processImage: async () => async () => JPEG, store: { put: async () => undefined, get: async () => null, delete: async () => undefined }, imagesAllowed: () => true });
    expect(await real.saveImage({ card: "welcome" }, "https://example.com/a.png")).toEqual({ refused: "fetch" });
    expect(await real.saveImage({ card: "welcome" }, "http://127.0.0.1/a.png")).toEqual({ refused: "fetch" });
  });
});
