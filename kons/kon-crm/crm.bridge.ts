/**
 * How another kon completes a CRM contact without depending on kon-crm
 * ============================================================================
 *
 * The same pattern as kon-conta's bridge: a runtime import with the path in a variable, so a site
 * without kon-crm still compiles.
 *
 *     const crmBridge = "../kon-crm/crm.bridge";
 *     const { completeContact } = await import(crmBridge);
 *     await ctx.db.asSystem(() =>
 *       completeContact(ctx.db.instance, { contactId, customFields: { nationalId: "8-123-456" } })
 *     );
 *
 * WHAT IT DOES. It only COMPLETES a contact that exists: the custom fields it is given are merged over
 * the ones the contact has (keys it is not given are left as they are). It never creates a contact
 * (a contact needs an email, and a scanned ID card has none) and never touches the built-in columns.
 *
 * WHO MAY CALL. The calling kon decides whether the change is allowed (kon-vlkr: a destination an
 * administrator configured) and calls inside `ctx.db.asSystem`.
 *
 * IDEMPOTENT. Merging the same fields twice leaves the same contact; `changed` says whether anything
 * was different.
 *
 * STABLE. These functions and their inputs are the contract other kons build on: add optional
 * fields, never rename or remove one.
 */

import { eq, sql } from "drizzle-orm";

import { crmContacts } from "./crm.schema";

export interface CompleteContactInput {
  contactId: string;
  /** Custom fields to set (merged over the contact's own). Values are text, numbers, booleans or null. */
  customFields: Record<string, string | number | boolean | null>;
}

const KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Merges `customFields` into an existing contact. Answers `{ found: false }` for an unknown contact,
 * and `changed: false` when every field already had that value.
 */
export async function completeContact(dbValue: unknown, input: CompleteContactInput): Promise<{ found: boolean; changed: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the caller's drizzle instance
  const db = dbValue as any;
  const fields: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(input.customFields ?? {})) {
    if (!KEY.test(k)) throw new TypeError(`Invalid custom field name: ${k}`);
    if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw new TypeError(`Custom field ${k}: text, number, boolean or null`);
    fields[k] = typeof v === "string" ? v.slice(0, 2000) : v;
  }
  const [row] = (await db.select({ customFields: crmContacts.customFields }).from(crmContacts).where(eq(crmContacts.id, input.contactId)).limit(1)) as Array<{
    customFields: Record<string, unknown> | null;
  }>;
  if (!row) return { found: false, changed: false };
  const current = row.customFields ?? {};
  const changed = Object.entries(fields).some(([k, v]) => current[k] !== v);
  if (!changed) return { found: true, changed: false };
  await db
    .update(crmContacts)
    .set({ customFields: sql`coalesce(${crmContacts.customFields}, '{}'::jsonb) || ${JSON.stringify(fields)}::jsonb`, updatedAt: new Date() })
    .where(eq(crmContacts.id, input.contactId));
  return { found: true, changed: true };
}
