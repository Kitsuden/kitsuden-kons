/**
 * Lore — authorization policy
 * ============================================================================
 * Deny-by-default: an action with no rule is denied. Importing this module registers the
 * policies; `registerLorePolicy()` exists because tests call `resetAuthz()`.
 *
 *   lore         entities, relations and timeline events. Everyone reads; the team (admin,
 *                editor) creates, edits and deletes. Worldbuilding is fixing and moving things,
 *                so an editor may delete a wrong relation or entity without an admin.
 *   lore-world   the structure of a world: the world itself, its calendar and eras, and its
 *                relation types. Everyone reads; only an admin writes. Changing a calendar or
 *                a relation type changes how every event or relation of the world reads.
 *
 * "The team" is `isEffectiveStaff(user, "lore")`: a human admin or editor, or an agent that
 * opens the whole kon (`lore:*`, `kon:lore:*`, `admin`). An agent scoped to one operation
 * (`kon:lore:create-entity`) gets that operation through its fine scope, not through here.
 */
import { definePolicy, isEffectiveAdmin, isEffectiveStaff, type AuthzUser } from "@kitsuden/kon-sdk";

export const LORE = "lore";
export const LORE_WORLD = "lore-world";

export function isStaff(user: AuthzUser | null | undefined): boolean {
  return isEffectiveStaff(user ?? null, "lore");
}

export function isAdmin(user: AuthzUser | null | undefined): boolean {
  return isEffectiveAdmin(user ?? null, "lore");
}

export function registerLorePolicy(): void {
  definePolicy<unknown>(LORE, {
    view: () => true,
    create: (user) => isStaff(user),
    update: (user) => isStaff(user),
    delete: (user) => isStaff(user),
  });
  definePolicy<unknown>(LORE_WORLD, {
    view: () => true,
    create: (user) => isAdmin(user),
    update: (user) => isAdmin(user),
    delete: (user) => isAdmin(user),
  });
}

registerLorePolicy();
