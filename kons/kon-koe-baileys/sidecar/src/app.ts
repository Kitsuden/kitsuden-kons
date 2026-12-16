/**
 * The sidecar's HTTP API (node:http, no framework): what kon-koe-baileys calls
 * ============================================================================
 *
 * Every route but /health/live needs `Authorization: Bearer <KOE_BAILEYS_TOKEN>`. The sidecar must not be
 * reachable from the internet: run it on the API's private network.
 */

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { DiskMedia } from "./media.js";
import { SESSION_RE, type Sessions } from "./sessions.js";
import { HttpError, type Outbound } from "./types.js";

export const VERSION = "0.1.0";
const MAX_BODY = 256 * 1024;

const SENDABLE = new Set(["text", "image", "audio", "voice", "video", "document", "sticker", "location", "reaction"]);

function authorized(req: IncomingMessage, token: string): boolean {
  const given = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid json");
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

/** What an outbound message must look like before it reaches WhatsApp. */
export function outboundOf(b: Record<string, unknown>): Outbound {
  const to = typeof b.to === "string" ? b.to : "";
  if (!/^\d{6,20}$/.test(to) && !/^\d{6,20}@lid$/.test(to)) throw new HttpError(400, "`to` must be a phone number in digits or a WhatsApp LID");
  const kind = typeof b.kind === "string" ? b.kind : "";
  if (!SENDABLE.has(kind)) throw new HttpError(422, `whatsapp-web cannot send ${kind || "that"} messages`, "unsupported");
  const media = b.media as Outbound["media"] | undefined;
  if (["image", "audio", "voice", "video", "document", "sticker"].includes(kind)) {
    if (!media || typeof media.url !== "string" || !/^https?:\/\//.test(media.url)) throw new HttpError(400, "a media message needs media.url");
  }
  if (kind === "text" && (typeof b.body !== "string" || !b.body)) throw new HttpError(400, "a text message needs a body");
  if (kind === "location" && !(b.location && typeof (b.location as { latitude?: unknown }).latitude === "number")) throw new HttpError(400, "a location needs latitude and longitude");
  if (kind === "reaction" && !(b.reaction && typeof (b.reaction as { messageExternalId?: unknown }).messageExternalId === "string")) throw new HttpError(400, "a reaction needs reaction.messageExternalId");
  return {
    to,
    kind,
    body: typeof b.body === "string" ? b.body.slice(0, 65_536) : undefined,
    media,
    location: b.location as Outbound["location"],
    reaction: b.reaction as Outbound["reaction"],
    replyTo: typeof b.replyTo === "string" ? b.replyTo : undefined,
  };
}

export function createHandler(opts: { token: string; sessions: Sessions; media: DiskMedia }) {
  const { sessions, media, token } = opts;
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://sidecar");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (req.method === "GET" && url.pathname === "/health/live") return json(res, 200, { ok: true });
      if (!authorized(req, token)) return json(res, 401, { error: "unauthorized" });
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, sessions: sessions.size, version: VERSION });

      if (parts[0] !== "sessions" || !parts[1]) throw new HttpError(404, "not found");
      const id = parts[1];
      if (!SESSION_RE.test(id)) throw new HttpError(400, "invalid session id");
      const action = parts[2];
      if (req.method === "GET" && !action) return json(res, 200, sessions.view(id));
      if (req.method === "GET" && action === "media" && parts[3]) {
        const file = await media.get(id, parts[3]);
        res.writeHead(200, { "content-type": file.mime, "content-length": String(file.bytes.length) });
        return res.end(file.bytes);
      }
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      const body = await bodyOf(req);
      switch (action) {
        case "start":
          return json(res, 200, await sessions.start(id));
        case "pairing-code": {
          const phone = typeof body.phone === "string" ? body.phone.replace(/[^\d]/g, "") : "";
          return json(res, 200, { code: await sessions.pairingCode(id, phone) });
        }
        case "logout":
          await sessions.logout(id);
          return json(res, 200, { ok: true });
        case "messages":
          return json(res, 200, { id: await sessions.send(id, outboundOf(body)) });
        case "read": {
          const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string").slice(0, 100) : [];
          await sessions.read(id, String(body.to ?? ""), ids);
          return json(res, 200, { ok: true });
        }
        case "typing":
          await sessions.typing(id, String(body.to ?? ""));
          return json(res, 200, { ok: true });
        default:
          throw new HttpError(404, "not found");
      }
    } catch (err) {
      if (err instanceof HttpError) return json(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
      console.error(err);
      return json(res, 502, { error: err instanceof Error ? err.message : String(err) });
    }
  };
}
