/**
 * Office — authorization policy
 * ============================================================================
 * Deny-by-default: an action with no rule is denied. Importing this module registers the policy
 * "office-desk". `registerOfficePolicy()` exists because tests call `resetAuthz()`.
 *
 * The office is oversight for the team: what each agent is doing, what waits for approval. So
 * only the team reads and arranges the desks: a human admin or editor, or an agent that opens the
 * whole kon (`office:*`, `kon:office:*`, `admin`): `isEffectiveStaff`. Nobody else, signed in or
 * not, sees the floor plan: it says which agents exist.
 */
import { definePolicy, isEffectiveStaff, type AuthzUser } from "@kitsuden/kon-sdk";

export function isStaff(user: AuthzUser | null): boolean {
  return isEffectiveStaff(user, "office");
}

export function registerOfficePolicy(): void {
  definePolicy<null>("office-desk", {
    view: (user) => isStaff(user),
    update: (user) => isStaff(user),
    delete: (user) => isStaff(user),
  });
}

registerOfficePolicy();
