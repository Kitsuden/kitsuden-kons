/**
 * The `whatsapp-web` channel: what koe calls to read and send through a paired number
 * ============================================================================
 *
 * koe's adapter contract (kon-koe channels/types.ts): `parse` turns a body from the sidecar into koe's
 * normalized events, `send` hands one message to the sidecar. Contacts, conversations, the window, consent,
 * bot silence and the delivery queue stay koe's.
 *
 * The sidecar's body, as this kon stored it through `receiveChannelEvents`:
 *
 *   { "session": "<koe channel external id>", "events": [
 *       { "type": "message", "id": "3EB0…", "from": "50760001111", "timestamp": 1765700000, "kind": "text",
 *         "body": "hola", "name": "Ana", "replyTo": "3EB0…", "media": { "ref": "…", "kind": "image", "mime": "image/jpeg" } },
 *       { "type": "status", "id": "3EB0…", "status": "delivered", "timestamp": 1765700000 } ] }
 *
 * Every event names the session it came from: one paired number never speaks for another.
 */

import type { ChannelAdapter, InboundKind, NormalizedEvent, OutboundMessage } from "@kitsuden/kon-koe";

import { sessionPath, sidecar } from "./baileys.sidecar";

export const KIND = "whatsapp-web";

const INBOUND_KINDS = new Set<InboundKind>(["text", "image", "audio", "voice", "video", "document", "sticker", "location", "contacts", "reaction"]);
const MEDIA_KINDS = new Set(["image", "audio", "voice", "video", "document", "sticker"]);
const STATUSES = new Set(["sent", "delivered", "read", "failed"]);

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
/**
 * Who wrote: a phone number in digits, or WhatsApp's opaque `<digits>@lid` when the sidecar could not learn
 * the number behind it. koe joins contacts only on digits, so a LID never lands on someone else's contact.
 */
const senderOf = (v: unknown): string | undefined => {
  const s = str(v);
  if (!s) return undefined;
  if (/^\d{6,20}@lid$/.test(s)) return s;
  const digits = s.replace(/[^\d]/g, "");
  return /^\d{6,20}$/.test(digits) && !s.includes("@") ? digits : undefined;
};
const dateOf = (v: unknown): Date => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return new Date();
  return new Date(n < 1e12 ? n * 1000 : n);
};

export function parse(body: unknown): NormalizedEvent[] {
  const b = body as { session?: unknown; events?: unknown } | null;
  const session = str(b?.session);
  if (!session || !Array.isArray(b?.events)) return [];
  const out: NormalizedEvent[] = [];
  for (const raw of b.events as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== "object") continue;
    const id = str(raw.id);
    if (!id) continue;
    if (raw.type === "message") {
      const from = senderOf(raw.from);
      const kind = (INBOUND_KINDS.has(raw.kind as InboundKind) ? raw.kind : "unsupported") as InboundKind;
      if (!from) continue;
      const m = raw.media as Record<string, unknown> | undefined;
      const media =
        m && str(m.ref) && MEDIA_KINDS.has(String(m.kind))
          ? { ref: str(m.ref)!, kind: m.kind as "image", mime: str(m.mime), filename: str(m.filename), animated: m.animated === true }
          : undefined;
      out.push({
        type: "message",
        channelKind: KIND,
        channelExternalId: session,
        contactExternalId: from,
        profile: { name: str(raw.name), phone: from.includes("@") ? undefined : from },
        externalMessageId: id,
        timestamp: dateOf(raw.timestamp),
        kind,
        body: str(raw.body)?.slice(0, 65_536),
        media,
        replyToExternalId: str(raw.replyTo),
        payload:
          kind === "location" && raw.location && typeof raw.location === "object"
            ? (raw.location as Record<string, unknown>)
            : kind === "reaction"
              ? { messageExternalId: str(raw.reactionTo) ?? "", emoji: str(raw.emoji) ?? "" }
              : undefined,
      });
    } else if (raw.type === "status" && STATUSES.has(String(raw.status))) {
      out.push({
        type: "status",
        channelKind: KIND,
        channelExternalId: session,
        externalMessageId: id,
        status: raw.status as "sent",
        timestamp: dateOf(raw.timestamp),
        error: raw.status === "failed" ? { code: str(raw.errorCode) ?? "failed", message: str(raw.error) ?? "WhatsApp did not take the message" } : undefined,
      });
    }
  }
  return out;
}

/** What the sidecar sends: koe's outbound message, with media as a link it downloads. */
export function toSidecar(message: OutboundMessage) {
  return {
    to: message.to,
    kind: message.kind,
    body: message.body,
    media: message.media?.link ? { url: message.media.link, mime: message.media.mime, filename: message.media.filename, caption: message.media.caption } : undefined,
    location: message.location,
    reaction: message.reaction,
    replyTo: message.replyToExternalId,
  };
}

export const adapter: ChannelAdapter = {
  kind: KIND,
  capabilities: {
    kinds: ["text", "image", "audio", "voice", "video", "document", "sticker", "location", "reaction"],
    // What WhatsApp itself takes (verify before relying on it); the sidecar refuses past it.
    maxBytes: { image: 16_000_000, audio: 16_000_000, voice: 16_000_000, video: 64_000_000, document: 100_000_000, sticker: 1_000_000 },
    templates: false,
    // Buttons and lists are not delivered reliably outside the Cloud API: flows send numbered text.
    interactive: false,
    readReceipts: true,
    typing: true,
  },
  parse,
  async send(auth, message) {
    if (message.kind === "template" || message.kind === "interactive") throw new Error(`${KIND} cannot send ${message.kind} messages`);
    const res = await sidecar<{ id?: string }>("POST", `${sessionPath(auth.externalId)}/messages`, toSidecar(message));
    if (!res.id) throw new Error("The sidecar sent the message but gave no id");
    return { externalId: res.id };
  },
  async fetchMedia(auth, media) {
    const bytes = await sidecar<Buffer>("GET", `${sessionPath(auth.externalId)}/media/${encodeURIComponent(media.ref)}`, undefined, true);
    return { bytes, mime: media.mime ?? "application/octet-stream" };
  },
  async markRead(auth, contactExternalId, messageExternalId) {
    await sidecar("POST", `${sessionPath(auth.externalId)}/read`, { to: contactExternalId, ids: [messageExternalId] });
  },
  async typing(auth, contactExternalId) {
    await sidecar("POST", `${sessionPath(auth.externalId)}/typing`, { to: contactExternalId });
  },
};
