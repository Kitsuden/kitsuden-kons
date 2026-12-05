/**
 * kon-assistant's knowledge search: passages sized to the core's model, the model stored per passage, search by
 * meaning and by words merged, the core's optional reranker, and reindexing.
 *
 * PGlite has no pgvector, so this runs the in-memory search (the SQL one with pgvector and full text is the
 * same plan over the same rules; it was checked against Postgres with the local embeddings server). The
 * functions are called directly, as the superuser: row security is what kon-assistant.test.ts and
 * kon-assistant-routes.test.ts check.
 */
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { addDocument, chunkText, passageSize, reindexBot, resetVectorCache, search, type KnowledgeAi } from "../../kons/kon-assistant/chat.knowledge";

import { migratedBase } from "./helpers/safe-kons-bench";

/** One dimension per topic (any of its words), and a small constant one so no vector is all zeros. */
const TOPICS = [
  ["refund", "reembolso", "devolucion"],
  ["shipping", "envio", "entrega"],
  ["warranty", "garantia"],
];
const plain = (t: string) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const embed = async (texts: string[]) => texts.map((t) => [...TOPICS.map((words) => (words.some((w) => plain(t).includes(w)) ? 1 : 0)), 0.05]);

const MODEL = "fake/4";
const ai = (over: Partial<KnowledgeAi> = {}): KnowledgeAi => ({
  embed,
  embeddingModel: async () => ({ name: MODEL, maxInputTokens: 128 }),
  ...over,
});

let client: PGlite;
let db: ReturnType<typeof drizzle>;
const BOT = "bot-knowledge";

const rows = async <T = Record<string, unknown>>(q: string, params: unknown[] = []) => (await client.query<T>(q, params)).rows;

beforeAll(async () => {
  const dir = resolve(__dirname, "../../kons/kon-assistant/migrations");
  client = await migratedBase("kon-assistant", readdirSync(dir).filter((f) => f.endsWith(".sql")).sort());
  db = drizzle(client);
  resetVectorCache();
}, 60_000);

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  await client.exec(`DELETE FROM chat_bots; INSERT INTO chat_bots (id, slug, name, agent_id, audience) VALUES ('${BOT}', 'kb', 'KB', 'agent', 'public')`);
});

describe("passages", () => {
  it("are as long as the model reads, never longer than 800 characters", () => {
    expect(passageSize(null)).toBe(800);
    expect(passageSize(128)).toBe(320);
    expect(passageSize(8191)).toBe(800);
    expect(passageSize(40)).toBe(200);
  });

  it("never outgrow their size, overlap included", () => {
    const sentence = "La garantía cubre defectos de fábrica durante dos años desde la compra. ";
    const text = [sentence.repeat(12), sentence.repeat(3), "x".repeat(1000), sentence.repeat(20)].join("\n\n");
    for (const size of [200, 320, 800]) {
      const passages = chunkText(text, size);
      expect(passages.length).toBeGreaterThan(1);
      for (const p of passages) expect(p.length).toBeLessThanOrEqual(size);
    }
  });

  it("are cut to the core's model and record it", async () => {
    const doc = await addDocument(db, ai(), { botId: BOT, title: "Garantía", content: "La garantía cubre defectos de fábrica durante dos años. ".repeat(30), createdBy: null });
    expect(doc.embedded).toBe(true);
    const saved = await rows<{ len: number; embedding_model: string | null }>(`SELECT length(text) AS len, embedding_model FROM chat_chunks WHERE document_id = $1`, [doc.id]);
    expect(saved.length).toBe(doc.chunkCount);
    expect(saved.length).toBeGreaterThan(4);
    for (const s of saved) {
      expect(s.len).toBeLessThanOrEqual(320);
      expect(s.embedding_model).toBe(MODEL);
    }
  });

  it("stay 800 characters long, with no model recorded, on a host that does not say its model", async () => {
    const doc = await addDocument(db, embed, { botId: BOT, title: "Garantía", content: "La garantía cubre defectos de fábrica durante dos años. ".repeat(30), createdBy: null });
    const saved = await rows<{ len: number; embedding_model: string | null }>(`SELECT length(text) AS len, embedding_model FROM chat_chunks WHERE document_id = $1`, [doc.id]);
    expect(Math.max(...saved.map((s) => s.len))).toBeGreaterThan(320);
    expect(saved.every((s) => s.embedding_model === null)).toBe(true);
  });
});

describe("search", () => {
  const teach = async (title: string, content: string, using: KnowledgeAi | typeof embed = ai()) =>
    addDocument(db, using, { botId: BOT, title, content, createdBy: null });

  it("finds by meaning what shares no word with the question", async () => {
    await teach("Refunds", "A refund is paid within 14 days of the return.");
    await teach("Shipping", "Orders arrive in 3 working days.");
    const found = await search(db, ai(), BOT, "¿Cómo pido una devolución?");
    expect(found[0]?.title).toBe("Refunds");
  });

  it("finds by words a product code that meaning misses", async () => {
    await teach("Refunds", "A refund is paid within 14 days of the return.");
    // Its vector is the warranty's: by meaning it is nowhere near a question about a price.
    await teach("Catálogo", "El modelo XK-200 cuesta 149 euros, con garantía de dos años.");
    const found = await search(db, ai(), BOT, "¿Cuánto cuesta el XK-200?");
    expect(found.map((f) => f.title)).toEqual(["Catálogo"]);
  });

  it("puts first what both searches find", async () => {
    await teach("Envíos", "El envío a Canarias tarda 5 días laborables.");
    await teach("Shipping", "Orders arrive in 3 working days.");
    await teach("Tiendas", "Canarias tiene dos tiendas propias.");
    const found = await search(db, ai(), BOT, "¿Cuánto tarda el envío a Canarias?");
    expect(found[0]?.title).toBe("Envíos");
    expect(found.map((f) => f.title)).toEqual(expect.arrayContaining(["Shipping", "Tiendas"]));
  });

  it("compares the question only with passages of the model in use, and with older ones without a model", async () => {
    const other = await teach("Old model", "Refund rules from another model.");
    await client.query(`UPDATE chat_chunks SET embedding_model = 'other/4' WHERE document_id = $1`, [other.id]);
    const legacy = await teach("Legacy", "Refund rules from before the column.");
    await client.query(`UPDATE chat_chunks SET embedding_model = NULL WHERE document_id = $1`, [legacy.id]);
    await teach("Current", "A refund is paid within 14 days.");
    const titles = (await search(db, ai(), BOT, "devolución")).map((f) => f.title);
    expect(titles).toContain("Current");
    expect(titles).toContain("Legacy");
    expect(titles).not.toContain("Old model");
  });

  it("lets the reranker order the passages and drop the unrelated ones", async () => {
    await teach("Refunds", "A refund is paid within 14 days.");
    await teach("Refund exceptions", "Refunds of gift cards are not possible.");
    const rerank = async (_q: string, texts: string[]) => texts.map((t) => (t.includes("gift") ? 0.9 : 0.01));
    const found = await search(db, ai({ rerank }), BOT, "refund");
    expect(found.map((f) => f.title)).toEqual(["Refund exceptions"]);
    expect(found[0]?.score).toBe(0.9);
  });

  it("keeps the merged order when the reranker fails, or the core has none", async () => {
    await teach("Refunds", "A refund is paid within 14 days.");
    await teach("Refund exceptions", "Refunds of gift cards are not possible.");
    const failing = await search(db, ai({ rerank: async () => { throw new Error("down"); } }), BOT, "refund");
    const none = await search(db, ai({ rerank: async () => null }), BOT, "refund");
    expect(failing.map((f) => f.title).sort()).toEqual(["Refund exceptions", "Refunds"]);
    expect(none.map((f) => f.title)).toEqual(failing.map((f) => f.title));
  });

  it("searches by words alone without an embeddings provider", async () => {
    await teach("Catálogo", "El modelo XK-200 cuesta 149 euros.", undefined as never);
    expect((await search(db, undefined, BOT, "precio del XK-200")).map((f) => f.title)).toEqual(["Catálogo"]);
    expect(await search(db, undefined, BOT, "¿quién ganó el mundial?")).toEqual([]);
  });
});

describe("reindexing", () => {
  it("cuts and embeds every document again with the model in use", async () => {
    const content = "La garantía cubre defectos de fábrica durante dos años. ".repeat(30);
    const doc = await addDocument(db, embed, { botId: BOT, title: "Garantía", content, createdBy: null });
    const before = doc.chunkCount;
    const result = await reindexBot(db, ai(), BOT);
    expect(result).toEqual({ documents: 1, chunks: expect.any(Number), embedded: 1 });
    expect(result.chunks).toBeGreaterThan(before);
    const saved = await rows<{ n: number; models: string[] }>(
      `SELECT count(*)::int AS n, array_agg(DISTINCT embedding_model) AS models FROM chat_chunks WHERE document_id = $1`,
      [doc.id]
    );
    expect(saved[0]).toEqual({ n: result.chunks, models: [MODEL] });
    expect((await rows<{ chunk_count: number }>(`SELECT chunk_count FROM chat_documents WHERE id = $1`, [doc.id]))[0]?.chunk_count).toBe(result.chunks);
  });

  it("leaves the old passages when the provider fails", async () => {
    const doc = await addDocument(db, ai(), { botId: BOT, title: "Refunds", content: "A refund is paid within 14 days.", createdBy: null });
    await expect(reindexBot(db, ai({ embed: async () => { throw new Error("down"); } }), BOT)).rejects.toThrow("down");
    expect(await rows(`SELECT 1 FROM chat_chunks WHERE document_id = $1`, [doc.id])).toHaveLength(1);
  });
});
