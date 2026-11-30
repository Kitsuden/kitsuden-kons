/**
 * kon-ingest — extract the text and chunk it (pure, no database or network except OCR)
 *
 * By type:
 *   text/plain, text/markdown, application/json, text/csv  → as is
 *   text/html                                             → without tags, scripts or styles
 *   application/pdf   → `unpdf` (OPTIONAL dependency: `pnpm add unpdf`), imported
 *                        on use. Without it, the document fails with a clear message.
 *   image/*           → an OCR SIDECAR (`OCR_SIDECAR_URL`): `POST` of the bytes,
 *                        response `{ "text": "…" }`; without one, the vlkr server
 *                        (`VLKR_URL`, the same one kon-vlkr uses) through its
 *                        `POST /ocr?format=text`. Never inside the API: OCR engines
 *                        are heavy and their parsers, attack surface.
 *   scanned PDF       → when `unpdf` is missing or finds no text and vlkr is
 *                        configured, vlkr reads it (OCR included).
 */

export class CannotExtract extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CannotExtract";
  }
}

/** Characters below which a PDF's text layer is taken as empty (a scan). */
const MIN_PDF_TEXT = 25;

/** The vlkr server, if configured: the same variables kon-vlkr reads. */
function vlkrOcrUrl(): string | null {
  const base = process.env.VLKR_URL?.trim();
  return base ? `${base.replace(/\/+$/, "")}/ocr?format=text` : null;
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

export function textFromHtml(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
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
    const vlkr = vlkrOcrUrl();
    type Unpdf = { extractText(d: Uint8Array, o: { mergePages: true }): Promise<{ text: string }> };
    let unpdf: Unpdf | null = null;
    try {
      unpdf = (await import(/* optional */ "unpdf" as string)) as Unpdf;
    } catch {
      if (!vlkr) {
        throw new CannotExtract("PDF needs the optional dependency 'unpdf' (pnpm add unpdf) or a vlkr server (VLKR_URL)");
      }
    }
    if (unpdf) {
      const { text } = await unpdf.extractText(bytes, { mergePages: true });
      // A text layer that says something is enough; an empty one is a scan.
      if (!vlkr || text.replace(/\s+/g, "").length >= MIN_PDF_TEXT) return text;
    }
    return ocrText(vlkr!, type, bytes, process.env.VLKR_API_KEY);
  }
  if (type.startsWith("image/")) {
    const bytes = Buffer.from(content, "base64");
    const sidecar = process.env.OCR_SIDECAR_URL;
    if (sidecar) return ocrText(sidecar, type, bytes);
    const vlkr = vlkrOcrUrl();
    if (vlkr) return ocrText(vlkr, type, bytes, process.env.VLKR_API_KEY);
    throw new CannotExtract("Images need an OCR server: set VLKR_URL (vlkr) or OCR_SIDECAR_URL");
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
