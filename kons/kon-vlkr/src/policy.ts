/**
 * kon-vlkr — authorization policy
 * ============================================================================
 * Deny-by-default. Importing this module registers the "vlkr" policy.
 *
 * The proxy injects the SERVER's vlkr key, so what is let through is what the user may do with it:
 *
 *   · `submit`  — send documents to vlkr and read the recipes: the team (admin, editor).
 *   · `view` / `edit` on ONE document: admin, or whoever sent it.
 *   · `operate` — everything global (every job, live events, corrections, training, analytics,
 *     workers): admin only.
 *
 * The same rules kon-vekstudio had after the 2026-10-15 audit; kon-ocr-training's `configure`
 * folds into `operate` (vlkr's backends are configured on the vlkr server, not here).
 */
import { actsAsUserIn, type AuthzUser, can, definePolicy } from "@kitsuden/kon-sdk";

export interface VlkrDocumentRecord {
  jobId?: string;
  createdBy?: string | null;
}

const isAdmin = (u: AuthzUser | null) => u?.role === "admin";
const isTeam = (u: AuthzUser | null) => u?.role === "admin" || u?.role === "editor";
const isTheirs = (u: AuthzUser | null, d: VlkrDocumentRecord) =>
  Boolean(u?.id) && Boolean(d?.createdBy) && d.createdBy === u?.id;

/**
 * The sender rule for EVERY caller, agents included. The engine's `can` lets a scope stand in for a
 * failed rule (`vlkr:view`, `vlkr:edit`, the fine `kon:vlkr:get-document`), so on its own the policy
 * binds human editors only: an agent with one of those scopes would open anyone's document. The
 * routes on one document ask this too, after the policy: the caller sent the document, or may
 * `operate` the whole of vlkr. A job missing from the mirror has no sender, so only an operator
 * reaches it.
 */
export async function ownsOrOperates(
  u: AuthzUser | null,
  d: VlkrDocumentRecord | null | undefined
): Promise<boolean> {
  if (!u?.id) return false;
  if (d && isTheirs(u, d)) return true;
  return can(u, "operate", {}, "vlkr");
}

export function registerVlkrPolicy(): void {
  definePolicy<VlkrDocumentRecord>("vlkr", {
    submit: (u) => isTeam(u),
    view: (u, d) => isAdmin(u) || (isTeam(u) && isTheirs(u, d)),
    edit: (u, d) => isAdmin(u) || (isTeam(u) && isTheirs(u, d)),
    operate: (u) => isAdmin(u),

    /**
     * The routes on ONE document (`/documents/:jobId`) used to be opened by the host's
     * `requireAuth`, which lets an AGENT through only as an account with `user:act`, `admin` or
     * some vlkr scope; `view`/`edit` are checked afterwards, on the row. SDK operations do not go
     * through that rule, so it is repeated here, as is.
     */
    actAsUser: actsAsUserIn("vlkr"),
  });
}

registerVlkrPolicy();
