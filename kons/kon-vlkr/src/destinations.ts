/**
 * kon-vlkr — from a read document to a Kitsuden record (destinations)
 * ============================================================================
 *
 * An administrator says, per document type, what Kitsuden does with what vlkr read (`vlkr_destinations`):
 *
 *   link            links the document to a record: the koe contact who sent it (or `options.entityType`
 *                   + the id in a mapped field)
 *   crm-contact     COMPLETES the CRM contact of the koe contact who sent it (or of the linked
 *                   `crm-contact` record): mapped fields go to its custom fields, plus
 *                   `documentVerifiedAt`. Never creates a contact (a contact needs an email).
 *   conta-payment   finds the open invoice a receipt pays (amount = balance, reference = invoice
 *                   number); with one exact match it links the document to it as a SUGGESTION. A person
 *                   records the payment in kon-conta (`record-payment` is sensitive): nothing is booked here.
 *   conta-expense   records a supplier invoice as an expense of a project (`options.projectExternalRef`, or
 *                   the linked `conta-project`), idempotent by `externalRef = vlkr:<jobId>`.
 *
 * Each target that writes into another kon goes through that kon's bridge (`../kon-crm/crm.bridge`,
 * `../kon-conta/conta.bridge`), imported at run time; a kon that is not installed (its tables are
 * missing) makes its target `skipped`, never an error. Everything is idempotent: a document applied
 * twice (a retry, a later correction) writes nothing new or brings the same record up to date.
 *
 * WHEN (src/sync.ts): `ok` → apply the fields read; `review` → `waiting_review`, then apply the final
 * fields once a person corrected it (destinations with `onReview: skip` never take it); `unreadable` →
 * nothing.
 */
import { asSystem } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, eq, sql } from "drizzle-orm";

import { vlkrDestinations, vlkrDocuments, type AppliedStep, type VlkrDestination, type VlkrDocument } from "./schema";

export const TARGETS = ["link", "crm-contact", "conta-payment", "conta-expense"] as const;
export type Target = (typeof TARGETS)[number];

/** What each target expects in `field_map` (vlkr field → this), shown in the admin view and the API. */
export const TARGET_FIELDS: Record<Target, string> = {
  link: "Nothing required. options.entityType + a field mapped to `entityId` link to that record instead of the koe contact.",
  "crm-contact": "vlkr field → CRM custom field key (numero → nationalId, nombre → fullName, fecha_nacimiento → birthDate).",
  "conta-payment": "vlkr fields → amount, reference, currency (monto → amount, referencia → reference).",
  "conta-expense": "vlkr fields → amount, description, date, supplierTaxId (total → amount, fecha → date, ruc → supplierTaxId). options.projectExternalRef, options.category.",
};

/** Suggested maps for vlkr's built-in recipes (used when a destination is created without one). */
export const DEFAULT_MAPS: Record<string, Partial<Record<Target, Record<string, string>>>> = {
  cedula: { "crm-contact": { numero: "nationalId", nombre: "fullName", fecha_nacimiento: "birthDate" } },
  comprobante: { "conta-payment": { monto: "amount", referencia: "reference", fecha: "date" } },
  factura: { "conta-expense": { total: "amount", fecha: "date", ruc: "supplierTaxId" } },
};

const CRM_BRIDGE = "../../kon-crm/crm.bridge";
const CONTA_BRIDGE = "../../kon-conta/conta.bridge";
const KOE = "../../kon-koe/koe.schema";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- drizzle instance of the host
type Db = any;

async function tableExists(db: Db, table: string): Promise<boolean> {
  const found = await db.execute(sql`SELECT to_regclass(${table}) IS NOT NULL AS installed`);
  const rows = Array.isArray(found) ? found : ((found as { rows?: unknown[] }).rows ?? []);
  return Boolean((rows[0] as { installed?: boolean } | undefined)?.installed);
}

/** A kon's bridge, or null when the kon is not here (no code, or no tables). */
async function bridge<T>(db: Db, path: string, table: string): Promise<T | null> {
  let mod: T;
  try {
    mod = (await import(/* @vite-ignore */ path)) as T;
  } catch {
    return null;
  }
  return (await tableExists(db, table)) ? mod : null;
}

/** The targets whose kon is installed here (the admin view offers only these). */
export async function availableTargets(ctx: KonContext): Promise<Target[]> {
  const db = ctx.db.instance as Db;
  const out: Target[] = ["link"];
  if (await bridge(db, CRM_BRIDGE, "crm_contacts")) out.push("crm-contact");
  if (await bridge(db, CONTA_BRIDGE, "conta_invoices")) out.push("conta-payment", "conta-expense");
  return out;
}

export async function destinationsFor(ctx: KonContext, documentType: string | null): Promise<VlkrDestination[]> {
  if (!documentType) return [];
  const db = ctx.db.instance as Db;
  return (await db
    .select()
    .from(vlkrDestinations)
    .where(and(eq(vlkrDestinations.documentType, documentType.toLowerCase()), eq(vlkrDestinations.enabled, true)))) as VlkrDestination[];
}

/** The destination's fields: each mapped vlkr field that has a value, under its destination name. */
function mapped(dest: VlkrDestination, fields: Record<string, string>): Record<string, string> {
  const map = Object.keys(dest.fieldMap ?? {}).length ? dest.fieldMap : (DEFAULT_MAPS[dest.documentType]?.[dest.target as Target] ?? {});
  const out: Record<string, string> = {};
  for (const [from, to] of Object.entries(map)) {
    const v = fields[from];
    if (typeof v === "string" && v.trim() && typeof to === "string" && to) out[to] = v.trim();
  }
  return out;
}

/** The CRM contact behind a document: the linked one, or the koe contact's. */
async function crmContactOf(db: Db, doc: VlkrDocument): Promise<string | null> {
  if (doc.entityType === "crm-contact" && doc.entityId) return doc.entityId;
  if (!doc.contactId) return null;
  let koe: { koeContacts: Record<string, unknown> } | null = null;
  try {
    koe = (await import(/* @vite-ignore */ KOE)) as { koeContacts: Record<string, unknown> };
  } catch {
    return null;
  }
  const t = koe.koeContacts as never as { id: unknown; crmContactId: unknown };
  const [row] = (await db.select({ crm: t.crmContactId }).from(koe.koeContacts).where(eq(t.id as never, doc.contactId)).limit(1)) as Array<{ crm: string | null }>;
  return row?.crm ?? null;
}

interface Applied {
  step: AppliedStep;
  /** A link the document should carry. */
  link?: { entityType: string; entityId: string };
}

async function applyOne(ctx: KonContext, doc: VlkrDocument, dest: VlkrDestination, fields: Record<string, string>): Promise<Applied> {
  const db = ctx.db.instance as Db;
  const target = dest.target as Target;
  const values = mapped(dest, fields);
  const externalRef = `vlkr:${doc.jobId}`;
  const skip = (detail: string): Applied => ({ step: { target, outcome: "skipped", detail } });

  switch (target) {
    case "link": {
      const entityType = typeof dest.options?.entityType === "string" ? dest.options.entityType : null;
      if (entityType && values.entityId) return { step: { target, outcome: "applied", entityType, entityId: values.entityId }, link: { entityType, entityId: values.entityId } };
      if (doc.entityType && doc.entityId) return skip("already linked");
      if (!doc.contactId) return skip("no record to link: not from a koe contact and no entityId field");
      return { step: { target, outcome: "applied", entityType: "koe-contact", entityId: doc.contactId }, link: { entityType: "koe-contact", entityId: doc.contactId } };
    }

    case "crm-contact": {
      const crm = await bridge<{ completeContact(db: unknown, i: { contactId: string; customFields: Record<string, string> }): Promise<{ found: boolean; changed: boolean }> }>(db, CRM_BRIDGE, "crm_contacts");
      if (!crm) return skip("kon-crm is not installed");
      if (!Object.keys(values).length) return skip("none of the mapped fields was read");
      const contactId = await crmContactOf(db, doc);
      if (!contactId) return skip("no CRM contact: the koe contact is not linked to one (a contact is never created without an email)");
      const r = await crm.completeContact(db, { contactId, customFields: { ...values, documentVerifiedAt: new Date().toISOString().slice(0, 10) } });
      if (!r.found) return skip(`CRM contact ${contactId} not found`);
      return { step: { target, outcome: "applied", detail: r.changed ? "contact completed" : "contact already had these values", entityType: "crm-contact", entityId: contactId } };
    }

    case "conta-payment": {
      const conta = await bridge<{
        findInvoiceForPayment(db: unknown, i: { amount: string; reference?: string; currency?: string }): Promise<{ match: { invoiceId: string; number: string | null; balance: string; currency: string } | null; candidates: number }>;
      }>(db, CONTA_BRIDGE, "conta_invoices");
      if (!conta?.findInvoiceForPayment) return skip("kon-conta is not installed");
      const amount = normalizeAmount(values.amount);
      if (!amount) return skip("no amount was read");
      const r = await conta.findInvoiceForPayment(db, { amount, reference: values.reference, currency: values.currency });
      if (!r.match) return skip(r.candidates ? `${r.candidates} open invoices fit ${amount}: a person must choose` : `no open invoice with a balance of ${amount}`);
      return {
        step: { target, outcome: "suggested", detail: `pays invoice ${r.match.number ?? r.match.invoiceId} (${r.match.balance} ${r.match.currency}): a person records the payment in kon-conta`, entityType: "conta-invoice", entityId: r.match.invoiceId },
        link: { entityType: "conta-invoice", entityId: r.match.invoiceId },
      };
    }

    case "conta-expense": {
      const conta = await bridge<{ recordProjectExpense(db: unknown, i: Record<string, unknown>): Promise<{ created?: boolean; expense?: { id: string } } | unknown> }>(db, CONTA_BRIDGE, "conta_invoices");
      if (!conta) return skip("kon-conta is not installed");
      const project = typeof dest.options?.projectExternalRef === "string" ? dest.options.projectExternalRef : doc.entityType === "conta-project" ? doc.entityId : null;
      if (!project) return skip("no project: set options.projectExternalRef or link the document to a conta-project");
      const amount = normalizeAmount(values.amount);
      if (!amount) return skip("no amount was read");
      const description = values.description ?? [`${dest.documentType}${values.supplierTaxId ? ` RUC ${values.supplierTaxId}` : ""}`, doc.filename].filter(Boolean).join(" — ");
      await conta.recordProjectExpense(db, {
        projectExternalRef: project,
        amount,
        description: description.slice(0, 500),
        date: normalizeDate(values.date) ?? undefined,
        category: typeof dest.options?.category === "string" ? dest.options.category : undefined,
        externalRef,
        createdBy: dest.actingUserId ?? doc.createdBy ?? null,
      });
      return { step: { target, outcome: "applied", detail: `expense of ${amount} on project ${project}`, entityType: "conta-project", entityId: project } };
    }
  }
}

/** "1,234.50", "B/. 1.234,50", "$ 20" → "1234.50"; null when it is not an amount. */
export function normalizeAmount(v: string | undefined): string | null {
  if (!v) return null;
  // "B/. 1,234.50": the currency's own dots are not decimals.
  let s = v.replace(/[^\d.,-]/g, "").replace(/^[^\d-]+/, "");
  if (!/\d/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > lastDot) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : null;
}

/** dd/mm/yyyy, yyyy-mm-dd → yyyy-mm-dd; null otherwise. */
export function normalizeDate(v: string | undefined): string | null {
  if (!v) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(v.trim());
  if (dmy) return `${dmy[3]}-${dmy[2]!.padStart(2, "0")}-${dmy[1]!.padStart(2, "0")}`;
  return null;
}

export interface ApplyOutcome {
  state: "applied" | "skipped" | "failed" | "waiting_review" | "none";
  results: AppliedStep[];
  error?: string;
}

/**
 * Applies a document to its destinations and records what happened on its row. `fields` are the
 * ones to apply (read, or final after a correction). `afterReview`: the document needed review, so
 * destinations with `onReview: skip` do not take it.
 */
export async function applyDocument(ctx: KonContext, doc: VlkrDocument, fields: Record<string, string>, afterReview: boolean): Promise<ApplyOutcome> {
  const all = await asSystem(() => destinationsFor(ctx, doc.documentType));
  const dests = afterReview ? all.filter((d) => d.onReview !== "skip") : all;
  if (!dests.length) return { state: "none", results: [] };
  const results: AppliedStep[] = [];
  let link: { entityType: string; entityId: string } | undefined;
  let error: string | undefined;
  // The link first: the others may use it.
  const ordered = [...dests].sort((a, b) => TARGETS.indexOf(a.target as Target) - TARGETS.indexOf(b.target as Target));
  let current = doc;
  for (const dest of ordered) {
    try {
      const r = await asSystem(() => applyOne(ctx, current, dest, fields));
      results.push(r.step);
      if (r.link && !link) {
        link = r.link;
        current = { ...current, entityType: r.link.entityType, entityId: r.link.entityId };
      }
    } catch (e) {
      error = `${dest.target}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 1000);
      results.push({ target: dest.target, outcome: "failed", detail: error });
      ctx.logger.warn("vlkr_apply_failed", { jobId: doc.jobId, target: dest.target, error });
    }
  }
  const state: ApplyOutcome["state"] = error ? "failed" : results.some((r) => r.outcome === "applied" || r.outcome === "suggested") ? "applied" : "skipped";
  const set: Record<string, unknown> = { applyState: state, applyError: error ?? null, applied: results, updatedAt: new Date() };
  if (state === "applied") set.appliedAt = new Date();
  // A link never replaces one a person set.
  if (link && !doc.entityId) {
    set.entityType = link.entityType;
    set.entityId = link.entityId;
  }
  await asSystem(() => (ctx.db.instance as Db).update(vlkrDocuments).set(set).where(eq(vlkrDocuments.jobId, doc.jobId)));
  return { state, results, error };
}
