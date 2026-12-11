/**
 * Badges — authorization policy
 * ============================================================================
 * Deny-by-default. Importing this module registers the "badges" policy; `registerBadgesPolicy()`
 * exists because tests call `resetAuthz()`.
 *
 *   view     the catalog: everyone.
 *   manage   create, change and delete badges and their rules, award and revoke by hand: an
 *            administrator, or an agent that opens the whole kon (`badges:*`, `kon:badges:*`,
 *            `admin`). An agent scoped to one operation (`kon:badges:award-badge`, which is how
 *            a bot of another kon awards) gets that operation through its fine scope.
 *   earn     reading one's own awards: any signed-in person (an agent, only with its scope).
 */
import { definePolicy, isEffectiveAdmin, type AuthzUser } from "@kitsuden/engine";

export const BADGES = "badges";

export function isBadgesAdmin(user: AuthzUser | null | undefined): boolean {
  return isEffectiveAdmin(user ?? null, "badges");
}

export function registerBadgesPolicy(): void {
  definePolicy<unknown>(BADGES, {
    view: () => true,
    manage: (user) => isBadgesAdmin(user),
    // A person. An agent needs this operation's scope (`kon:badges:list-my-awards`), which `can()` grants.
    earn: (user) => Boolean(user?.id) && user?.role !== "agent",
  });
}

registerBadgesPolicy();
