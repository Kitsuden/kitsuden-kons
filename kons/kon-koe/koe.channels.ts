/**
 * Channel credentials: sealed at rest, opened for one call
 * ============================================================================
 *
 * Access tokens and app secrets are sealed with the core's `ctx.secrets` (AES-GCM, bound to this kon,
 * every opening recorded) and kept in `koe_channels.access_token` / `app_secret`. A host without
 * `ctx.secrets` cannot store them: connecting a Meta channel answers 409 instead of keeping a readable
 * token. They are opened as late as possible and never returned by an operation.
 */

import { AppError, asSystem } from "@kitsuden/kon-sdk";
import type { KonContext, SealedSecret } from "@kitsuden/shared";
import { and, eq } from "drizzle-orm";

import { DEFAULT_GRAPH_VERSION } from "./channels/graph";
import type { ChannelAuth } from "./channels/types";
import { emit, KON_ID, type Db } from "./koe.common";
import type { ChannelState } from "./koe.extensions";
import { koeChannels, type Channel, type ChannelKind } from "./koe.schema";

export function seal(ctx: KonContext, value: string): SealedSecret {
  if (!ctx.secrets) throw AppError.conflict("This installation cannot store credentials (no secrets key): set KITSUDEN_SECRETS_KEY");
  return ctx.secrets.seal(KON_ID, value);
}

async function open(ctx: KonContext, sealed: unknown, purpose: string, channelId: string): Promise<string> {
  if (!ctx.secrets) throw new Error("This installation cannot open credentials (no secrets key)");
  if (!sealed) throw new Error("The channel has no credential stored");
  return ctx.secrets.open(KON_ID, sealed as SealedSecret, { purpose, subject: `channel:${channelId}` });
}

/**
 * What an adapter needs for one call. Web chat needs nothing; a registered channel gets its token only
 * when it stored one. A Meta channel without a token fails here, before any call.
 */
export async function authOf(ctx: KonContext, channel: Channel, purpose: string): Promise<ChannelAuth> {
  const needsToken = channel.kind === "whatsapp" || channel.kind === "messenger" || channel.kind === "instagram";
  return {
    externalId: channel.externalId,
    accountId: channel.accountId,
    accessToken: needsToken || channel.accessToken ? await open(ctx, channel.accessToken, purpose, channel.id) : "",
    graphVersion: channel.settings?.graphVersion ?? DEFAULT_GRAPH_VERSION,
  };
}

export async function appSecretOf(ctx: KonContext, channel: Channel): Promise<string | null> {
  if (!channel.appSecret) return null;
  return open(ctx, channel.appSecret, "verify-webhook", channel.id);
}

export async function channelBy(db: Db, kind: ChannelKind, externalId: string): Promise<Channel | undefined> {
  const [row] = (await asSystem(() =>
    db.select().from(koeChannels).where(and(eq(koeChannels.kind, kind), eq(koeChannels.externalId, externalId))).limit(1)
  )) as Channel[];
  return row;
}

export async function channelById(db: Db, id: string): Promise<Channel | undefined> {
  const [row] = (await asSystem(() => db.select().from(koeChannels).where(eq(koeChannels.id, id)).limit(1))) as Channel[];
  return row;
}

/**
 * A registered channel's kon reports its state. A disabled channel stays disabled (a person chose that);
 * going from anything else into error announces `koe:channel.broken` once.
 */
export async function setChannelState(ctx: KonContext, db: Db, kind: ChannelKind, externalId: string, state: ChannelState): Promise<boolean> {
  return asSystem(async () => {
    const channel = await channelBy(db, kind, externalId);
    if (!channel) return false;
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (channel.status !== "disabled") set.status = state.status;
    set.statusDetail = state.status === "error" ? (state.detail ?? "Not connected").slice(0, 500) : null;
    if (state.display !== undefined) set.display = state.display ? state.display.slice(0, 200) : null;
    await db.update(koeChannels).set(set).where(eq(koeChannels.id, channel.id));
    if (state.status === "error" && channel.status === "active") emit(ctx, "channel.broken", { channelId: channel.id, kind, code: "disconnected" });
    return true;
  });
}

/** Without credentials, for anything that leaves the API. */
export function publicChannel(c: Channel) {
  const { accessToken, appSecret, ...rest } = c;
  return { ...rest, hasAccessToken: !!accessToken, hasAppSecret: !!appSecret };
}
