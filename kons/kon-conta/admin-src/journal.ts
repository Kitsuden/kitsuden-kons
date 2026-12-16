/**
 * The journal entry form's arithmetic and payloads, apart from the component so they are tested
 * on their own.
 *
 * Amounts are added in ten-thousandths as integers (the ledger keeps four decimals), so
 * 0.1 + 0.2 balances against 0.3 the way the server's decimal arithmetic says it does.
 */

export interface JournalLine {
  accountId: string;
  description: string;
  /**
   * Text as typed. A number input bound to it may hand back a number, or null once emptied:
   * everything below reads it through `text()`, which takes all three.
   */
  debit: string;
  credit: string;
  currency: string;
  exchangeRate: string;
  projectId?: string;
}

export interface JournalDraft {
  date: string;
  description: string;
  reference: string;
  journalType: string;
  counterpartyId: string;
  /** Read only: the stored journal's state (draft, posted, reversed). */
  status: string;
  lines: JournalLine[];
}

/** The types a journal can be written with here (kon-conta's create-journal accepts these). */
export const JOURNAL_TYPES: readonly { value: string; label: string }[] = [
  { value: "standard", label: "Standard" },
  { value: "client_funds_deposit", label: "Client funds deposit" },
  { value: "client_funds_disbursement", label: "Client funds disbursement" },
  { value: "disbursement", label: "Disbursement" },
];

/** Today as YYYY-MM-DD, in the reader's own day. */
export function today(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export const blankLine = (currency = "USD"): JournalLine => ({
  accountId: "",
  description: "",
  debit: "",
  credit: "",
  currency,
  exchangeRate: "1",
});

/** A new entry: every bound field defined, and two empty lines. */
export const blankJournal = (): JournalDraft => ({
  date: today(),
  description: "",
  reference: "",
  journalType: "standard",
  counterpartyId: "",
  status: "draft",
  lines: [blankLine(), blankLine()],
});

const text = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());

/** "100.0000" → "100", "0.0000" → "": what a person typed, not the column's padding. */
export function plainAmount(v: unknown): string {
  const s = text(v);
  if (!/^-?\d*(\.\d*)?$/.test(s) || s === "") return s;
  const [int, dec = ""] = s.split(".");
  const fraction = dec.replace(/0+$/, "");
  const whole = int.replace(/^(-?)0+(?=\d)/, "$1") || "0";
  const out = fraction ? `${whole}.${fraction}` : whole;
  return /^-?0$/.test(out) ? "" : out;
}

/** A stored journal (`GET /journals/:id`) as the form holds it; what it leaves out stays blank. */
export function fromStored(stored: Record<string, unknown> | null | undefined): JournalDraft {
  const blank = blankJournal();
  const s = stored ?? {};
  const pick = (k: keyof JournalDraft) => (s[k] === undefined || s[k] === null ? blank[k] : String(s[k]));
  const lines = Array.isArray(s.lines) ? (s.lines as Record<string, unknown>[]) : [];
  return {
    date: String(pick("date")).slice(0, 10),
    description: String(pick("description")),
    reference: String(pick("reference")),
    journalType: String(pick("journalType")),
    counterpartyId: String(pick("counterpartyId")),
    status: String(pick("status")),
    lines: lines.map((l) => ({
      accountId: text(l.accountId),
      description: text(l.description),
      debit: plainAmount(l.debit),
      credit: plainAmount(l.credit),
      currency: text(l.currency) || "USD",
      exchangeRate: text(l.exchangeRate) || "1",
      ...(text(l.projectId) ? { projectId: text(l.projectId) } : {}),
    })),
  };
}

/** An amount in ten-thousandths, or null when it is not a non-negative decimal. Empty is 0. */
export function toUnits(v: unknown): bigint | null {
  const s = text(v);
  if (s === "") return 0n;
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[1] === "" && !m[2])) return null;
  const dec = (m[2] ?? "").padEnd(4, "0");
  if (dec.length > 4 && /[1-9]/.test(dec.slice(4))) {
    // More than four decimals: rounded half up, as a number input would show it.
    const head = BigInt((m[1] || "0") + dec.slice(0, 4));
    return Number(dec[4]) >= 5 ? head + 1n : head;
  }
  return BigInt((m[1] || "0") + dec.slice(0, 4));
}

export function totals(lines: readonly JournalLine[]): { debit: bigint; credit: bigint } {
  let debit = 0n;
  let credit = 0n;
  for (const l of lines) {
    debit += toUnits(l.debit) ?? 0n;
    credit += toUnits(l.credit) ?? 0n;
  }
  return { debit, credit };
}

/** Debits equal credits over two or more lines: what Post requires. */
export function isBalanced(lines: readonly JournalLine[]): boolean {
  if (lines.length < 2) return false;
  const t = totals(lines);
  return t.debit === t.credit;
}

/** Ten-thousandths back to a number, for display. */
export const unitsToNumber = (units: bigint) => Number(units) / 10000;

/**
 * One line as the API takes it: an empty side is "0", an empty rate "1", and an optional field
 * that is empty is left out (the API refuses an empty id).
 */
export function linePayload(l: JournalLine) {
  return {
    accountId: text(l.accountId),
    ...(text(l.description) ? { description: text(l.description) } : {}),
    ...(text(l.projectId) ? { projectId: text(l.projectId) } : {}),
    debit: text(l.debit) || "0",
    credit: text(l.credit) || "0",
    currency: text(l.currency) || "USD",
    exchangeRate: text(l.exchangeRate) || "1",
  };
}

/** The header and lines; `status` only when creating (an edit changes state through /post). */
export function journalPayload(j: JournalDraft, status?: "draft" | "posted") {
  return {
    date: j.date,
    description: j.description.trim(),
    ...(text(j.reference) ? { reference: text(j.reference) } : {}),
    ...(text(j.counterpartyId) ? { counterpartyId: text(j.counterpartyId) } : {}),
    journalType: j.journalType || "standard",
    ...(status ? { status } : {}),
    lines: j.lines.map(linePayload),
  };
}
