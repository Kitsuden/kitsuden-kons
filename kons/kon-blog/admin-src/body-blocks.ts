/**
 * A post's body is its blocks: pure functions, so what the editor shows and saves is tested
 * without a browser.
 *
 * The sites render `blocks` (each `richtext` with its Markdown, each card with its type) and,
 * after them, `content` as raw HTML. Every post written since September 2026 keeps its text in
 * `richtext` blocks and leaves `content` empty; this editor used to write Markdown into
 * `content`, which the site would have drawn as plain text with its `##` and `**` showing.
 *
 * The rules this module keeps:
 *
 *   · A `richtext` block with no `format` is Markdown: the site's `RichtextBlock` and the shared
 *     renderer read it that way. The editor writes `format: "markdown"` on the ones it saves.
 *   · A `richtext` block with `format: "html"` is old HTML (the 0012 migration moves an old
 *     `content` there). It is edited as HTML source, never converted: those posts carry styled
 *     boxes (`<div class>`) that Markdown cannot hold.
 *   · Any other block (tier list, deck, related posts…) travels exactly as it came.
 *   · Blocks are shown in the order the site draws them: by `order`, a missing one counting as 0,
 *     ties kept in array order (`render-blocks.ts` sorts the same way).
 *   · The editor always has a text block to write in. One it added and left empty is not saved.
 */

export type Block = Record<string, unknown> & { type?: unknown; data?: unknown; order?: unknown };

export interface TextBlock extends Block {
  type: "richtext";
  data: Record<string, unknown> & { content: string; format?: string };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A `richtext` block written in Markdown (stated, or no format at all). */
export function isTextBlock(block: unknown): block is TextBlock {
  if (!isObject(block) || block.type !== "richtext" || !isObject(block.data)) return false;
  const { content, format } = block.data;
  return (content === undefined || typeof content === "string") && format !== "html";
}

/** A `richtext` block of old HTML. */
export function isHtmlBlock(block: unknown): block is TextBlock {
  return isObject(block) && block.type === "richtext" && isObject(block.data) && block.data.format === "html";
}

/** The text of a `richtext` block, "" when it has none. */
export function textOf(block: unknown): string {
  return isObject(block) && isObject(block.data) && typeof block.data.content === "string" ? block.data.content : "";
}

/** What a card is called in the editor: its type, as the site knows it. */
export function blockLabel(block: unknown): string {
  return isObject(block) && typeof block.type === "string" && block.type ? block.type : "block";
}

function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function newTextBlock(content = ""): TextBlock {
  return { id: newId(), type: "richtext", data: { content, format: "markdown" } };
}

/** The blocks in the order the site draws them. Not an array: no blocks. */
export function inRenderOrder(blocks: unknown): Block[] {
  if (!Array.isArray(blocks)) return [];
  const rank = (b: unknown) => (isObject(b) && typeof b.order === "number" && Number.isFinite(b.order) ? b.order : 0);
  return blocks
    .map((b, i) => ({ b, i }))
    .sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i)
    .map(({ b }) => b as Block);
}

/** The blocks to edit: in the site's order, with a text block to write in when there is none. */
export function withTextBlock(blocks: unknown): Block[] {
  const ordered = inRenderOrder(blocks);
  return ordered.some(isTextBlock) ? ordered : [newTextBlock(), ...ordered];
}

/** `blocks` with the text of the block at `index` replaced (a new array: the form sees the change). */
export function withText(blocks: Block[], index: number, content: string): Block[] {
  return blocks.map((b, i) => (i === index && isObject(b.data) ? { ...b, data: { ...b.data, content } } : b));
}

/**
 * The blocks as they are saved: an empty text block dropped, `format: "markdown"` stated on the
 * Markdown ones, and when the post numbers its blocks, the numbers follow the order shown.
 */
export function blocksForSave(blocks: unknown): Block[] {
  const kept = inRenderOrder(blocks).filter((b) => !(isTextBlock(b) && textOf(b).trim() === ""));
  const numbered = kept.some((b) => isObject(b) && "order" in b);
  return kept.map((b, i) => {
    let out: Block = b;
    if (isTextBlock(b) && b.data.format !== "markdown") out = { ...b, data: { ...b.data, format: "markdown" } };
    if (numbered && out.order !== i) out = { ...out, order: i };
    return out;
  });
}

/** The post's text, for the SEO score and the word count: the text blocks in order, then an old `content`. */
export function bodyText(blocks: unknown, content: string): string {
  const parts = inRenderOrder(blocks)
    .filter((b) => isTextBlock(b) || isHtmlBlock(b))
    .map(textOf);
  if (content.trim()) parts.push(content);
  return parts.filter((p) => p.trim()).join("\n\n");
}
