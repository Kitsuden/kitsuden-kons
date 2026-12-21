/**
 * kon-wordpress — authorization policy
 * ============================================================================
 * Deny-by-default. Importing a site writes posts and categories in bulk: a human admin only, or
 * an agent whose scopes grant `wordpress_import:run` (and then, the operation being sensitive, a
 * person approves it when approval is on). `registerWordpressPolicy()` exists because tests call
 * `resetAuthz()`.
 */
import { definePolicy } from "@kitsuden/kon-sdk";

export function registerWordpressPolicy(): void {
  definePolicy<unknown>("wordpress_import", {
    run: (user) => user?.role === "admin",
  });
}

registerWordpressPolicy();
