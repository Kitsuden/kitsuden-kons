/**
 * A document sent over WhatsApp, end to end: koe → rule step → vlkr → answer in the conversation
 * ============================================================================
 *
 *   1. a contact sends a photo; koe downloads it and announces koe:media.ready
 *   2. the rule step kon-vlkr:read-media queues it; vlkr:submit reads the file through koe's readMedia
 *      and sends it to vlkr (once per file)
 *   3. vlkr says unreadable: the contact is asked for another photo (koe sends it as the bot), the
 *      team gets a note
 *   4. the second photo is unreadable too: the contact is told a person will help, and the
 *      conversation goes to people
 *   5. a third photo, read fine, while a person holds the conversation: only a note, no bot reply
 *   6. koe's AI bot reads each photo as what was read in it ("[image: cedula received and read …]")
 *
 * koe on its bench (PGlite with row-level security, Meta recorded); kon-vlkr on its own PGlite; vlkr
 * answered by a stubbed fetch. Both kons' queue handlers run from one drained queue.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { asSystem } from "@kitsuden/engine";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { transcriptOf } from "../../kons/kon-koe/koe.bot";
import { dbOf } from "../../kons/kon-koe/koe.common";
import { processDocumentReply } from "../../kons/kon-koe/koe.documents";
import { registerVlkrQueues } from "../../kons/kon-vlkr";
import { vlkrActionHandlers } from "../../kons/kon-vlkr/src/automation";
import { syncJob } from "../../kons/kon-vlkr/src/sync";

import { APP_SECRET, koeBench, waBody, type GraphCall } from "./helpers/koe-bench";

const JPEG = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, n)]);
const hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const VLKR = "http://vlkr.internal:8015";
const MIGRATIONS = resolve(__dirname, "../../kons/kon-vlkr/migrations");

describe("a document sent over WhatsApp", () => {
  let k: Awaited<ReturnType<typeof koeBench>>;
  let vlkrDb: PGlite;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test context
  let vctx: any;
  const vlkrEvents: Array<{ name: string; data: Record<string, unknown> }> = [];
  const served: Record<string, Buffer> = { IMG1: JPEG(1), IMG2: JPEG(2), IMG3: JPEG(3) };
  const submitted: Array<{ filename: string | null; type: string | null; size: number; metadata: unknown }> = [];
  const vlkrJobs: Record<string, Record<string, unknown>> = {};
  let conv = "";

  const step = vlkrActionHandlers().find((s) => s.id === "read-media")!;
  const jobIdFor = (n: number) => String(n).repeat(32);

  function responder(call: GraphCall): { status?: number; body: unknown } {
    const lookaside = /mid=(\w+)/.exec(call.url);
    if (lookaside) return { body: served[lookaside[1]!]! };
    const info = /\/v\d+\.\d\/(IMG\d)\?phone_number_id=/.exec(call.url);
    if (info) return { body: { url: `https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=${info[1]}`, mime_type: "image/jpeg", sha256: hex(served[info[1]!]!) } };
    if (call.url.includes("/messages")) return { body: { messages: [{ id: `wamid.out${k.graphCalls.length}` }] } };
    return { body: {} };
  }

  /** The contact sends photo n; the rule fires on koe:media.ready; the submission runs. */
  async function contactSends(n: number) {
    const before = k.events.length;
    await k.webhook(
      waBody("PN1", {
        contacts: [{ wa_id: "50760001111", profile: { name: "Ana" } }],
        messages: [{ from: "50760001111", id: `wamid.in${n}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "image", image: { id: `IMG${n}`, mime_type: "image/jpeg" } }],
      })
    );
    await k.drain();
    conv = (await k.rows<any>("SELECT id FROM koe_conversations"))[0].id;
    const ready = k.events.slice(before).find((e) => e.name === "koe:media.ready");
    expect(ready, "koe announced the file").toBeDefined();
    const out = await step.run({ config: { documentType: "cedula" }, event: { name: ready!.name, data: ready!.data }, rule: { id: "rule-ids", name: "IDs on WhatsApp" }, actorUserId: "u-admin" }, vctx);
    expect(out).toMatchObject({ queued: true });
    await k.drain();
  }

  const botTexts = () => k.graphCalls.filter((c) => c.url.includes("/messages") && (c.body as any)?.type === "text").map((c) => (c.body as any).text.body as string);
  const notes = async () => (await k.rows<any>("SELECT body FROM koe_notes WHERE conversation_id = $1 ORDER BY created_at", [conv])).map((r) => r.body as string);
  const stateOf = async () => (await k.rows<any>("SELECT state FROM koe_conversations WHERE id = $1", [conv]))[0].state as string;

  beforeAll(async () => {
    k = await koeBench();
    const res = await k.request("admin", "POST", "/channels", { kind: "whatsapp", name: "Ventas WA", externalId: "PN1", accountId: "waba-1", accessToken: "EAAG-test-token-123", appSecret: APP_SECRET });
    expect(res.status, await res.clone().text()).toBe(201);
    k.respondGraph(responder);

    vlkrDb = await PGlite.create();
    for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) await vlkrDb.exec(readFileSync(resolve(MIGRATIONS, f), "utf8"));
    vctx = createTestKonContext({
      db: { instance: drizzle(vlkrDb), execute: async () => undefined, tableExists: async () => true },
      events: { emit: (name: string, data: unknown) => void vlkrEvents.push({ name, data: data as Record<string, unknown> }), on: () => {} },
      config: { siteUrl: "https://site.test" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial overrides
    } as any);
    registerVlkrQueues(vctx);

    process.env.VLKR_URL = VLKR;
    let n = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${VLKR}/v1/jobs` && init?.method === "POST") {
        const form = init.body as FormData;
        const file = form.get("file") as File;
        submitted.push({ filename: file.name, type: file.type, size: file.size, metadata: JSON.parse(String(form.get("metadata"))) });
        return new Response(JSON.stringify({ job_id: jobIdFor(++n), state: "pending" }), { status: 202, headers: { "content-type": "application/json" } });
      }
      const one = /\/v1\/jobs\/(\w+)$/.exec(url);
      if (one && vlkrJobs[one[1]!]) return new Response(JSON.stringify(vlkrJobs[one[1]!]), { headers: { "content-type": "application/json" } });
      return new Response("{}", { status: 404 });
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    delete process.env.VLKR_URL;
    await k?.close();
    await vlkrDb?.close();
  });

  const vlkrSays = (n: number, status: "ok" | "unreadable", fields: Record<string, string> = {}) => {
    vlkrJobs[jobIdFor(n)] = {
      job_id: jobIdFor(n),
      state: "done",
      status,
      document_type: "cedula",
      needs_review: false,
      result: { status, fields: Object.fromEntries(Object.entries(fields).map(([f, v]) => [f, { value: v }])) },
      review: null,
      fields_final: fields,
    };
  };

  it("an unreadable photo: the bot asks for another one and the team gets a note", async () => {
    await contactSends(1);
    // The bot holds the conversation (a channel bot would have put it there).
    await k.rows("UPDATE koe_conversations SET state = 'bot'");
    expect(submitted).toEqual([{ filename: expect.any(String), type: "image/jpeg", size: JPEG(1).length, metadata: { source: "koe", source_id: expect.any(String), conversation_id: conv } }]);
    const [doc] = (await vlkrDb.query<any>("SELECT * FROM vlkr_documents")).rows;
    expect(doc).toMatchObject({ source_kind: "koe", conversation_id: conv, attempt: 1, created_by: "u-admin", document_type: "cedula" });

    vlkrSays(1, "unreadable");
    await syncJob(vctx, jobIdFor(1));
    await k.drain();
    expect(botTexts()).toEqual([expect.stringMatching(/otra/)]);
    expect(await notes()).toEqual([expect.stringMatching(/could not be read\. Attempt 1 of 2/)]);
    expect(await stateOf()).toBe("bot");

    // The rule running again for the same file sends nothing new.
    const again = await step.run({ config: { documentType: "cedula" }, event: { name: "koe:media.ready", data: { mediaId: doc.source_id, conversationId: conv, kind: "image", mime: "image/jpeg" } }, rule: { id: "rule-ids", name: "IDs" }, actorUserId: null }, vctx);
    expect(again).toMatchObject({ queued: true });
    await k.drain();
    expect(submitted).toHaveLength(1);
  });

  it("the second unreadable photo: a person will help, and the conversation goes to people", async () => {
    await contactSends(2);
    // This bench has no channel bot, so koe queued the conversation for people on the new message; a bot holds it again.
    await k.rows("UPDATE koe_conversations SET state = 'bot'");
    expect((await vlkrDb.query<any>(`SELECT attempt FROM vlkr_documents WHERE job_id = '${jobIdFor(2)}'`)).rows[0].attempt).toBe(2);
    vlkrSays(2, "unreadable");
    await syncJob(vctx, jobIdFor(2));
    await k.drain();
    expect(botTexts().at(-1)).toMatch(/persona/);
    expect(await stateOf()).toBe("queued");
    expect((await notes()).at(-1)).toMatch(/after 2 attempts/);
  });

  it("a photo read fine while people hold the conversation: a note with what was read, no bot reply", async () => {
    await contactSends(3);
    vlkrSays(3, "ok", { numero: "8-123-4567", nombre: "ANA PEREZ" });
    const sent = botTexts().length;
    await syncJob(vctx, jobIdFor(3));
    await k.drain();
    expect(botTexts()).toHaveLength(sent);
    const note = (await notes()).at(-1)!;
    expect(note).toMatch(/was read/);
    expect(note).toContain("numero: ••••••4567");
    expect(note).not.toContain("8-123-4567");
    expect(note).toMatch(/No reply: the conversation is queued/);
    expect(vlkrEvents.filter((e) => e.name === "vlkr:document.read")).toHaveLength(3);
  });

  it("koe's AI bot reads what was in each photo, never a full ID number", async () => {
    const turns = await asSystem(() => transcriptOf(dbOf(k.ctx), conv));
    const photos = turns.filter((t) => t.role === "user").map((t) => t.content);
    expect(photos).toEqual([
      "[image: cedula sent, but it could not be read (attempt 1 of 2)]",
      "[image: cedula sent, but it could not be read after 2 attempts]",
      "[image: cedula received and read (numero: ••••••4567; nombre: ANA PEREZ)]",
    ]);
    expect(JSON.stringify(turns)).not.toContain("8-123-4567");
  });

  it("a summary names only a file of its own conversation", async () => {
    const [{ id: mediaId }] = await k.rows<any>("SELECT id FROM koe_media ORDER BY created_at LIMIT 1");
    // Another conversation of the same contact (as a new channel would open), and a payload that points at the first one's file.
    await k.rows("INSERT INTO koe_conversations (id, channel_id, identity_id, contact_id, state) SELECT 'conv-other', channel_id, identity_id, contact_id, 'resolved' FROM koe_conversations WHERE id = $1", [conv]);
    await processDocumentReply(k.ctx, { id: "j", name: "answer", payload: { jobId: "y".repeat(32), conversationId: "conv-other", mediaId, summary: "forged" } } as never);
    expect((await k.rows<any>("SELECT summary FROM koe_media WHERE id = $1", [mediaId]))[0].summary).not.toBe("forged");
  });
});
