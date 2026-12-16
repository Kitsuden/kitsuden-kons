/**
 * The adapter of each channel kind: koe's own four, then those other kons registered
 * (`registerKoeChannel`, koe.extensions.ts).
 */

import { PermanentError } from "@kitsuden/kon-sdk";

import { channelDefinition } from "../koe.extensions";
import { isBuiltinChannelKind, type BuiltinChannelKind, type ChannelKind } from "../koe.schema";
import { instagram } from "./instagram";
import { messenger } from "./messenger";
import type { ChannelAdapter } from "./types";
import { webchat } from "./webchat";
import { whatsapp } from "./whatsapp";

export const adapters: Record<BuiltinChannelKind, ChannelAdapter> = { whatsapp, messenger, instagram, webchat };

/**
 * A kind whose kon is not loaded (it was removed, or the API started without it): it carries nothing, so
 * send() refuses with UNSUPPORTED and a queued message fails with the reason instead of crashing the job.
 */
function missing(kind: string): ChannelAdapter {
  return {
    kind,
    capabilities: { kinds: [], maxBytes: {}, templates: false, interactive: false, readReceipts: false, typing: false },
    parse: () => [],
    send: async () => {
      throw new PermanentError(`The "${kind}" channel is not available: the kon that provides it is not loaded`);
    },
  };
}

export function adapterOf(kind: ChannelKind): ChannelAdapter {
  if (isBuiltinChannelKind(kind)) return adapters[kind];
  return channelDefinition(kind)?.adapter ?? missing(kind);
}

/** A kind koe can use now: its own, or one a loaded kon registered. */
export function isKnownChannelKind(kind: string): boolean {
  return isBuiltinChannelKind(kind) || !!channelDefinition(kind);
}

export * from "./types";
