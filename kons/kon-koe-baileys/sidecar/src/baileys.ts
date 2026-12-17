/**
 * The real client: one Baileys socket per session
 * ============================================================================
 *
 * Baileys is an unofficial WhatsApp Web client. What this file relies on was read from Baileys 7.2's type
 * declarations; WhatsApp changes underneath it, so the first real pairing of each release is the check.
 *
 *   keys       useMultiFileAuthState(<data>/sessions/<id>): the device's identity. Losing it unlinks the
 *              number; leaking it lets someone else read and send as it. Keep the volume private.
 *   senders    v7 addresses many contacts by LID (`…@lid`). The phone number is taken from the key's PN
 *              form or Baileys' LID→PN map; when neither knows it, the LID itself is the sender and koe
 *              never joins it to another contact.
 *   left out   groups, status broadcasts, newsletters, and messages the business typed on the phone.
 */

import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getContentType,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  useMultiFileAuthState,
  type AnyMessageContent,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from "baileys";

import type { ClientHandlers, Connect, InboundEvent, MediaStore, Outbound, StatusEvent, WaClient } from "./types.js";
import { HttpError } from "./types.js";

/** Baileys logs through pino; this keeps it quiet unless BAILEYS_LOG is set. */
function logger(level: string) {
  const out = (lvl: string) => (obj: unknown, msg?: string) => {
    if (["error", "warn"].includes(lvl) || level === "debug") console.log(JSON.stringify({ level: lvl, msg, ...(typeof obj === "object" ? (obj as object) : { obj }) }));
  };
  const l = { level, child: () => l, trace: () => {}, debug: level === "debug" ? out("debug") : () => {}, info: () => {}, warn: out("warn"), error: out("error") };
  return l;
}

const digits = (jid: string) => jid.split("@")[0]!.split(":")[0]!;

export const jidOf = (to: string) => (to.includes("@") ? to : `${to.replace(/[^\d]/g, "")}@s.whatsapp.net`);

async function senderOf(sock: WASocket, key: WAMessageKey): Promise<string | null> {
  const jid = key.remoteJid;
  if (!jid || isJidGroup(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) return null;
  const pn = [jid, key.remoteJidAlt].find((j) => j?.endsWith("@s.whatsapp.net"));
  if (pn) return digits(pn);
  if (jid.endsWith("@lid")) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the repository's store is internal API
    const mapped = await ((sock as any).signalRepository?.lidMapping?.getPNForLID?.(jid) as Promise<string | null> | undefined)?.catch(() => null);
    if (mapped) return digits(mapped);
    return `${digits(jid)}@lid`;
  }
  return null;
}

/** The message inside ephemeral / view-once wrappers. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- proto messages are deeply optional
function unwrap(message: any): any {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const inner = m.ephemeralMessage?.message ?? m.viewOnceMessage?.message ?? m.viewOnceMessageV2?.message ?? m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

async function toEvent(sock: WASocket, msg: WAMessage, media: MediaStore, session: string, log: ReturnType<typeof logger>): Promise<InboundEvent | null> {
  if (!msg.key || msg.key.fromMe || !msg.key.id || !msg.message) return null;
  const from = await senderOf(sock, msg.key);
  if (!from) return null;
  const m = unwrap(msg.message);
  const type = getContentType(m);
  const ts = Number(msg.messageTimestamp ?? Date.now() / 1000);
  const base = { type: "message" as const, id: msg.key.id, from, name: msg.pushName ?? undefined, timestamp: ts };
  const content = type ? m[type] : undefined;
  const replyTo = content?.contextInfo?.stanzaId ?? undefined;

  const withMedia = async (kind: InboundEvent["kind"], mime: string | undefined, extra: Partial<InboundEvent> = {}): Promise<InboundEvent> => {
    try {
      const bytes = await downloadMediaMessage(msg, "buffer", {}, { logger: log as never, reuploadRequest: sock.updateMediaMessage });
      const ref = await media.put(session, bytes, mime ?? "application/octet-stream");
      return { ...base, kind, replyTo, ...extra, media: { ref, kind, mime, filename: extra.media?.filename, animated: extra.media?.animated } };
    } catch (err) {
      log.warn({ err: String(err) }, "media download failed");
      return { ...base, kind, replyTo, ...extra, body: extra.body ?? "[a file that could not be downloaded]" };
    }
  };

  switch (type) {
    case "conversation":
      return { ...base, kind: "text", body: m.conversation ?? "" };
    case "extendedTextMessage":
      return { ...base, kind: "text", body: content.text ?? "", replyTo };
    case "imageMessage":
      return withMedia("image", content.mimetype, { body: content.caption ?? undefined });
    case "videoMessage":
      return withMedia("video", content.mimetype, { body: content.caption ?? undefined });
    case "audioMessage":
      return withMedia(content.ptt ? "voice" : "audio", content.mimetype);
    case "documentMessage":
      return withMedia("document", content.mimetype, { body: content.caption ?? undefined, media: { ref: "", kind: "document", filename: content.fileName ?? undefined } });
    case "stickerMessage":
      return withMedia("sticker", content.mimetype ?? "image/webp", { media: { ref: "", kind: "sticker", animated: !!content.isAnimated } });
    case "locationMessage":
    case "liveLocationMessage":
      return {
        ...base,
        kind: "location",
        location: { latitude: Number(content.degreesLatitude), longitude: Number(content.degreesLongitude), name: content.name ?? undefined, address: content.address ?? undefined },
      };
    case "contactMessage":
    case "contactsArrayMessage":
      return { ...base, kind: "contacts", body: content.displayName ?? "Contact card" };
    case "reactionMessage":
      return { ...base, kind: "reaction", reactionTo: content.key?.id ?? undefined, emoji: content.text ?? "" };
    case "protocolMessage":
    case "senderKeyDistributionMessage":
    case undefined:
      return null;
    default:
      return { ...base, kind: "unsupported", body: `[${type} is not supported]` };
  }
}

const STATUS: Record<number, StatusEvent["status"] | undefined> = { 0: "failed", 2: "sent", 3: "delivered", 4: "read", 5: "read" };

function content(o: Outbound): AnyMessageContent {
  const url = o.media?.url;
  switch (o.kind) {
    case "text":
      return { text: o.body ?? "" };
    case "image":
      return { image: { url: url! }, caption: o.media?.caption ?? o.body, mimetype: o.media?.mime };
    case "video":
      return { video: { url: url! }, caption: o.media?.caption ?? o.body, mimetype: o.media?.mime };
    case "audio":
      return { audio: { url: url! }, mimetype: o.media?.mime };
    case "voice":
      return { audio: { url: url! }, mimetype: "audio/ogg; codecs=opus", ptt: true };
    case "document":
      return { document: { url: url! }, mimetype: o.media?.mime ?? "application/octet-stream", fileName: o.media?.filename ?? "file", caption: o.media?.caption ?? o.body };
    case "sticker":
      return { sticker: { url: url! } };
    case "location":
      return { location: { degreesLatitude: o.location!.latitude, degreesLongitude: o.location!.longitude, name: o.location!.name, address: o.location!.address } };
    case "reaction":
      return { react: { text: o.reaction!.emoji, key: { remoteJid: jidOf(o.to), id: o.reaction!.messageExternalId, fromMe: false } } };
    default:
      throw new HttpError(422, `whatsapp-web cannot send ${o.kind} messages`, "unsupported");
  }
}

export const connectBaileys: Connect = async (session: string, dir: string, handlers: ClientHandlers, media: MediaStore): Promise<WaClient> => {
  const log = logger(process.env.BAILEYS_LOG ?? "warn");
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    browser: Browsers.ubuntu("koe"),
    logger: log as never,
    markOnlineOnConnect: false,
    // The initial history sync carries the LID→phone mappings Baileys needs (it warns when it is turned
    // off); only full history is skipped, and history messages are never forwarded (only "notify" is).
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("connection.update", (u) => {
    if (u.qr) handlers.onQr(u.qr);
    if (u.connection === "open") {
      const me = sock.user;
      handlers.onOpen({ phone: me?.id ? digits(me.id) : null, name: me?.name ?? me?.notify ?? null });
    }
    if (u.connection === "close") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Boom error carries output.statusCode
      const code = (u.lastDisconnect?.error as any)?.output?.statusCode as number | undefined;
      const detail = u.lastDisconnect?.error?.message ?? `closed (${code ?? "no code"})`;
      handlers.onClose({
        loggedOut: code === DisconnectReason.loggedOut,
        fatal: code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch,
        detail: code === DisconnectReason.forbidden ? "WhatsApp refused this number (403): it may be banned" : code === DisconnectReason.connectionReplaced ? "Another client opened this session" : detail,
      });
    }
  });
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    const events: InboundEvent[] = [];
    for (const msg of messages) {
      const e = await toEvent(sock, msg, media, session, log).catch((err) => {
        log.error({ err: String(err) }, "could not read a message");
        return null;
      });
      if (e) events.push(e);
    }
    if (events.length) handlers.onEvents(events);
  });
  sock.ev.on("messages.update", (updates) => {
    const events: StatusEvent[] = [];
    for (const u of updates) {
      const status = typeof u.update?.status === "number" ? STATUS[u.update.status] : undefined;
      if (!u.key?.fromMe || !u.key.id || !status) continue;
      events.push({ type: "status", id: u.key.id, status, timestamp: Math.floor(Date.now() / 1000) });
    }
    if (events.length) handlers.onEvents(events);
  });

  return {
    async send(o) {
      const sent = await sock.sendMessage(jidOf(o.to), content(o));
      if (!sent?.key?.id) throw new HttpError(502, "WhatsApp did not acknowledge the message");
      return sent.key.id;
    },
    async read(to, ids) {
      await sock.readMessages(ids.map((id) => ({ remoteJid: jidOf(to), id, fromMe: false })));
    },
    async typing(to, on) {
      await sock.sendPresenceUpdate(on ? "composing" : "paused", jidOf(to));
    },
    async pairingCode(phone) {
      return sock.requestPairingCode(phone.replace(/[^\d]/g, ""));
    },
    async logout() {
      await sock.logout();
    },
    close() {
      sock.end(undefined);
    },
  };
};
