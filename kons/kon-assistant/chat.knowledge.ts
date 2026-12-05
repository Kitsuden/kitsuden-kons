/**
 * What a bot knows: documents in passages, and finding the right ones for a question
 * ============================================================================
 *
 * A document is cut into passages along paragraph and sentence boundaries, with a little overlap so an idea split
 * across two passages is found from either. A passage is as long as the core's embeddings model reads
 * (`ctx.ai.embeddingModel`): the local multilingual model reads 128 tokens and its server cuts the rest without an
 * error, so 800-character passages lost their second half. Without that number, 800 characters.
 *
 * A question is searched two ways and the two lists are merged (reciprocal rank fusion):
 *   - by meaning, when the core has an embeddings provider (`ctx.ai.embed`): the closest passages made by the
 *     model in use. Each passage stores the model that embedded it, because two models' vectors of the same size
 *     are not comparable; passages from before that column are taken as the current model's when the size matches.
 *   - by words: a product code, a reference or a rare name is found by its letters, where meaning misses it.
 * With a reranking model in the core (`ctx.ai.rerank`), the best twelve are put in order by reading the question
 * and each passage together, and those it finds unrelated are dropped. A kon must not search with made-up
 * vectors, so without a provider the words alone decide.
 *
 * Two kinds of document: the bot's knowledge, which every conversation searches, and an attachment, which only
 * its own conversation does ("what does this PDF say?").
 *
 * Where the database has pgvector, passages also get a vector column and both searches run in SQL; otherwise in
 * memory, over the bot's passages. Live data, such as a deal's stage, is never copied here: a team bot reads it
 * with tools, under the reader's rules, at the moment of asking.
 *
 * After the core changes its embeddings model, `reindexBot` cuts and embeds every document again.
 *
 * ── THE CORE'S KNOWLEDGE (2.0) ─────────────────────────────────────────────
 *
 * All of the above moved into the core as `ctx.knowledge` (services/knowledge.ts in Kitsuden): the same passages
 * sized to the model, the same fused search and reranker, kept per kon by the core. When the host has it, this
 * kon indexes there (collection = the bot's id, source = the document's id, scope = the conversation of an
 * attachment) and searches there; `chat_documents` stays the list of what each bot knows, with the original text.
 * Documents from before are moved once in the background (`moveToCoreKnowledge`, `knowledge_indexed_at`).
 * Without `ctx.knowledge` (an older host) everything here works as it did, on `chat_chunks`, which goes in 3.0.
 */

import type { KonKnowledge } from "@kitsuden/shared";
import { createId } from "@paralleldrive/cuid2";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";

import { chatChunks, chatDocuments } from "./chat.schema";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the host's Drizzle instance
type Db = any;
type EmbedFn = (texts: string[]) => Promise<number[][] | null>;

/** The part of the core's `ctx.ai` this file uses. `embeddingModel` and `rerank` are missing on older hosts. */
export interface KnowledgeAi {
  embed: EmbedFn;
  embeddingModel?(): Promise<{ name: string; maxInputTokens: number | null } | null>;
  rerank?(query: string, texts: string[]): Promise<number[] | null>;
}
/** The core's knowledge, `ctx.knowledge`: absent on a host older than Kitsuden 0.10. */
export type CoreKnowledge = KonKnowledge | undefined;

/** `ctx.ai`, or (as before) only its `embed`. */
export type Ai = KnowledgeAi | EmbedFn | undefined;

const asAi = (ai: Ai): KnowledgeAi | undefined => (typeof ai === "function" ? { embed: ai } : ai);

const TARGET = 800;
/** Characters per token, low on purpose: Spanish runs about four with the multilingual tokenizers, numbers fewer. */
const CHARS_PER_TOKEN = 3;
/** The title goes before each passage when it is embedded, cut to this. */
const TITLE_IN_VECTOR = 60;
const MIN_PASSAGE = 200;
/** About what the model reads before the question: more, shorter passages when they are short. */
const CONTEXT_CHARS = 3200;
/** Passages each search brings to the merge and to the reranker. */
const CANDIDATES = 20;
/** The usual constant of reciprocal rank fusion: a passage's share is 1 / (60 + its place). */
const RRF_K = 60;
/** A bot's passages searched in memory when there is no pgvector. */
export const MAX_CHUNKS_PER_BOT = 5000;

/** How long a passage may be for a model that reads `maxInputTokens`. */
export function passageSize(maxInputTokens: number | null | undefined): number {
  if (!maxInputTokens) return TARGET;
  return Math.max(MIN_PASSAGE, Math.min(TARGET, maxInputTokens * CHARS_PER_TOKEN - TITLE_IN_VECTOR - 4));
}

/** Paragraphs first, then sentences, then hard cuts: a passage ends where a reader would pause. */
export function chunkText(text: string, target: number = TARGET): string[] {
  const overlap = Math.round(target * 0.15);
  const clean = text.replace(/\r\n?/g, "\n").trim();
  if (!clean) return [];
  const pieces: string[] = [];
  for (const paragraph of clean.split(/\n\s*\n/)) {
    if (paragraph.length <= target) pieces.push(paragraph.trim());
    else {
      for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
        for (let i = 0; i < sentence.length; i += target) pieces.push(sentence.slice(i, i + target).trim());
      }
    }
  }
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces.filter(Boolean)) {
    if (current && current.length + piece.length + 2 > target) {
      chunks.push(current);
      const carried = current.slice(-overlap).replace(/^\S*\s/, "");
      // The carried tail and the next piece must still fit, or the passage outgrows what the model reads.
      current = carried && carried.length + piece.length + 2 <= target ? `${carried}\n\n${piece}` : piece;
    } else current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

const rowsOf = (r: unknown): Record<string, unknown>[] => (Array.isArray(r) ? r : ((r as { rows?: unknown[] })?.rows ?? [])) as Record<string, unknown>[];

let vectorColumn: Promise<boolean> | null = null;

/** Whether this database gave chunks a pgvector column (the migration adds it only where pgvector exists). */
export function hasVectorColumn(db: Db): Promise<boolean> {
  vectorColumn ??= (async () => {
    try {
      const r = await db.execute(
        sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'chat_chunks' AND column_name = 'embedding_vec'`
      );
      return rowsOf(r).length > 0;
    } catch {
      return false;
    }
  })();
  return vectorColumn;
}

/** For tests: forget what was learned about the database. */
export function resetVectorCache(): void {
  vectorColumn = null;
}

const literal = (v: number[]) => `[${v.map((x) => (Number.isFinite(x) ? x : 0)).join(",")}]`;

/** The core's model now; nothing known when the host does not say or fails to. */
async function modelOf(ai: KnowledgeAi | undefined): Promise<{ name: string | null; maxInputTokens: number | null }> {
  try {
    const m = await ai?.embeddingModel?.();
    return { name: m?.name ?? null, maxInputTokens: m?.maxInputTokens ?? null };
  } catch {
    return { name: null, maxInputTokens: null };
  }
}

const textForVector = (title: string, passage: string) => `${title.slice(0, TITLE_IN_VECTOR)}\n\n${passage}`;

/**
 * Replaces a document's passages: embeds first, so a failing provider leaves the old ones in place, then deletes
 * and inserts. Returns what the document now has.
 */
async function writePassages(
  db: Db,
  ai: KnowledgeAi | undefined,
  model: { name: string | null },
  doc: { id: string; botId: string; conversationId: string | null; title: string },
  passages: string[]
): Promise<{ chunkCount: number; embedded: boolean }> {
  const vectors = passages.length && ai ? await ai.embed(passages.map((p) => textForVector(doc.title, p))) : null;
  await db.delete(chatChunks).where(eq(chatChunks.documentId, doc.id));
  if (passages.length) {
    const rows = passages.map((text, ordinal) => ({
      id: createId(),
      documentId: doc.id,
      botId: doc.botId,
      conversationId: doc.conversationId,
      ordinal,
      text,
      embedding: vectors?.[ordinal] ?? null,
      embeddingModel: vectors?.[ordinal] ? model.name : null,
    }));
    await db.insert(chatChunks).values(rows);
    if (vectors && (await hasVectorColumn(db))) {
      const withVector = rows.filter((r) => r.embedding);
      for (let i = 0; i < withVector.length; i += 100) {
        const values = sql.join(
          withVector.slice(i, i + 100).map((r) => sql`(${r.id}, ${literal(r.embedding!)})`),
          sql`, `
        );
        await db.execute(sql`UPDATE chat_chunks AS c SET embedding_vec = v.vec::vector FROM (VALUES ${values}) AS v(id, vec) WHERE c.id = v.id`);
      }
    }
  }
  return { chunkCount: passages.length, embedded: !!vectors };
}

export async function addDocument(
  db: Db,
  aiOrEmbed: Ai,
  input: { botId: string; conversationId?: string; title: string; content: string; createdBy: string | null },
  knowledge?: CoreKnowledge
): Promise<{ id: string; chunkCount: number; embedded: boolean }> {
  if (knowledge) {
    // Indexed before the row is stored: a provider that fails leaves nothing half-written here.
    const id = createId();
    const indexed = await knowledge.index({
      collection: input.botId,
      sourceId: id,
      title: input.title,
      text: input.content,
      scope: input.conversationId ?? null,
    });
    await db.insert(chatDocuments).values({
      id,
      botId: input.botId,
      conversationId: input.conversationId ?? null,
      title: input.title,
      content: input.content,
      chunkCount: indexed.passages,
      embedded: indexed.embedded,
      knowledgeIndexedAt: new Date(),
      createdBy: input.createdBy,
    });
    return { id, chunkCount: indexed.passages, embedded: indexed.embedded };
  }
  const ai = asAi(aiOrEmbed);
  const model = await modelOf(ai);
  const passages = chunkText(input.content, passageSize(model.maxInputTokens));
  const [counted] = await db.select({ n: sql<number>`count(*)::int` }).from(chatChunks).where(eq(chatChunks.botId, input.botId));
  if (!(await hasVectorColumn(db)) && Number(counted?.n ?? 0) + passages.length > MAX_CHUNKS_PER_BOT) {
    throw Object.assign(new Error(`Without pgvector a bot holds at most ${MAX_CHUNKS_PER_BOT} chunks`), { code: "too-much" });
  }
  // Embedded before the document is stored: a provider that fails leaves nothing half-written.
  const vectors = passages.length && ai ? await ai.embed(passages.map((p) => textForVector(input.title, p))) : null;
  const id = createId();
  await db.insert(chatDocuments).values({
    id,
    botId: input.botId,
    conversationId: input.conversationId ?? null,
    title: input.title,
    content: input.content,
    chunkCount: passages.length,
    embedded: !!vectors,
    createdBy: input.createdBy,
  });
  const ready: KnowledgeAi | undefined = vectors ? { embed: async () => vectors } : undefined;
  const written = await writePassages(db, ready, model, { id, botId: input.botId, conversationId: input.conversationId ?? null, title: input.title }, passages);
  return { id, ...written };
}

/**
 * Cuts and embeds every document of a bot again, attachments included: after the core changed its embeddings
 * model (old passages drop out of the search by meaning) or the model reads less than the passages hold.
 * Without pgvector it refuses, before changing anything, when the new passages would pass the limit.
 */
export async function reindexBot(
  db: Db,
  aiOrEmbed: Ai,
  botId: string,
  knowledge?: CoreKnowledge
): Promise<{ documents: number; chunks: number; embedded: number; status?: Awaited<ReturnType<KonKnowledge["status"]>> }> {
  if (knowledge) {
    const docs: Array<{ id: string; title: string; content: string; conversationId: string | null }> = await db
      .select({ id: chatDocuments.id, title: chatDocuments.title, content: chatDocuments.content, conversationId: chatDocuments.conversationId })
      .from(chatDocuments)
      .where(eq(chatDocuments.botId, botId));
    let chunks = 0;
    let embedded = 0;
    for (const d of docs) {
      const written = await indexInCore(db, knowledge, { ...d, botId });
      chunks += written.passages;
      if (written.embedded) embedded++;
    }
    return { documents: docs.length, chunks, embedded, status: await knowledge.status(botId) };
  }
  const ai = asAi(aiOrEmbed);
  const model = await modelOf(ai);
  const size = passageSize(model.maxInputTokens);
  const docs: Array<{ id: string; title: string; content: string; conversationId: string | null }> = await db
    .select({ id: chatDocuments.id, title: chatDocuments.title, content: chatDocuments.content, conversationId: chatDocuments.conversationId })
    .from(chatDocuments)
    .where(eq(chatDocuments.botId, botId));
  const planned = docs.map((d) => ({ ...d, passages: chunkText(d.content, size) }));
  const total = planned.reduce((n, d) => n + d.passages.length, 0);
  if (!(await hasVectorColumn(db)) && total > MAX_CHUNKS_PER_BOT) {
    throw Object.assign(new Error(`Without pgvector a bot holds at most ${MAX_CHUNKS_PER_BOT} chunks; these documents make ${total}`), { code: "too-much" });
  }
  let embedded = 0;
  for (const d of planned) {
    const written = await writePassages(db, ai, model, { id: d.id, botId, conversationId: d.conversationId, title: d.title }, d.passages);
    await db.update(chatDocuments).set({ chunkCount: written.chunkCount, embedded: written.embedded }).where(eq(chatDocuments.id, d.id));
    if (written.embedded) embedded++;
  }
  return { documents: docs.length, chunks: total, embedded };
}

/** One document into the core's knowledge, and the row told so. */
async function indexInCore(
  db: Db,
  knowledge: KonKnowledge,
  doc: { id: string; botId: string; title: string; content: string; conversationId: string | null }
): Promise<{ passages: number; embedded: boolean }> {
  const indexed = await knowledge.index({ collection: doc.botId, sourceId: doc.id, title: doc.title, text: doc.content, scope: doc.conversationId });
  await db
    .update(chatDocuments)
    .set({ chunkCount: indexed.passages, embedded: indexed.embedded, knowledgeIndexedAt: new Date() })
    .where(eq(chatDocuments.id, doc.id));
  return indexed;
}

/** Documents moved per job of `knowledge-move`: each one is embedded, so a job stays short. */
export const MOVE_BATCH = 25;

/**
 * Moves documents the core's knowledge does not have yet (`knowledge_indexed_at` NULL) into it, oldest first,
 * at most `limit`. Returns how many moved and whether more remain. Idempotent: indexing a source again replaces
 * its passages. `chat_chunks` is left as it is (dropped in 3.0).
 */
export async function moveToCoreKnowledge(db: Db, knowledge: KonKnowledge, limit = MOVE_BATCH): Promise<{ moved: number; more: boolean }> {
  const docs: Array<{ id: string; botId: string; title: string; content: string; conversationId: string | null }> = await db
    .select({ id: chatDocuments.id, botId: chatDocuments.botId, title: chatDocuments.title, content: chatDocuments.content, conversationId: chatDocuments.conversationId })
    .from(chatDocuments)
    .where(isNull(chatDocuments.knowledgeIndexedAt))
    .orderBy(asc(chatDocuments.createdAt))
    .limit(limit + 1);
  const batch = docs.slice(0, limit);
  for (const d of batch) await indexInCore(db, knowledge, d);
  return { moved: batch.length, more: docs.length > limit };
}

/** Forgets a document (or with no `documentId`, a whole bot) in the core's knowledge. */
export async function forgetInCore(knowledge: CoreKnowledge, botId: string, documentId?: string): Promise<void> {
  if (!knowledge) return;
  await knowledge.remove(botId, documentId);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Words too common to tell passages apart, in Spanish, English and Portuguese (accents already removed). */
const STOPWORDS = new Set(
  (
    "que los las del por con para una uno unos unas como mas pero sus este esta esto estos estas ese esa eso hay son fue ser han muy sin " +
    "sobre entre cuando donde cual cuales quien cuanto cuanta cuantos cuantas puedo puede tiene tengo hacer hago estan todo toda todos " +
    "tambien porque nos les ella ellos usted ustedes mis tus algo alguna alguno " +
    "the and for are was were what which who whom how why when where can could does did has have had with from this that these those " +
    "there their your you our but not any all into about will would should please its " +
    "nao sim umas dos das seu sua seus suas essa isso isto ele elas eles voce voces qual quais quanto tem ter sao pelo pela"
  ).split(" ")
);

/** The words of a text that can tell passages apart: no accents, no common words, short ones only with a digit. */
export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((w) => (w.length > 2 || /\d/.test(w)) && !STOPWORDS.has(w))
  );
}

/** A passage found by words must share at least this part of the question's words. */
const WORD_COVERAGE = 0.3;

function wordScore(asked: Set<string>, title: string, text: string): number {
  if (asked.size === 0) return 0;
  const have = words(`${title} ${text}`);
  let shared = 0;
  for (const w of asked) if (have.has(w)) shared++;
  return shared / asked.size;
}

/** Accents removed in SQL the way `words` removes them, so both searches see the same words. */
const SQL_ACCENTED = "áàâãäéèêëíìîïóòôõöúùûüçñ";
const SQL_PLAIN = "aaaaaeeeeiiiiooooouuuucn";

export interface Found {
  documentId: string;
  title: string;
  text: string;
  score: number;
  attachment: boolean;
}

interface Candidate extends Found {
  id: string;
}

/**
 * Below this cosine a passage is not taken as related by meaning. Measured with the local multilingual model on
 * a shop's help pages: right passages scored 0.30 to 0.82, but an unrelated question ("the weather in Madrid")
 * reached 0.47 against shipping, so no cut separates them; the words and the reranker do that work.
 */
const MIN_SIMILARITY = 0.2;
/**
 * Below this a reranker's score (0 to 1 with text-embeddings-inference) means unrelated. Measured with
 * mmarco-mMiniLMv2 on the same pages: the best passage for an unrelated question scored 0.001 to 0.015, right
 * ones mostly 0.06 to 1.0 but one 0.032 ("got my phone wet, is it under warranty?"). 0.05 dropped it.
 */
const MIN_RELEVANCE = 0.02;
/** Passages the reranker reads: it costs about 70 ms each on a CPU, so the best of the merged list only. */
const RERANKED = 12;

const toCandidate = (x: Record<string, unknown>): Candidate => ({
  id: String(x.id),
  documentId: String(x.documentId),
  title: String(x.title),
  text: String(x.text),
  score: Number(x.score),
  attachment: x.conversationId != null,
});

/** Reciprocal rank fusion: a passage high in either list, or present in both, comes first. */
function fuse(lists: Candidate[][]): Candidate[] {
  const merged = new Map<string, Candidate>();
  for (const list of lists) {
    list.forEach((c, place) => {
      const share = 1 / (RRF_K + place + 1);
      const had = merged.get(c.id);
      merged.set(c.id, had ? { ...had, score: had.score + share } : { ...c, score: share });
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

/**
 * The passages for a question, among the bot's knowledge and this conversation's attachments: by meaning and by
 * words, merged, then put in order by the core's reranker when there is one.
 */
export async function search(
  db: Db,
  aiOrEmbed: Ai,
  botId: string,
  question: string,
  options: { conversationId?: string; limit?: number } = {},
  knowledge?: CoreKnowledge
): Promise<Found[]> {
  if (knowledge) {
    const hits = await knowledge.search({
      collections: [botId],
      question,
      scope: options.conversationId ?? null,
      ...(options.limit ? { limit: options.limit } : {}),
    });
    return hits.map((h) => ({ documentId: h.sourceId, title: h.title, text: h.text, score: h.score, attachment: h.scope != null }));
  }
  const ai = asAi(aiOrEmbed);
  const model = await modelOf(ai);
  const limit = options.limit ?? Math.max(4, Math.min(8, Math.round(CONTEXT_CHARS / passageSize(model.maxInputTokens))));
  const vector = ai ? (await ai.embed([question]))?.[0] : undefined;
  const asked = words(question);
  const convo = options.conversationId ?? null;

  let byMeaning: Candidate[] = [];
  let byWords: Candidate[] = [];
  if (await hasVectorColumn(db)) {
    if (vector) {
      const r = await db.execute(sql`
        SELECT c.id, c.document_id AS "documentId", d.title, c.text, c.conversation_id AS "conversationId",
               1 - (c.embedding_vec <=> ${literal(vector)}::vector) AS score
          FROM chat_chunks c JOIN chat_documents d ON d.id = c.document_id
         WHERE c.bot_id = ${botId}
           AND (c.conversation_id IS NULL OR c.conversation_id = ${convo})
           AND c.embedding_vec IS NOT NULL AND vector_dims(c.embedding_vec) = ${vector.length}
           AND (${model.name}::text IS NULL OR c.embedding_model IS NULL OR c.embedding_model = ${model.name})
         ORDER BY c.embedding_vec <=> ${literal(vector)}::vector
         LIMIT ${CANDIDATES}`);
      byMeaning = rowsOf(r).map(toCandidate).filter((c) => c.score >= MIN_SIMILARITY);
    }
    if (asked.size) {
      const query = [...asked].join(" | ");
      const r = await db.execute(sql`
        SELECT c.id, c.document_id AS "documentId", d.title, c.text, c.conversation_id AS "conversationId", 0 AS score
          FROM chat_chunks c JOIN chat_documents d ON d.id = c.document_id
         WHERE c.bot_id = ${botId}
           AND (c.conversation_id IS NULL OR c.conversation_id = ${convo})
           AND to_tsvector('simple', translate(lower(d.title || ' ' || c.text), ${SQL_ACCENTED}, ${SQL_PLAIN})) @@ to_tsquery('simple', ${query})
         ORDER BY ts_rank_cd(to_tsvector('simple', translate(lower(d.title || ' ' || c.text), ${SQL_ACCENTED}, ${SQL_PLAIN})), to_tsquery('simple', ${query})) DESC
         LIMIT ${CANDIDATES * 5}`);
      byWords = rowsOf(r)
        .map(toCandidate)
        .map((c) => ({ ...c, score: wordScore(asked, c.title, c.text) }))
        .filter((c) => c.score >= WORD_COVERAGE)
        .sort((a, b) => b.score - a.score)
        .slice(0, CANDIDATES);
    }
  } else {
    const scope = and(
      eq(chatChunks.botId, botId),
      options.conversationId ? or(isNull(chatChunks.conversationId), eq(chatChunks.conversationId, options.conversationId)) : isNull(chatChunks.conversationId)
    );
    const rows: Array<{ id: string; documentId: string; title: string; text: string; embedding: number[] | null; embeddingModel: string | null; conversationId: string | null }> =
      await db
        .select({
          id: chatChunks.id,
          documentId: chatChunks.documentId,
          title: chatDocuments.title,
          text: chatChunks.text,
          embedding: chatChunks.embedding,
          embeddingModel: chatChunks.embeddingModel,
          conversationId: chatChunks.conversationId,
        })
        .from(chatChunks)
        .innerJoin(chatDocuments, eq(chatDocuments.id, chatChunks.documentId))
        .where(scope)
        .limit(MAX_CHUNKS_PER_BOT);
    const found = (r: (typeof rows)[number], score: number): Candidate => ({
      id: r.id,
      documentId: r.documentId,
      title: r.title,
      text: r.text,
      score,
      attachment: r.conversationId != null,
    });
    if (vector) {
      byMeaning = rows
        .filter((r) => Array.isArray(r.embedding) && r.embedding.length === vector.length)
        .filter((r) => !model.name || !r.embeddingModel || r.embeddingModel === model.name)
        .map((r) => found(r, cosine(vector, r.embedding!)))
        .filter((c) => c.score >= MIN_SIMILARITY)
        .sort((a, b) => b.score - a.score)
        .slice(0, CANDIDATES);
    }
    byWords = rows
      .map((r) => found(r, wordScore(asked, r.title, r.text)))
      .filter((c) => c.score >= WORD_COVERAGE)
      .sort((a, b) => b.score - a.score)
      .slice(0, CANDIDATES);
  }

  // One list alone keeps its own scores; two are merged by place, since a cosine and a share of words do not compare.
  let ranked = byMeaning.length && byWords.length ? fuse([byMeaning, byWords]) : byMeaning.length ? byMeaning : byWords;
  ranked = ranked.slice(0, CANDIDATES);

  if (ranked.length > 1 && ai?.rerank) {
    ranked = ranked.slice(0, RERANKED);
    try {
      const scores = await ai.rerank(question, ranked.map((c) => textForVector(c.title, c.text)));
      if (scores && scores.length === ranked.length) {
        ranked = ranked
          .map((c, i) => ({ ...c, score: scores[i]! }))
          .filter((c) => c.score >= MIN_RELEVANCE)
          .sort((a, b) => b.score - a.score);
      }
    } catch {
      // A reranker that fails leaves the merged order: an answer from good passages beats no answer.
    }
  }
  return ranked.slice(0, limit).map(({ id: _id, ...f }) => f);
}

/** What the model reads before the question, numbered so it can say where an answer came from. */
export function contextOf(found: Found[]): string {
  return found.map((f, i) => `[${i + 1}] ${f.attachment ? "(attached) " : ""}${f.title}\n${f.text}`).join("\n\n---\n\n");
}

interface IngestaBridge {
  extractText(mime: string, content: string): Promise<string>;
}

const INGESTA = "../kon-ingest/extract";
const PLAIN = new Set(["text/plain", "text/markdown", "text/csv", "application/json"]);

/**
 * The text of an attached file. Plain text is read here; PDF, HTML and images go through kon-ingest when it is
 * installed next to this kon (a PDF needs its optional `unpdf`, an image its OCR sidecar).
 */
export async function textOfFile(mime: string, content: string): Promise<string> {
  const type = mime.toLowerCase().split(";")[0]!.trim();
  if (PLAIN.has(type)) return content;
  let bridge: IngestaBridge;
  try {
    bridge = (await import(/* @vite-ignore */ INGESTA)) as IngestaBridge;
  } catch {
    throw Object.assign(new Error(`Reading ${type} files needs kon-ingest`), { code: "cannot-read" });
  }
  try {
    return await bridge.extractText(type, content);
  } catch (err) {
    throw Object.assign(new Error((err as Error).message), { code: "cannot-read" });
  }
}
