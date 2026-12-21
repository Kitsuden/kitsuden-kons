/**
 * kon-blog 0012: a post's body lives in its blocks
 * ============================================================================
 *
 * Real SQL with PGlite and the migration that ships: `richtext` blocks get `format: "markdown"`
 * stated, an old HTML `content` moves to the last block as `format: "html"`, search reads the
 * blocks' text, and no post's `updated_at` moves. Plus the API side of the same rule:
 * `sanitizeBlocks` states the format on every write and read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { sanitizeBlocks } from "../../kons/kon-blog/src/sanitize";

const MIGRATION = readFileSync(join(__dirname, "..", "..", "kons", "kon-blog", "migrations", "0012_body_in_blocks.sql"), "utf-8");
const OLD = "2026-09-28T10:00:00.000Z";
const STYLED = '<h2>Paso uno</h2><div class="caja-tip"><p><strong>Truco:</strong> cose primero.</p></div>';

let client: PGlite;

async function insert(slug: string, content: unknown, blocks: unknown): Promise<void> {
  await client.query(`INSERT INTO blog_posts (title, slug, content, blocks, updated_at) VALUES ($1, $2, $3, $4, $5)`, [
    slug,
    slug,
    content === undefined ? null : JSON.stringify(content),
    blocks === undefined ? null : JSON.stringify(blocks),
    OLD,
  ]);
}

async function post(slug: string) {
  const r = await client.query<{ content: unknown; blocks: any[]; updated_at: Date }>(
    `SELECT content, blocks, updated_at FROM blog_posts WHERE slug = $1`,
    [slug]
  );
  return r.rows[0]!;
}

const found = async (word: string) =>
  (
    await client.query<{ slug: string }>(
      `SELECT slug FROM blog_posts WHERE search_vector @@ plainto_tsquery('english', $1) ORDER BY slug`,
      [word]
    )
  ).rows.map((r) => r.slug);

beforeAll(async () => {
  client = new PGlite();
  // blog_posts as 0000 + 0009 leave it: the updated_at trigger and the search trigger included.
  await client.exec(`
    CREATE TABLE blog_posts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title varchar(500) NOT NULL, slug varchar(500) NOT NULL UNIQUE,
      content jsonb, excerpt text, blocks jsonb, search_vector tsvector,
      updated_at timestamptz DEFAULT now()
    );
    CREATE FUNCTION update_updated_at_column() RETURNS TRIGGER AS $$
    BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;
    CREATE TRIGGER update_blog_posts_updated_at BEFORE UPDATE ON blog_posts
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    CREATE FUNCTION blog_posts_search_update() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      NEW.search_vector := to_tsvector('english', COALESCE(NEW.title, '') || ' ' || COALESCE(NEW.excerpt, '') || ' ' || COALESCE(NEW.content::text, ''));
      RETURN NEW;
    END; $f$;
    CREATE TRIGGER blog_posts_search_trigger BEFORE INSERT OR UPDATE ON blog_posts
      FOR EACH ROW EXECUTE FUNCTION blog_posts_search_update();
  `);

  // Written by agents: no format, mixed with cards, some numbered and some not.
  await insert("guide", "", [
    { id: "a", type: "richtext", data: { content: "## Intro\n\nThe **armour** matters." } },
    { id: "b", type: "tier-list", order: 1, data: { list: "x" } },
    { id: "c", type: "richtext", order: 2, data: { content: "Outro", format: "markdown" } },
  ]);
  // The old HTML posts: one with no blocks, one with blocks numbered 0 and 1.
  await insert("dressmaker", STYLED, undefined);
  await insert("mixed", "<p>Old tail sewing</p>", [
    { id: "d", type: "deck", order: 0, data: {} },
    { id: "e", type: "richtext", order: 1, data: { content: "Hello", format: "markdown" } },
  ]);
  // Left alone: a JSON document from an old editor, an empty body, a post with nothing.
  await insert("lexical", { root: { children: [] } }, []);
  await insert("blank", "   ", []);
  await insert("bare", undefined, undefined);

  await client.exec(MIGRATION);
  // Idempotent: a second run changes nothing.
  await client.exec(MIGRATION);
});

describe("migration 0012", () => {
  it("states format markdown on the richtext blocks that had none, and touches nothing else", async () => {
    const { blocks, content } = await post("guide");
    expect(blocks).toEqual([
      { id: "a", type: "richtext", data: { content: "## Intro\n\nThe **armour** matters.", format: "markdown" } },
      { id: "b", type: "tier-list", order: 1, data: { list: "x" } },
      { id: "c", type: "richtext", order: 2, data: { content: "Outro", format: "markdown" } },
    ]);
    expect(content).toBe("");
  });

  it("moves an HTML body to an html block, whole, and empties content", async () => {
    const { blocks, content } = await post("dressmaker");
    expect(content).toBeNull();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "richtext", order: 1, data: { content: STYLED, format: "html" } });
    expect(blocks[0].id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("puts the moved body after the post's blocks, where the site drew it", async () => {
    const { blocks, content } = await post("mixed");
    expect(content).toBeNull();
    expect(blocks.map((b: any) => [b.type, b.order])).toEqual([
      ["deck", 0],
      ["richtext", 1],
      ["richtext", 2],
    ]);
    expect(blocks[2].data).toEqual({ content: "<p>Old tail sewing</p>", format: "html" });
  });

  it("leaves a JSON body, a blank body and a post without body as they were", async () => {
    expect((await post("lexical")).content).toEqual({ root: { children: [] } });
    expect((await post("lexical")).blocks).toEqual([]);
    expect((await post("blank")).content).toBe("   ");
    expect((await post("bare")).blocks).toBeNull();
  });

  it("moves no post's updated_at, and the trigger works again afterwards", async () => {
    const dates = await client.query<{ updated_at: Date }>(`SELECT updated_at FROM blog_posts`);
    for (const row of dates.rows) expect(new Date(row.updated_at).toISOString()).toBe(OLD);
    await client.query(`UPDATE blog_posts SET excerpt = 'x' WHERE slug = 'bare'`);
    expect(new Date((await post("bare")).updated_at).toISOString()).not.toBe(OLD);
  });

  it("search finds a post by the words in its blocks, old and new", async () => {
    expect(await found("armour")).toEqual(["guide"]);
    expect(await found("sewing")).toEqual(["mixed"]);
    await client.query(`INSERT INTO blog_posts (title, slug, blocks) VALUES ('n', 'new', $1)`, [
      JSON.stringify([{ type: "richtext", data: { content: "Crimson wyvern", format: "markdown" } }]),
    ]);
    expect(await found("wyvern")).toEqual(["new"]);
  });
});

describe("the API states the format on every write and read", () => {
  it("a richtext block with no format comes out as markdown; html and the other blocks keep theirs", () => {
    const out = sanitizeBlocks([
      { type: "richtext", data: { content: "**a**" } },
      { type: "richtext", data: { content: "<p>b</p>", format: "html" } },
      { type: "richtext", data: { content: "c", format: null } },
      { type: "tier-list", data: { list: "x" } },
    ]) as any[];
    expect(out.map((b) => b.data.format)).toEqual(["markdown", "html", "markdown", undefined]);
    expect(out[1].data.content).toBe("<p>b</p>");
  });

  it("the HTML of an html block is still sanitized", () => {
    const [b] = sanitizeBlocks([{ type: "richtext", data: { content: '<p onclick="x()">b</p><script>y()</script>', format: "html" } }]) as any[];
    expect(b.data.content).toBe("<p>b</p>");
  });
});
