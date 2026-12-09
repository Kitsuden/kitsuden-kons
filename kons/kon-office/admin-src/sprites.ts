/**
 * The room's pixel art, drawn here as text for tallao's PixelSprite: each row is a line of palette
 * keys, "." is see-through. Kitsuden's own drawings, no image files: a character per look, the
 * desk, the monitor with a glyph per state, the chair and the lounge's furniture.
 *
 * The scene keeps one fixed palette (it is an illustration, like a game's art); the shirts take
 * the chart series tokens, so an agent wears the colour of its line in a chart and of its card
 * on the Desks screen.
 */
import type { DeskState, Look, Tone } from "./floor";

export type Frame = readonly string[];
export interface Sprite {
  frames: Frame[];
  palette: Record<string, string>;
}

/** Layers drawn one over the other: a key other than "." replaces what is under it. */
export function layer(...frames: Frame[]): string[] {
  const height = Math.max(...frames.map((f) => f.length));
  const width = Math.max(...frames.flatMap((f) => f.map((row) => row.length)));
  const out = Array.from({ length: height }, () => Array<string>(width).fill("."));
  for (const f of frames) {
    f.forEach((row, y) => {
      [...row].forEach((ch, x) => {
        if (ch !== "." && ch !== " ") out[y][x] = ch;
      });
    });
  }
  return out.map((row) => row.join(""));
}

const hash = (s: string, seed: number) => {
  let h = seed;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};

// ── Characters (12 × 14) ─────────────────────────────────────────────────────

const HEAD: Frame = [
  "............",
  "...kkkkkk...",
  "..kssssssk..",
  ".kssssssssk.",
  ".kssssssssk.",
  ".kssessessk.",
  ".kssssssssk.",
  "..kssMMssk..",
  "...kkkkkk...",
];
const TORSO: Frame = ["...kttttk...", ".kkttttttkk.", "kttttttttttk", "kttTttttTttk", "kttttttttttk"];
const BOT_HEAD: Frame = [
  ".....ak.....",
  "...kkkkkk...",
  "..kmmmmmmk..",
  ".kmmmmmmmmk.",
  ".kmvvvvvvmk.",
  ".kmvcvvcvmk.",
  ".kmvvvvvvmk.",
  "..kmmmmmmk..",
  "...kkkkkk...",
];
const SHORT_HAIR: Frame = ["............", "...hhhhhh...", "..hhhhhhhh..", ".khhhhhhhhk.", ".kh......hk."];

const LOOKS: Record<Exclude<Look, "bot">, Frame[]> = {
  headphones: [
    SHORT_HAIR,
    ["...pppppp...", "..p......p..", ".p........p.", "............", "pp........pp", "pp........pp"],
  ],
  cap: [["............", "...aaaaaa...", "..aaaaaaaa..", ".kaaaaaaaaaa", ".kh......hk."]],
  glasses: [SHORT_HAIR, ["............", "............", "............", "............", "............", "...geggeg..."]],
  bun: [["....hhhh....", "...hhhhhh...", "..hhhhhhhh..", ".khhhhhhhhk.", ".kh......hk."]],
  beanie: [["....aaaa....", "...aaaaaa...", "..aaaaaaaa..", ".kAaAaAaAak.", ".kh......hk."]],
};

const SKINS = [
  ["#f3cfa8", "#d9a982"],
  ["#e0ac7e", "#c08a5f"],
  ["#b97f55", "#9a6440"],
  ["#7d5236", "#623f28"],
] as const;
const HAIRS = ["#2b2118", "#6b3f22", "#c98b3c", "#3a3a46", "#a33d2d"] as const;

const tone = (n: number) => `rgb(var(--ta-series-${n}, var(--ta-accent)))`;
const shade = (color: string, by = 70) => `color-mix(in srgb, ${color} ${by}%, #000)`;

/** The figure: head, hair or headgear, and a shirt of the agent's tone. */
export function character(look: Look, toneN: Tone, agentId: string): Sprite {
  const [skin, skinShade] = SKINS[hash(agentId, 3) % SKINS.length];
  const hair = HAIRS[hash(agentId, 11) % HAIRS.length];
  const shirt = tone(toneN);
  const extra = tone((toneN % 8) + 1);
  const rows = look === "bot" ? [...BOT_HEAD, ...TORSO] : layer([...HEAD, ...TORSO], ...LOOKS[look]);
  return {
    frames: [rows],
    palette: {
      k: "#1d1b24",
      e: "#1d1b24",
      g: "#1d1b24",
      s: skin,
      M: skinShade,
      h: hair,
      t: shirt,
      T: shade(shirt),
      a: shade(extra, 85),
      A: shade(extra, 60),
      p: "#2d2a36",
      m: "#b8c0cc",
      v: "#2a3442",
      c: "#5ef0ff",
    },
  };
}

/** The hands on the desk: typing (two frames), resting, or one raised while it waits. */
export function hands(state: DeskState, skinOf: string): Sprite {
  const [skin] = SKINS[hash(skinOf, 3) % SKINS.length];
  const palette = { s: skin };
  if (state === "working") {
    return { frames: [["..ss........", "........ss.."], ["........ss..", "..ss........"]], palette };
  }
  return { frames: [["..ss....ss..", "............"]], palette };
}

/** An arm up beside the head: something waits for a person. */
export function raisedArm(toneN: Tone, skinOf: string): Sprite {
  const [skin] = SKINS[hash(skinOf, 3) % SKINS.length];
  return {
    frames: [[".s.", "sss", ".t.", ".t.", ".t.", ".t.", ".t.", ".t.", ".tt", "..t"]],
    palette: { s: skin, t: tone(toneN) },
  };
}

// ── The desk (32 × 9), the chair (14 × 12) and the monitor (11 × 9) ─────────────

export const DESK: Sprite = {
  frames: [
    [
      "d".repeat(9) + "K".repeat(8) + "d".repeat(15),
      "D".repeat(32),
      "f".repeat(32),
      "f".repeat(32),
      "f".repeat(25) + "DDDD" + "fff",
      "f".repeat(32),
      "D".repeat(32),
      "ll" + ".".repeat(28) + "ll",
      "ll" + ".".repeat(28) + "ll",
    ],
  ],
  palette: { d: "#d9a066", D: "#a86b3c", f: "#c48a52", l: "#6e4a2c", K: "#3b3846" },
};

export const CHAIR: Sprite = {
  frames: [["..kkkkkkkkkk..", ...Array<string>(10).fill(".kcccccccccck."), "..kkkkkkkkkk.."]],
  palette: { k: "#2b2833", c: "#4a4458" },
};

const GLYPHS: Partial<Record<DeskState, Frame>> = {
  waiting: [".ggg.", "g...g", "...g.", "..g..", ".....", "..g.."],
  failed: ["..g..", "..g..", "..g..", "..g..", ".....", "..g.."],
  blocked: [".ggg.", "g...g", "ggggg", "gg.gg", "ggggg", "....."],
  done: [".....", "....g", "...g.", "g.g..", ".g...", "....."],
  idle: [".....", ".....", ".....", ".....", ".....", "g...."],
};
const CODE: Frame[] = [
  ["gg.ggg...", ".........", "ggg.gg.g.", ".........", "g.gggg...", "........."],
  [".........", "ggg.gg.g.", ".........", "g.gggg...", ".........", "gg.g....."],
];
const SCREENS: Record<DeskState, { v: string; g: string }> = {
  working: { v: "#10243a", g: "#5ee0ff" },
  waiting: { v: "#3a2c0c", g: "#ffc94a" },
  failed: { v: "#3a1414", g: "#ff6b6b" },
  blocked: { v: "#3a1414", g: "#ff6b6b" },
  done: { v: "#0f2d22", g: "#5fe3a1" },
  idle: { v: "#2a2833", g: "#6d6880" },
  offline: { v: "#141218", g: "#141218" },
};

/** A screen of 9 × 6 inside its frame; "." on the screen is its lit background ("v"). */
function monitorFrame(screen: Frame): string[] {
  return ["kkkkkkkkkkk", ...screen.map((row) => `k${row.replaceAll(".", "v")}k`), "kkkkkkkkkkk", "....kkk...."];
}

/** The monitor says the state with a glyph of its own shape: never only a colour. */
export function monitor(state: DeskState): Sprite {
  const screens =
    state === "working"
      ? CODE
      : [GLYPHS[state] ? GLYPHS[state]!.map((row) => `..${row}..`) : Array<string>(6).fill(".........")];
  return { frames: screens.map(monitorFrame), palette: { k: "#25222e", v: SCREENS[state].v, g: SCREENS[state].g } };
}

// ── The lounge and the wall ──────────────────────────────────────────────────

export const PLANT: Sprite = {
  frames: [
    [
      "..g..g..",
      ".gGg.gg.",
      "gGggGgg.",
      ".ggGggGg",
      "..gGgg..",
      "...gg...",
      "..pppp..",
      ".pPPPPp.",
      ".pppppp.",
      "..pppp..",
    ],
  ],
  palette: { g: "#4f9d69", G: "#3a7a50", p: "#b06a3b", P: "#8a4f2a" },
};

export const SOFA: Sprite = {
  frames: [
    [
      ".." + "k".repeat(26) + "..",
      ".k" + "R".repeat(26) + "k.",
      ".k" + "R".repeat(26) + "k.",
      "kkk" + "R".repeat(24) + "kkk",
      "kRR" + "r".repeat(11) + "k" + "r".repeat(12) + "RRk",
      "kRR" + "r".repeat(11) + "k" + "r".repeat(12) + "RRk",
      "kRR" + "r".repeat(24) + "RRk",
      "k".repeat(30),
      ".kk" + ".".repeat(24) + "kk.",
    ],
  ],
  palette: { k: "#3a1e26", R: "#b4505a", r: "#d06a72" },
};

export const COOLER: Sprite = {
  frames: [
    [
      "..bbbb..",
      ".bbBBbb.",
      ".bBbbbb.",
      ".bbbbbb.",
      "..kkkk..",
      ".wwwwww.",
      ".wWWWWw.",
      ".wkwwww.",
      ".wwwwww.",
      ".wWWWWw.",
      ".wwwwww.",
      ".wwwwww.",
      ".kk..kk.",
    ],
  ],
  palette: { b: "#9fd8f5", B: "#d8f1ff", k: "#3b3846", w: "#eef1f5", W: "#c9ced8" },
};

export const COUNTER: Sprite = {
  frames: [
    [
      "..mmmmmm..........",
      "..mMMMMm..........",
      "..mMkkMm.....cc...",
      "..mmmmmm....cccc..",
      "..m....m....cccc..",
      "dddddddddddddddddd",
      "DDDDDDDDDDDDDDDDDD",
      "ffffffffffffffffff",
      "ffffDDffffffDDffff",
      "ffffffffffffffffff",
      "DDDDDDDDDDDDDDDDDD",
    ],
  ],
  palette: { m: "#3b3846", M: "#5c5868", k: "#1d1b24", c: "#f4f1ea", d: "#d9a066", D: "#a86b3c", f: "#c48a52" },
};

const lockerRow = (door: string) => "k" + `${door}k`.repeat(3);

export const LOCKERS: Sprite = {
  frames: [
    [
      "k".repeat(22),
      ...Array<string>(2).fill(lockerRow("LLLLLL")),
      ...Array<string>(3).fill(lockerRow("LllllL")),
      ...Array<string>(4).fill(lockerRow("LLLLLL")),
      ...Array<string>(2).fill(lockerRow("LLLLhL")),
      ...Array<string>(6).fill(lockerRow("LLLLLL")),
      "k".repeat(22),
    ],
  ],
  palette: { k: "#3a4658", L: "#6f88a8", l: "#58708f", h: "#d7dde6" },
};
