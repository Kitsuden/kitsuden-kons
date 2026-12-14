/**
 * kon-vlkr routes (/api/vlkr) as kon SDK operations
 * ============================================================================
 *
 * `/documents`, `/summary` and `/health` are declared OPERATIONS (with their OpenAPI, MCP tool and
 * fine scope `kon:vlkr:<id>`). The `/v1/*` and `/studio/*` proxy is NOT an operation: it forwards
 * any allowed vlkr route (multipart uploads, the SSE flow of `/v1/events`, Studio's static files),
 * and that does not fit a declared contract. It is a legacy route (`legacyRoutes` of `defineKonSdk`).
 */

import { defineOperation, type AnyOperation } from "@kitsuden/kon-sdk";
import type { OperationContext, ValidatedInput, KonOperation } from "@kitsuden/shared";
import type { Context } from "hono";

export const KON_ID = "kon-vlkr";

/** What is declared for an operation: everything except method, path and handler. */
export type Declaration = Omit<KonOperation, "method" | "route" | "handle">;

/** With this path as the type, `c.req.param("jobId")` is `string`. */
export type KonPath = "/:jobId";

/** A handler with the validated input and the operation's context. */
export type Handler = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the variables are set by the host
  c: Context<any, KonPath>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each operation brings its own schemas
  input: ValidatedInput<any, any, any>,
  h: OperationContext
) => unknown;

/** A registry of operations shaped like a router. */
export function registry() {
  const ops: AnyOperation[] = [];
  const add =
    (method: KonOperation["method"]) =>
    (route: string, declaration: Declaration, handle: Handler): void => {
      ops.push(
        defineOperation({
          ...declaration,
          method,
          route,
          handle: (input, h) => handle(h.c, input, h),
        })
      );
    };
  return {
    ops,
    get: add("GET"),
    post: add("POST"),
    put: add("PUT"),
    patch: add("PATCH"),
    delete: add("DELETE"),
  };
}

/** The team (admin, editor), BEFORE reading anything. */
export const TEAM_ONLY = { policy: { resource: "vlkr", action: "submit" } } as const;

/** Everything global on vlkr: admin only. */
export const OPERATORS_ONLY = { policy: { resource: "vlkr", action: "operate" } } as const;

/**
 * The routes on ONE document: before the handler, the host's rule for agents (`actAsUser`); in the
 * handler, after loading the row, `h.can(doc, "view" | "edit")` and the sender rule. A document the
 * caller may not see is a 404, the same as one that does not exist.
 */
export const ON_THE_DOCUMENT = {
  policy: { resource: "vlkr", action: "actAsUser" },
} as const;
