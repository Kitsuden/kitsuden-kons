/**
 * kon-ingest — extract the text and chunk it (pure, no database or network except OCR)
 *
 * By type:
 *   text/plain, text/markdown, application/json, text/csv  → as is
 *   text/html                                             → without tags, scripts or styles
 *   application/pdf   → `unpdf` (OPTIONAL dependency: `pnpm add unpdf`), imported
 *                        on use. Without it, the document fails with a clear message.
 *   image/*           → an OCR SIDECAR (`OCR_SIDECAR_URL`): `POST` of the bytes,
 *                        response `{ "text": "…" }`; without one, vlkr through its
 *                        `POST /ocr?format=text`. Never inside the API: OCR engines
 *                        are heavy and their parsers, attack surface.
 *   scanned PDF       → when `unpdf` is missing or finds no text and vlkr is
 *                        configured, vlkr reads it (OCR included).
 *
 * Which vlkr: kon-vlkr's, through its bridge (`kon-vlkr/vlkr.bridge.ts`), when kon-vlkr runs here
 * and its address was set in its panel: this kon never sees vlkr's key. Without kon-vlkr, the
 * optional `VLKR_URL` and `VLKR_API_KEY` of this kon.
 */

export class CannotExtract extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CannotExtract";
  }
}

/** Characters below which a PDF's text layer is taken as empty (a scan). */
const MIN_PDF_TEXT = 25;

/** Something that turns a file's bytes into text through vlkr. */
type Ocr = (type: string, bytes: Buffer) => Promise<string>;

/** Path in a variable: a site without kon-vlkr still compiles and runs. */
const VLKR_BRIDGE = "../kon-vlkr/vlkr.bridge";

interface VlkrBridge {
  vlkrReader(): Promise<{ readText(bytes: Uint8Array, mime: string): Promise<string> } | null>;
}

/** vlkr, if there is one: kon-vlkr's connection first, then this kon's own variables. */
async function vlkrOcr(): Promise<Ocr | null> {
  let bridge: VlkrBridge | null = null;
  try {
    bridge = (await import(/* @vite-ignore */ VLKR_BRIDGE)) as VlkrBridge;
  } catch {
    bridge = null; // kon-vlkr is not part of this site
  }
  const reader = bridge ? await bridge.vlkrReader() : null;
  if (reader) {
    return async (type, bytes) => {
      try {
        return await reader.readText(bytes, type);
      } catch (e) {
        // By name, not instanceof: the error is thrown by the copy of kon-vlkr that started, maybe not this one's.
        if (e instanceof Error && e.name === "VlkrUnreadable") throw new CannotExtract(e.message);
        throw e;
      }
    };
  }
  const base = process.env.VLKR_URL?.trim();
  if (!base) return null;
  const url = `${base.replace(/\/+$/, "")}/ocr?format=text`;
  return (type, bytes) => ocrText(url, type, bytes, process.env.VLKR_API_KEY);
}

/** POST the bytes to an OCR endpoint that answers `{ text }`. */
async function ocrText(url: string, type: string, bytes: Buffer, apiKey?: string): Promise<string> {
  const headers: Record<string, string> = { "content-type": type };
  if (apiKey) headers["x-api-key"] = apiKey;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`OCR answered ${res.status}`);
  const { text } = (await res.json()) as { text?: unknown };
  if (typeof text !== "string") throw new CannotExtract("OCR did not return { text }");
  return text;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// The page is someone else's, up to seven million characters. These two walk it once: a regular
// expression over the whole page took ten seconds for 100,000 `<`, and the square of that for more.

/** The page without its `<script>…</script>`, `<style>…` and `<noscript>…`. One with no end stays. */
function withoutCode(html: string): string {
  const ends = new Map<string, number>();
  /** Where the next `</name>` is; the search never goes back. */
  const endOf = (name: string, from: number): number => {
    const known = ends.get(name);
    if (known !== undefined && (known < 0 || known >= from)) return known;
    const close = new RegExp(`</${name}>`, "gi");
    close.lastIndex = from;
    const at = close.exec(html)?.index ?? -1;
    ends.set(name, at);
    return at;
  };
  let out = "";
  let at = 0;
  for (const open of html.matchAll(/<(script|style|noscript)/gi)) {
    if (open.index < at) continue;
    const name = open[1]!.toLowerCase();
    const end = endOf(name, open.index + open[0].length);
    if (end < 0) continue;
    out += html.slice(at, open.index) + " ";
    at = end + name.length + "</>".length;
  }
  return out + html.slice(at);
}

/** The page with a space for each tag. A `<` that never closes stays as text. */
function withoutTags(html: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const lt = html.indexOf("<", at);
    const gt = lt < 0 ? -1 : html.indexOf(">", lt + 1);
    if (gt < 0) return out + html.slice(at);
    out += html.slice(at, lt) + " ";
    at = gt + 1;
  }
}

export function textFromHtml(html: string): string {
  const lines = withoutCode(html)
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n");
  return withoutTags(lines)
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
      if (e.startsWith("#")) return String.fromCodePoint(Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*(\n\s*)+/g, "\n\n")
    .trim();
}

export async function extractText(mime: string, content: string): Promise<string> {
  const type = mime.toLowerCase().split(";")[0]!.trim();
  if (["text/plain", "text/markdown", "application/json", "text/csv"].includes(type)) return content;
  if (type === "text/html") return textFromHtml(content);
  if (type === "application/pdf") {
    const bytes = Buffer.from(content, "base64");
    const vlkr = await vlkrOcr();
    type Unpdf = { extractText(d: Uint8Array, o: { mergePages: true }): Promise<{ text: string }> };
    let unpdf: Unpdf | null = null;
    try {
      unpdf = (await import(/* optional */ "unpdf" as string)) as Unpdf;
    } catch {
      if (!vlkr) {
        throw new CannotExtract("PDF needs the optional dependency 'unpdf' (pnpm add unpdf) or vlkr (kon-vlkr's connection, or VLKR_URL)");
      }
    }
    if (unpdf) {
      const { text } = await unpdf.extractText(bytes, { mergePages: true });
      // A text layer that says something is enough; an empty one is a scan.
      if (!vlkr || text.replace(/\s+/g, "").length >= MIN_PDF_TEXT) return text;
    }
    return vlkr!(type, bytes);
  }
  if (type.startsWith("image/")) {
    const bytes = Buffer.from(content, "base64");
    const sidecar = process.env.OCR_SIDECAR_URL;
    if (sidecar) return ocrText(sidecar, type, bytes);
    const vlkr = await vlkrOcr();
    if (vlkr) return vlkr(type, bytes);
    throw new CannotExtract("Images need an OCR server: set up kon-vlkr's connection, VLKR_URL (vlkr) or OCR_SIDECAR_URL");
  }
  throw new CannotExtract(`Unsupported type: ${type}`);
}

/**
 * Chunks by paragraphs up to `max` characters, with `overlap` characters from the end of
 * the previous chunk (so that a split idea appears whole in at least one). A
 * markdown heading (`#`) starts a new chunk. A paragraph longer than `max` is
 * cut by sentences and, if needed, bluntly.
 */
export function chunk(textValue: string, max = 1200, overlap = 150): string[] {
  const paragraphs = textValue
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => (p.length <= max ? [p] : split(p, max)));
  const chunks: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    const title = /^#{1,6}\s/.test(p);
    if (current && (title || current.length + p.length + 2 > max)) {
      chunks.push(current);
      const tail = overlap > 0 && !title ? current.slice(-overlap) : "";
      current = tail ? `${tail.slice(tail.indexOf(" ") + 1)}\n\n${p}` : p;
    } else {
      current = current ? `${current}\n\n${p}` : p;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function split(p: string, max: number): string[] {
  const sentences = p.split(/(?<=[.!?])\s+/);
  const out: string[] = [];
  let a = "";
  for (const f of sentences) {
    if (f.length > max) {
      if (a) out.push(a);
      a = "";
      for (let i = 0; i < f.length; i += max) out.push(f.slice(i, i + max));
      continue;
    }
    if (a && a.length + f.length + 1 > max) {
      out.push(a);
      a = f;
    } else a = a ? `${a} ${f}` : f;
  }
  if (a) out.push(a);
  return out;
}
