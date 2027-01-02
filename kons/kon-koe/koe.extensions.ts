/**
 * koe's public extension API
 * ============================================================================
 *
 * How another package adds to koe without koe knowing it exists. koe never imports an extension; an
 * extension imports this module and registers itself (the koe Enterprise edition does so: audit log,
 * retention, contact rules). Without any extension registered, koe behaves exactly as it does alone.
 *
 * It also takes channels: `registerKoeChannel` adds a channel kind (below, after the hooks).
 *
 * Two hooks, both awaited, both inside the request or job transaction that triggered them:
 *
 *   beforeSend  asked by send() and again by the delivery job. Return a sentence to refuse the message
 *               (send() answers 409 with `details.koe: "POLICY"`; delivery marks it failed), or null.
 *               A hook that throws refuses too: a policy that cannot be checked does not let a message out.
 *   onAccess    told when someone reads or changes a conversation or a contact. If it throws, the request
 *               fails: an audit trail that cannot be written must not be skipped silently.
 *
 * Keep hooks fast: they run on the inbox's hottest paths.
 */

import type { KonContext } from "@kitsuden/shared";

import type { ChannelAdapter } from "./channels/types";
import type { Db } from "./koe.common";
import type { AuthorKind, Channel, Contact, Conversation } from "./koe.schema";
import type { WindowPolicy } from "./koe.window";

export interface SendCheck {
  ctx: KonContext;
  db: Db;
  /** `send`: before the message is stored. `deliver`: right before it goes to the channel. */
  stage: "send" | "deliver";
  conversation: Conversation;
  channel: Channel;
  contact: Contact | null;
  message: {
    kind: string;
    authorKind: AuthorKind;
    authorId: string | null;
    /** For templates: marketing, utility or authentication. */
    templateCategory: string | null;
    body: string | null;
  };
  now: Date;
}

export type AccessKind = "view" | "messages" | "send" | "state" | "note" | "contact-view" | "contact-update" | "export";

export interface AccessEvent {
  ctx: KonContext;
  db: Db;
  kind: AccessKind;
  conversationId: string | null;
  contactId: string | null;
  actor: { kind: string; id: string | null };
  detail?: Record<string, unknown>;
}

export interface KoeExtension {
  /** Unique: registering the same name again replaces it. */
  name: string;
  beforeSend?(check: SendCheck): string | null | Promise<string | null>;
  onAccess?(event: AccessEvent): void | Promise<void>;
}

/**
 * The registry lives on `globalThis` under a registered symbol, not in this module. A host can end up with
 * two copies of koe (one it mounted, one an extension's `import` resolved to): with a per-module map the
 * extension would register into the copy nobody runs and silently do nothing. Every copy of this module,
 * whatever version, shares the one map. `registryId()` lets an extension check it reached it.
 */
const KEY = Symbol.for("kitsuden.kon-koe.extensions.v1");
type Registry = { map: Map<string, KoeExtension>; id: string };
const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
const registry: Registry = (holder[KEY] ??= { map: new Map<string, KoeExtension>(), id: Math.random().toString(36).slice(2) });
const registered = registry.map;

/** The shared registry's id: the same in every copy of koe loaded in this process. */
export function registryId(): string {
  return registry.id;
}

/** Adds (or replaces) an extension. Returns a function that removes it. */
export function registerKoeExtension(extension: KoeExtension): () => void {
  if (!extension?.name) throw new TypeError("A koe extension needs a name");
  registered.set(extension.name, extension);
  return () => {
    if (registered.get(extension.name) === extension) registered.delete(extension.name);
  };
}

export function koeExtensions(): readonly KoeExtension[] {
  return [...registered.values()];
}

/** The first refusal any extension gives, or null. */
export async function checkSend(check: SendCheck): Promise<string | null> {
  for (const ext of registered.values()) {
    if (!ext.beforeSend) continue;
    try {
      const reason = await ext.beforeSend(check);
      if (reason) return reason;
    } catch (err) {
      return `${ext.name} could not check this message (${err instanceof Error ? err.message : "error"})`;
    }
  }
  return null;
}

export async function reportAccess(event: AccessEvent): Promise<void> {
  for (const ext of registered.values()) if (ext.onAccess) await ext.onAccess(event);
}

// ── Channels from other kons ────────────────────────────────────────────────
//
// A kon can add a channel kind koe does not ship (kon-koe-baileys adds `whatsapp-web`). It registers an
// adapter (channels/types.ts: parse a body into normalized events, send one message) and what koe must
// enforce on it. Everything else stays koe's: contacts, conversations, the state machine, send() and its
// checks, the delivery queue, the inbox. A channel kind whose kon is not loaded keeps its rows; its
// messages fail with a clear reason and nothing is sent.

/** What koe enforces on a registered channel kind. */
export interface KoeChannelDefinition {
  /** `^[a-z][a-z0-9-]{1,39}$`, not one of koe's own (`whatsapp`, `messenger`, `instagram`, `webchat`). */
  kind: string;
  /** Shown in the admin view and the inbox ("WhatsApp (QR)"). */
  label: string;
  /** The kon that registered it, for messages ("install kon-koe-baileys"). */
  kon: string;
  adapter: ChannelAdapter;
  /**
   * When the business may write. `null`: no window, anyone may write at any time. The usual setting for
   * a channel with ban risk is a short `serviceMs` for automated authors (bots, rules) and a longer
   * `humanAgentMs` for people.
   */
  window: WindowPolicy | null;
  /**
   * How a contact's external id joins contacts across channels. `phone`: it is a phone number in E.164
   * digits (the same person on WhatsApp Cloud API is the same contact). `opaque`: never joined.
   */
  identity: "phone" | "opaque";
  /** Whether connecting the channel needs a token (stored sealed). Default false. */
  requiresToken?: boolean;
  /** At most this many messages per second, whatever the channel's settings say. Default 20. */
  maxRatePerSecond?: number;
  // Not here, on purpose: campaigns and writing first to a contact. Both send approved WhatsApp
  // templates, which only the Cloud API has, so a registered channel never does either.
  /** `check-channel` asks this (the session is up, the number is paired). Without it the check says ok. */
  check?(ctx: KonContext, channel: Channel): Promise<{ ok: boolean; info?: Record<string, unknown>; error?: string }>;
  /**
   * Told once the channel's row is deleted (log the session out), from a koe queue job: it runs only if the
   * delete committed, at least once, and is retried when it throws. Make it idempotent.
   */
  onDisconnect?(ctx: KonContext, channel: Pick<Channel, "id" | "kind" | "externalId">): Promise<void>;
}

type Ingest = (ctx: KonContext, kind: string, dedupeKey: string, payload: unknown) => Promise<boolean>;
/** What a channel's kon knows about it (the phone paired, the session dropped). */
export interface ChannelState {
  status: "active" | "error";
  /** Why it is in error ("Logged out from the phone"). */
  detail?: string | null;
  /** What to show as the account ("+507 6000-1111"). */
  display?: string | null;
}
type ReportState = (ctx: KonContext, kind: string, externalId: string, state: ChannelState) => Promise<boolean>;
type ChannelRegistry = { channels?: Map<string, KoeChannelDefinition>; ingest?: Ingest; reportState?: ReportState };
const channelRegistry = registry as Registry & ChannelRegistry;
const channels: Map<string, KoeChannelDefinition> = (channelRegistry.channels ??= new Map());

const KIND_RE = /^[a-z][a-z0-9-]{1,39}$/;
const RESERVED_KINDS = new Set(["whatsapp", "messenger", "instagram", "webchat", "meta"]);

/** Adds (or replaces) a channel kind. Returns a function that removes it. */
export function registerKoeChannel(definition: KoeChannelDefinition): () => void {
  const kind = definition?.kind;
  if (!kind || !KIND_RE.test(kind)) throw new TypeError(`A koe channel kind must match ${KIND_RE}: got ${JSON.stringify(kind)}`);
  if (RESERVED_KINDS.has(kind)) throw new TypeError(`"${kind}" is one of koe's own channels`);
  if (!definition.adapter || definition.adapter.kind !== kind) throw new TypeError(`The adapter of "${kind}" must have kind "${kind}"`);
  if (definition.identity !== "phone" && definition.identity !== "opaque") throw new TypeError(`"${kind}" needs identity "phone" or "opaque"`);
  channels.set(kind, definition);
  return () => {
    if (channels.get(kind) === definition) channels.delete(kind);
  };
}

/** The definition of a registered channel kind, or undefined (a built-in kind, or a kon not loaded). */
export function channelDefinition(kind: string): KoeChannelDefinition | undefined {
  return channels.get(kind);
}

export function registeredChannels(): readonly KoeChannelDefinition[] {
  return [...channels.values()];
}

/** koe sets these when it loads: how a body from a registered channel gets in, and how its state does. */
export function setChannelIngest(ingest: Ingest, reportState?: ReportState): void {
  channelRegistry.ingest = ingest;
  if (reportState) channelRegistry.reportState = reportState;
}

/**
 * Tells koe a registered channel's state: `active` (paired, connected) or `error` with why. koe keeps it on
 * the channel, shows it in the admin view, and announces `koe:channel.broken` when it goes into error.
 * Answers false when koe has no channel of that kind and external id.
 */
export async function reportChannelState(ctx: KonContext, kind: string, externalId: string, state: ChannelState): Promise<boolean> {
  if (!channels.has(kind)) throw new Error(`koe has no channel "${kind}": register it first`);
  if (!channelRegistry.reportState) throw new Error("kon-koe is not loaded in this process");
  return channelRegistry.reportState(ctx, kind, externalId, state);
}

/**
 * Hands koe a body from a registered channel: koe stores it once (`dedupeKey`, unique per kind: a resent
 * body is a no-op and answers false) and queues it, as it does a Meta webhook. The job parses it with the
 * kind's adapter and keeps only the events that name this kind. The caller has checked who sent it.
 */
export async function receiveChannelEvents(ctx: KonContext, kind: string, dedupeKey: string, payload: unknown): Promise<boolean> {
  if (!channels.has(kind)) throw new Error(`koe has no channel "${kind}": register it first`);
  if (!channelRegistry.ingest) throw new Error("kon-koe is not loaded in this process");
  return channelRegistry.ingest(ctx, kind, dedupeKey, payload);
}

/**
 * An error a channel adapter throws to say what delivery should do with it. Checked by its fields, not by
 * `instanceof`: an extension may load another copy of this module.
 */
export class KoeChannelError extends Error {
  readonly koeChannelError = true;
  constructor(
    message: string,
    readonly code: string,
    /** Try again later (the session is reconnecting, a timeout). */
    readonly retryable = false,
    /** The channel's credentials or session are gone: mark the channel broken. */
    readonly authBroken = false
  ) {
    super(message);
    this.name = "KoeChannelError";
  }
}

export function asChannelError(err: unknown): { message: string; code: string; retryable: boolean; authBroken: boolean } | null {
  const e = err as { koeChannelError?: unknown; message?: unknown; code?: unknown; retryable?: unknown; authBroken?: unknown } | null;
  if (!e || e.koeChannelError !== true) return null;
  return { message: String(e.message ?? "channel error"), code: typeof e.code === "string" ? e.code : "channel_error", retryable: e.retryable === true, authBroken: e.authBroken === true };
}
