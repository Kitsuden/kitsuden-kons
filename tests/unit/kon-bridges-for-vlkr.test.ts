/**
 * The two bridges kon-vlkr's destinations use
 * ============================================================================
 *
 *   · kon-crm `completeContact`: merges custom fields into a contact that exists, never creates one,
 *     says whether anything changed, refuses field names that are not keys;
 *   · kon-conta `findInvoiceForPayment`: READS ONLY; an issued invoice whose balance is exactly the
 *     amount, picked by its number when the reference names it, else only when it is the one.
 *
 * Both kons' migrations on one PGlite, as the superuser (the callers run these inside asSystem).
 */

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { findInvoiceForPayment } from "../../kons/kon-conta/conta.bridge";
import { ContaService } from "../../kons/kon-conta/conta.service";
import { completeContact } from "../../kons/kon-crm/crm.bridge";

import { AGENT_FUNCTIONS } from "./helpers/safe-kons-bench";

let client: PGlite;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle over PGlite
let db: any;

const migrations = (kon: string) => {
  const dir = resolve(__dirname, `../../kons/${kon}/migrations`);
  return readdirSync(dir).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(resolve(dir, f), "utf8"));
};

beforeAll(async () => {
  client = new PGlite();
  await client.exec(readFileSync(AGENT_FUNCTIONS, "utf8"));
  for (const sql of [...migrations("kon-crm"), ...migrations("kon-conta")]) await client.exec(sql);
  db = drizzle(client);
  await new ContaService(db as never).seedDefaultAccounts();
  const [account] = (await client.query<{ id: string }>("SELECT id FROM conta_accounts ORDER BY code LIMIT 1")).rows;
  await client.exec(`
    INSERT INTO crm_contacts (id, first_name, last_name, email, custom_fields) VALUES ('c1', 'Ana', 'Pérez', 'ana@example.com', '{"vip": true}');
    INSERT INTO conta_counterparties (id, name, type, external_ref) VALUES ('cl1', 'Acme', 'client', 'crm-company:1'), ('cl2', 'Beta', 'client', 'crm-company:2');
    INSERT INTO conta_invoices (id, number, status, client_id, concept, revenue_account_id, currency, issue_date, due_date, terms_days, total, amount_paid) VALUES
      ('i1', 'F-0001', 'issued', 'cl1', 'Work', '${account!.id}', 'USD', '2026-11-01', '2026-12-01', 30, '120.0000', '20.0000'),
      ('i2', 'F-0002', 'issued', 'cl2', 'Work', '${account!.id}', 'USD', '2026-11-02', '2026-12-02', 30, '100.0000', '0'),
      ('i3', 'F-0003', 'issued', 'cl2', 'Work', '${account!.id}', 'USD', '2026-11-03', '2026-12-03', 30, '75.5000', '0'),
      ('i4', NULL, 'draft', 'cl2', 'Work', '${account!.id}', 'USD', '2026-11-04', '2026-12-04', 30, '75.5000', '0');
  `);
});

afterAll(async () => {
  await client?.close();
});

describe("kon-crm completeContact", () => {
  it("merges the fields given over the contact's own and says whether anything changed", async () => {
    expect(await completeContact(db, { contactId: "c1", customFields: { nationalId: "8-123-4567", birthDate: "1990-01-02" } })).toEqual({ found: true, changed: true });
    const [row] = (await client.query<{ custom_fields: Record<string, unknown>; email: string }>("SELECT custom_fields, email FROM crm_contacts WHERE id = 'c1'")).rows;
    expect(row!.custom_fields).toEqual({ vip: true, nationalId: "8-123-4567", birthDate: "1990-01-02" });
    expect(row!.email).toBe("ana@example.com");
    expect(await completeContact(db, { contactId: "c1", customFields: { nationalId: "8-123-4567" } })).toEqual({ found: true, changed: false });
  });

  it("never creates a contact, and refuses names that are not keys", async () => {
    expect(await completeContact(db, { contactId: "nobody", customFields: { nationalId: "1" } })).toEqual({ found: false, changed: false });
    expect((await client.query("SELECT 1 FROM crm_contacts WHERE id = 'nobody'")).rows).toHaveLength(0);
    await expect(completeContact(db, { contactId: "c1", customFields: { "a'; DROP": "x" } })).rejects.toThrow(/Invalid custom field/);
  });
});

describe("kon-conta findInvoiceForPayment", () => {
  const count = async () => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM conta_invoice_payments")).rows[0]!.n;

  it("an amount that is exactly one open balance: that invoice; drafts never count", async () => {
    const before = await count();
    expect(await findInvoiceForPayment(db, { amount: "75.50" })).toEqual({ match: { invoiceId: "i3", number: "F-0003", clientId: "cl2", currency: "USD", balance: "75.5000" }, candidates: 1 });
    expect(await count()).toBe(before);
  });

  it("two invoices with that balance: none unless the reference is one of their numbers, or the client narrows it", async () => {
    expect(await findInvoiceForPayment(db, { amount: 100 })).toMatchObject({ match: null, candidates: 2 });
    expect((await findInvoiceForPayment(db, { amount: 100, reference: "f-0002" })).match?.invoiceId).toBe("i2");
    expect((await findInvoiceForPayment(db, { amount: 100, clientExternalRef: "crm-company:1" })).match?.invoiceId).toBe("i1");
  });

  it("nothing for a wrong amount, currency, client or a non-amount", async () => {
    expect(await findInvoiceForPayment(db, { amount: "99.99" })).toEqual({ match: null, candidates: 0 });
    expect(await findInvoiceForPayment(db, { amount: "75.50", currency: "PAB" })).toEqual({ match: null, candidates: 0 });
    expect(await findInvoiceForPayment(db, { amount: "75.50", clientExternalRef: "nobody" })).toEqual({ match: null, candidates: 0 });
    expect(await findInvoiceForPayment(db, { amount: "abc" })).toEqual({ match: null, candidates: 0 });
    expect(await findInvoiceForPayment(db, { amount: -5 })).toEqual({ match: null, candidates: 0 });
  });
});
