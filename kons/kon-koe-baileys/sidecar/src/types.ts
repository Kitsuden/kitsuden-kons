/**
 * What the session manager needs from a WhatsApp Web client, so the real one (baileys.ts) and the tests'
 * fake speak the same contract.
 */

export type SessionStatus = "new" | "qr" | "connecting" | "open" | "logged_out" | "closed";

/** One message a contact sent, already in the shape kon-koe-baileys parses. */
export interface InboundEvent {
  type: "message";
  id: string;
  /** Digits of the phone number, or `<digits>@lid` when WhatsApp hides it. */
  from: string;
  name?: string;
  timestamp: number;
  kind: "text" | "image" | "audio" | "voice" | "video" | "document" | "sticker" | "location" | "contacts" | "reaction" | "unsupported";
  body?: string;
  media?: { ref: string; kind: string; mime?: string; filename?: string; animated?: boolean };
  replyTo?: string;
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  reactionTo?: string;
  emoji?: string;
}

export interface StatusEvent {
  type: "status";
  id: string;
  status: "sent" | "delivered" | "read" | "failed";
  timestamp: number;
  error?: string;
}

export interface ConnectionEvent {
  type: "connection";
  status: SessionStatus;
  phone?: string | null;
  name?: string | null;
  /** The session cannot come back by itself (banned, replaced by another client). */
  fatal?: boolean;
  detail?: string;
}

export type SidecarEvent = InboundEvent | StatusEvent | ConnectionEvent;

/** One outbound message, as kon-koe-baileys sends it. */
export interface Outbound {
  to: string;
  kind: string;
  body?: string;
  media?: { url: string; mime?: string; filename?: string; caption?: string };
  location?: { latitude: number; longitude: number; name?: string; address?: string };
  reaction?: { messageExternalId: string; emoji: string };
  replyTo?: string;
}

export interface CloseReason {
  /** The phone unlinked this device, or the keys are no longer valid: pair again. */
  loggedOut: boolean;
  /** It will not come back by reconnecting (banned, replaced): stop. */
  fatal: boolean;
  detail: string;
}

export interface ClientHandlers {
  onQr(qr: string): void;
  onOpen(me: { phone: string | null; name: string | null }): void;
  onClose(reason: CloseReason): void;
  onEvents(events: Array<InboundEvent | StatusEvent>): void;
}

export interface WaClient {
  send(message: Outbound): Promise<string>;
  read(to: string, ids: string[]): Promise<void>;
  typing(to: string, on: boolean): Promise<void>;
  pairingCode(phone: string): Promise<string>;
  logout(): Promise<void>;
  close(): void;
}

/** Where a client keeps the files contacts send until koe downloads them. */
export interface MediaStore {
  put(session: string, bytes: Buffer, mime: string): Promise<string>;
}

export type Connect = (session: string, dir: string, handlers: ClientHandlers, media: MediaStore) => Promise<WaClient>;

/** A refusal with the HTTP status the server answers. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
  }
}
