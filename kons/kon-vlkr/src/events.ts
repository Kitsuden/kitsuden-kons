/**
 * kon-vlkr — the events it emits, and the fields they carry
 *
 * Delivery is after commit, in-process and at most once (docs/kons/events.md): they notify. What must
 * not be lost (applying a document to a record, answering a koe contact) is decided in the sync job
 * from the row's own columns, not from these events.
 *
 * FIELDS IN EVENTS. Rules need what was read for their conditions (an amount, a date), and a rule can
 * send its event anywhere (`core:webhook`). So a personal ID number travels masked to its last 4
 * characters: the full number stays in vlkr, read through `GET /api/vlkr/v1/jobs/{id}` by whoever may
 * see the document. Which fields are IDs: the names below, and `numero`/`number` on an ID-card type.
 */
import type { KonEventsDeclaration } from "@kitsuden/shared";

const doc = {
  jobId: "vlkr job id",
  documentType: "the recipe it was read with (cedula, factura, comprobante…) or null",
  sourceKind: "user | koe | rule | agent",
  conversationId: "koe conversation id, or null",
  contactId: "koe contact id, or null",
  entityType: "linked record type, or null",
  entityId: "linked record id, or null",
};

export const vlkrEvents: KonEventsDeclaration = {
  emits: {
    "vlkr:document.read": {
      description: "vlkr finished reading a document. Personal ID numbers in `fields` are masked to their last 4 characters.",
      payload: { ...doc, status: "ok | review | unreadable", needsReview: "boolean", confidence: "0-1 or null", fields: "field → value read (IDs masked)", attempt: "attempt in the same koe conversation" },
    },
    "vlkr:document.corrected": {
      description: "A person corrected a document in VLKR Studio. `fields` are the final ones (read, with the corrections on top; IDs masked).",
      payload: { ...doc, status: "ok | review | unreadable", fields: "final field → value (IDs masked)", corrections: "how many corrections so far" },
    },
    "vlkr:document.applied": {
      description: "A document's fields were applied to Kitsuden records by its destinations (a CRM contact completed, a payment suggested, an expense recorded).",
      payload: { ...doc, results: "[{ target, outcome: applied | skipped | suggested, detail, entityType, entityId }]" },
    },
    "vlkr:document.apply-failed": {
      description: "Applying a document to its destinations failed; the document says why (apply_error) and can be applied again.",
      payload: { ...doc, error: "what failed", results: "what each destination did" },
    },
  },
  // Rules hear it too: the step kon-vlkr:read-media is what usually acts on it.
  listens: ["koe:media.ready"],
};

const ID_FIELD = /^(cedula|c[ée]dula|dni|curp|passport|pasaporte|national_?id|id_?number|document_?number|numero_?documento|ssn)$/i;
const ID_TYPES = /^(cedula|c[ée]dula|dni|pasaporte|passport|licencia|id|id_card|carnet)/i;

/** The last 4 characters, the rest hidden. */
export function maskId(value: string): string {
  const v = value.trim();
  if (v.length <= 4) return "•".repeat(v.length);
  return `${"•".repeat(Math.min(v.length - 4, 8))}${v.slice(-4)}`;
}

/** The fields as they may travel in an event. */
export function eventFields(documentType: string | null | undefined, fields: Record<string, string>): Record<string, string> {
  const idType = Boolean(documentType && ID_TYPES.test(documentType));
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, ID_FIELD.test(k) || (idType && /^(numero|number|no)$/i.test(k)) ? maskId(String(v)) : String(v)])
  );
}

/** Fields of a vlkr job: `fields_final` when there is one, else the result's `fields` values. */
export function fieldsOf(job: Record<string, unknown>, which: "read" | "final"): Record<string, string> {
  if (which === "final" && job.fields_final && typeof job.fields_final === "object") {
    return Object.fromEntries(Object.entries(job.fields_final as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")]));
  }
  const result = (job.result && typeof job.result === "object" ? job.result : job) as Record<string, unknown>;
  const fields = (result.fields && typeof result.fields === "object" ? result.fields : {}) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [k, String(v && typeof v === "object" && "value" in v ? ((v as { value: unknown }).value ?? "") : (v ?? ""))])
  );
}
