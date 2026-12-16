/**
 * kon-koe-baileys's operations registry
 * ============================================================================
 *
 * The same router-shaped registry koe uses (`app.get(path, declaration, handler)`): the declaration gives
 * the validation, the OpenAPI, the MCP tool and the fine scope `kon:koe-baileys:<id>`. A copy, not an
 * import: koe's registry is internal to koe, and this kon only imports what koe's index.ts exports.
 */

import { defineOperation, type AnyOperation } from "@kitsuden/kon-sdk";
import type { KonContext, KonOperation, OperationContext, ValidatedInput } from "@kitsuden/shared";
import type { Context } from "hono";
import { z } from "@kitsuden/kon-sdk/zod";

export type Declaration = Omit<KonOperation, "method" | "route" | "handle">;

export type Handler = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the variables are set by the host
  c: Context<any, any>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each operation brings its own schemas
  input: ValidatedInput<any, any, any>,
  h: OperationContext
) => unknown;

export function registry() {
  const ops: AnyOperation[] = [];
  const add =
    (method: KonOperation["method"]) =>
    (route: string, declaration: Declaration, handle: Handler): void => {
      ops.push(defineOperation({ ...declaration, method, route, handle: (input, h) => handle(h.c, input, h) }));
    };
  return { ops, get: add("GET"), post: add("POST"), put: add("PUT"), patch: add("PATCH"), delete: add("DELETE") };
}

export type Registry = ReturnType<typeof registry>;

/** A module's contribution: it adds its operations to the registry. */
export type OperationsModule = (app: Registry, ctx: KonContext) => void;

export const Output = z.object({}).passthrough();
export const ParamSession = z.object({ session: z.string().regex(/^[a-z0-9][a-z0-9-]{1,99}$/).describe("The koe channel's external id") });
