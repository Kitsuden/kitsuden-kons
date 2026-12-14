/**
 * Broadcast's routes as kon SDK operations
 * ============================================================================
 *
 * Each routes file used to register its handlers on a `Hono` with
 * `app.get(path, ...middlewares, handler)`. Now it registers OPERATIONS with the
 * same shape: `app.get(path, declaration, handler)`, where the declaration
 * (id, schemas, access, permission, errors) replaces the middlewares and the
 * handler is still the usual one —it receives Hono's context `c`—.
 *
 * That way the body of each route does not change when moving to the SDK (docs/kons/README.md):
 * what changes is what is DECLARED, which is where validation, the
 * OpenAPI, the MCP tool and the fine-grained scope `kon:broadcast:<id>` come from.
 */

import { defineOperation, type AnyOperation } from "@kitsuden/kon-sdk";
import type { OperationContext, ValidatedInput, KonOperation } from "@kitsuden/shared";
import type { Context } from "hono";

/** What is declared for an operation: everything except method, path and handler. */
export type Declaration = Omit<KonOperation, "method" | "route" | "handle">;

/**
 * The path parameters of the kon's routes. With this path as the type,
 * `c.req.param("id")` is `string` —as when each route typed its own— and not
 * `string | undefined`. What is validated is in `input.params`.
 */
export type KonPath = "/:id/:gameId";

/** A handler of the old kind, with the validated input and the operation's context. */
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

/**
 * The routes that used to only require a session (`requireAuth`). People all
 * get in; an AGENT only with the host's usual rule
 * (`agent-as-user.ts`): `user:act`, `admin` or some broadcast
 * scope. SDK operations do not go through that rule.
 */
export const ANY_ACCOUNT = {
  policy: { resource: "broadcast", action: "actAsUser" },
} as const;

/** The policy with the set already loaded: the handler calls `h.can(set, action)`. */
export const onTheSet = (action: "create" | "update" | "delete") =>
  ({ policy: { resource: "broadcast", action, inHandler: true } }) as const;
