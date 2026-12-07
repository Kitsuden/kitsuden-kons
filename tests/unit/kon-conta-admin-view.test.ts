/**
 * kon-conta's admin views, built, in a real DOM
 * ============================================================================
 *
 * The journal entry form, the reports, the reimbursable expenses form and the template form
 * used to live in the Kitsuden core's admin (`views/conta/*.svelte`); now the kon ships them as
 * custom elements (`kons/kon-conta/admin/*.js`, built from `admin-src/`). What the admin loads is
 * the BUILD, so that is what is mounted here: a stale or broken build fails these tests.
 *
 * Pinned here:
 *   1. The arithmetic of a journal (`admin-src/journal.ts`): debits equal credits, in exact
 *      ten-thousandths, and the payload the API takes (no empty ids, "0" for an empty side).
 *   2. What the core's `journal-form.test.ts` pinned: a new entry mounts with its counterparty
 *      select and two lines, and a stored entry with no counterparty or lines mounts too.
 *   3. A journal that does not balance cannot be posted; one that does is posted after a
 *      confirmation; saving sends the right request; a server error is shown.
 *   4. A report renders, with the reader's number format.
 *   5. The reimbursable expenses form lists projects from `/conta/projects` (never the removed
 *      `/conta/matters`) and sends `projectId` (never `matterId`), as the core's
 *      `webapp-test-fixes-2026-11-19.test.ts` pinned for the view it had.
 *   6. Nothing a user writes goes through `innerHTML` or `{@html}`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { mountJsdom } from "../../.kitsuden/tests/unit/dom-in-test";
import { recordId } from "../../kons/kon-conta/admin-src/context";
import {
  blankJournal,
  fromStored,
  isBalanced,
  journalPayload,
  linePayload,
  plainAmount,
  toUnits,
  totals,
  type JournalLine,
} from "../../kons/kon-conta/admin-src/journal";
import { parseJson } from "../../kons/kon-conta/admin-src/template";

// jsdom is set up here and not with vitest's environment comment: see dom-in-test.ts.
await mountJsdom();

// jsdom has no modal <dialog>: the minimum for tallao's ConfirmDialog to open and close.
{
  const proto = (globalThis.HTMLDialogElement ?? HTMLElement).prototype as HTMLDialogElement;
  if (typeof proto.showModal !== "function") {
    const isDialog = (el: Element) => el.tagName === "DIALOG";
    Object.defineProperty(proto, "open", {
      configurable: true,
      get(this: HTMLElement) {
        return isDialog(this) ? this.hasAttribute("open") : undefined;
      },
      set(this: HTMLElement, value: boolean) {
        if (!isDialog(this)) return;
        if (value) this.setAttribute("open", "");
        else this.removeAttribute("open");
      },
    });
    proto.showModal = function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    proto.show = proto.showModal;
    proto.close = function (this: HTMLDialogElement) {
      if (!this.hasAttribute("open")) return;
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  }
}

// Nor Element.animate, which Svelte's transitions (a toast, the dialog) call: an animation that
// ends on the next tick.
if (typeof Element.prototype.animate !== "function") {
  Element.prototype.animate = function () {
    const animation = {
      onfinish: null as null | (() => void),
      finished: Promise.resolve(),
      currentTime: 0,
      cancel() {},
      finish() {},
      play() {},
      pause() {},
      reverse() {},
    };
    setTimeout(() => animation.onfinish?.(), 0);
    return animation as unknown as Animation;
  };
}

const ROOT = resolve(__dirname, "../..");
const ADMIN_SRC = resolve(ROOT, "kons/kon-conta/admin-src");

/** The views' own sources; the synced copy of tallao is the kit, and `ui/` is shared by every kon. */
function viewSources(): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (dir === ADMIN_SRC && entry.name === "tallao") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(svelte|ts)$/.test(entry.name)) files.push(readFileSync(path, "utf8"));
    }
  };
  walk(ADMIN_SRC);
  return files.join("\n");
}

const line = (over: Partial<JournalLine> = {}): JournalLine => ({
  accountId: "a1",
  description: "",
  debit: "",
  credit: "",
  currency: "USD",
  exchangeRate: "1",
  ...over,
});

// ── The pure parts ───────────────────────────────────────────────────────────

describe("journal arithmetic and payloads", () => {
  test("debits equal credits in exact ten-thousandths", () => {
    expect(toUnits("0.1")).toBe(1000n);
    expect(toUnits("")).toBe(0n);
    expect(toUnits("abc")).toBeNull();
    const lines = [line({ debit: "0.1" }), line({ debit: "0.2" }), line({ credit: "0.3" })];
    expect(totals(lines)).toEqual({ debit: 3000n, credit: 3000n });
    expect(isBalanced(lines)).toBe(true);
  });

  test("it does not balance with different sides or with fewer than two lines", () => {
    expect(isBalanced([line({ debit: "100" }), line({ credit: "50" })])).toBe(false);
    expect(isBalanced([line({ debit: "0" })])).toBe(false);
    // A number input hands back numbers, and null once emptied.
    expect(isBalanced([line({ debit: 100 as unknown as string }), line({ credit: "100", debit: null as unknown as string })])).toBe(
      true
    );
  });

  test("a line leaves out empty optional fields and writes an empty side as 0", () => {
    expect(linePayload(line({ debit: "100" }))).toEqual({
      accountId: "a1",
      debit: "100",
      credit: "0",
      currency: "USD",
      exchangeRate: "1",
    });
  });

  test("the header leaves out an empty counterparty and reference; status only on create", () => {
    const j = { ...blankJournal(), date: "2026-12-01", description: " Rent ", lines: [line({ debit: "5" }), line({ credit: "5" })] };
    const create = journalPayload(j, "draft");
    expect(create).not.toHaveProperty("counterpartyId");
    expect(create).not.toHaveProperty("reference");
    expect(create).toMatchObject({ date: "2026-12-01", description: "Rent", journalType: "standard", status: "draft" });
    expect(journalPayload({ ...j, counterpartyId: "cp1" })).toMatchObject({ counterpartyId: "cp1" });
    expect(journalPayload(j)).not.toHaveProperty("status");
  });

  test("a stored journal without a counterparty or lines becomes a form with every field defined", () => {
    const j = fromStored({ id: "j1", date: "2026-11-01", description: "Rent", counterpartyId: null, lines: undefined });
    expect(j).toMatchObject({ date: "2026-11-01", description: "Rent", counterpartyId: "", reference: "", lines: [] });
    const stored = fromStored({ lines: [{ accountId: "a1", debit: "100.0000", credit: "0.0000", currency: "EUR" }] });
    expect(stored.lines[0]).toMatchObject({ debit: "100", credit: "", currency: "EUR", exchangeRate: "1" });
    expect(plainAmount("12.5000")).toBe("12.5");
  });

  test("the record to edit comes from params, or from context.params", () => {
    expect(recordId({ id: "j1" }, undefined, "journalId")).toBe("j1");
    expect(recordId({ journalId: "j2" }, undefined, "journalId")).toBe("j2");
    expect(recordId({}, { params: { id: "j3" } }, "journalId")).toBe("j3");
    expect(recordId({ id: "new" }, undefined, "journalId")).toBeNull();
    expect(recordId(undefined, undefined, "journalId")).toBeNull();
  });

  test("a JSON field that does not parse is refused, never turned into an empty value", () => {
    expect(parseJson("[1]", Array.isArray)).toEqual({ ok: true, value: [1] });
    expect(parseJson("[1", Array.isArray).ok).toBe(false);
    expect(parseJson("{}", Array.isArray).ok).toBe(false);
  });
});

// ── A faked kon-conta ────────────────────────────────────────────────────────

type Reply = { status?: number; payload: unknown };
let routes: Record<string, (body: unknown) => Reply>;
let calls: Array<{ method: string; path: string; body: unknown }>;

function stubFetch() {
  calls = [];
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url).replace(/^\/api\/conta\//, "");
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path, body });
    const bare = path.split("?")[0];
    const handler = routes[`${method} ${path}`] ?? routes[`${method} ${bare}`];
    const reply = handler ? handler(body) : { status: 404, payload: { error: { message: `No route ${method} ${bare}` } } };
    const status = reply.status ?? 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(reply.payload) };
  }) as unknown as typeof fetch;
}

const writes = () => calls.filter((c) => c.method !== "GET");

type View = HTMLElement & { context: unknown; params: unknown };

function mount(tag: string, params: Record<string, unknown> = {}, locale = "en"): View {
  const element = document.createElement(tag) as View;
  element.context = { version: 1, apiBase: "/api", theme: "dark", locale };
  element.params = params;
  document.body.append(element);
  return element;
}

const shadow = (el: HTMLElement) => el.shadowRoot!;
const text = (el: HTMLElement) => shadow(el).textContent ?? "";
const button = (el: HTMLElement, name: string) =>
  Array.from(shadow(el).querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === name);
/** The control of a tallao Field, by its label. */
const field = <T extends HTMLElement = HTMLInputElement>(el: HTMLElement, label: string) =>
  Array.from(shadow(el).querySelectorAll("label.ta-field"))
    .find((l) => l.querySelector(".ta-field-label")?.textContent?.trim() === label)
    ?.querySelector<T>("input, select, textarea") ?? null;
const labelled = <T extends HTMLElement = HTMLInputElement>(el: HTMLElement, name: string) =>
  shadow(el).querySelector<T>(`[aria-label="${name}"]`);

function type(control: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  if (!control) throw new Error("no such field");
  control.value = value;
  control.dispatchEvent(new Event("input", { bubbles: true }));
}
function choose(control: HTMLSelectElement | null, value: string) {
  if (!control) throw new Error("no such select");
  control.value = value;
  control.dispatchEvent(new Event("change", { bubbles: true }));
}
const toasts = (el: HTMLElement) =>
  Array.from(shadow(el).querySelectorAll(".ta-toast")).map((t) => t.textContent?.replace(/\s+/g, " ").trim() ?? "");
/** The open confirmation's own button. */
const confirmButton = (el: HTMLElement, name: string) =>
  Array.from(shadow(el).querySelectorAll<HTMLButtonElement>("dialog[open] button")).find(
    (b) => b.textContent?.trim() === name
  );

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeAll(async () => {
  // Each build registers its custom element on import.
  await import("../../kons/kon-conta/admin/journal-form.js");
  await import("../../kons/kon-conta/admin/reports.js");
  await import("../../kons/kon-conta/admin/disbursement-form.js");
  await import("../../kons/kon-conta/admin/template-form.js");
});

beforeEach(() => {
  document.body.innerHTML = "";
  routes = {
    "GET accounts": () => ({
      payload: { data: [{ id: "a1", code: "1000", name: "Cash" }, { id: "a2", code: "4000", name: "Fees" }], hasMore: false },
    }),
    "GET counterparties": () => ({ payload: { data: [{ id: "cp1", name: "Kiambu", type: "supplier" }] } }),
    "GET currencies": () => ({ payload: { data: [{ code: "USD" }, { code: "EUR" }] } }),
  };
  stubFetch();
});

// A Svelte custom element destroys itself a microtask after it leaves the DOM: that tick is
// awaited here while jsdom is still mounted. Toasts outlive a view, so they are dismissed first.
afterEach(async () => {
  for (const close of Array.from(document.body.children).flatMap((e) =>
    Array.from(e.shadowRoot?.querySelectorAll<HTMLButtonElement>("button.ta-toast-close") ?? [])
  )) {
    close.click();
  }
  document.body.innerHTML = "";
  await tick();
});

// ── <conta-journal-form> ─────────────────────────────────────────────────────

/** A new entry, loaded, with its two lines. */
async function newJournal() {
  const el = mount("conta-journal-form");
  await vi.waitFor(() => expect(labelled(el, "Account, line 2")).toBeTruthy());
  return el;
}

function fill(el: HTMLElement, debit: string, credit: string) {
  type(field<HTMLTextAreaElement>(el, "Description"), "Office rent");
  choose(labelled<HTMLSelectElement>(el, "Account, line 1"), "a1");
  choose(labelled<HTMLSelectElement>(el, "Account, line 2"), "a2");
  type(labelled(el, "Debit, line 1"), debit);
  type(labelled(el, "Credit, line 2"), credit);
}

describe("<conta-journal-form>", () => {
  test("a new entry mounts with its counterparty select and two lines", async () => {
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => errors.push(e.error);
    window.addEventListener("error", onError);
    const el = await newJournal();
    window.removeEventListener("error", onError);

    const counterparty = field<HTMLSelectElement>(el, "Counterparty")!;
    expect(Array.from(counterparty.options).map((o) => o.textContent?.trim())).toContain("Kiambu (supplier)");
    expect(counterparty.value).toBe("");
    expect(labelled(el, "Account, line 3")).toBeNull();
    expect(errors).toEqual([]);
    // The calls of the core's view, now to the kon's own routes.
    expect(calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([
      "GET accounts?limit=500",
      "GET counterparties",
      "GET currencies",
    ]);
  });

  test("a stored entry with no counterparty or lines mounts too", async () => {
    routes["GET journals/j1"] = () => ({
      payload: { data: { id: "j1", date: "2026-11-01", description: "Rent", status: "draft", lines: undefined } },
    });
    const el = mount("conta-journal-form", { id: "j1" });
    await vi.waitFor(() => expect(field<HTMLTextAreaElement>(el, "Description")?.value).toBe("Rent"));
    expect(calls.some((c) => c.method === "GET" && c.path === "journals/j1")).toBe(true);
    expect(field<HTMLSelectElement>(el, "Counterparty")!.value).toBe("");
    expect(text(el)).toContain("No lines yet");
  });

  test("a journal that does not balance cannot be posted", async () => {
    const el = await newJournal();
    fill(el, "100", "50");
    await tick();

    expect(text(el)).toContain("Unbalanced");
    const post = button(el, "Post")!;
    expect(post.disabled).toBe(true);
    post.click();
    await tick();
    expect(writes()).toEqual([]);
  });

  test("a balanced journal is posted after a confirmation, as one create with status posted", async () => {
    routes["POST journals"] = () => ({ status: 201, payload: { data: { journal: { id: "j9" }, lines: [] } } });
    const el = await newJournal();
    fill(el, "1234.5", "1234.5");
    await vi.waitFor(() => expect(button(el, "Post")!.disabled).toBe(false));
    expect(text(el)).toContain("Balanced");
    expect(text(el)).toContain("1,234.50");

    button(el, "Post")!.click();
    await vi.waitFor(() => expect(confirmButton(el, "Post")).toBeTruthy());
    expect(writes()).toEqual([]);
    confirmButton(el, "Post")!.click();

    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    const [call] = writes();
    expect(call.method).toBe("POST");
    expect(call.path).toBe("journals");
    expect(call.body).toMatchObject({ description: "Office rent", journalType: "standard", status: "posted" });
    expect((call.body as { lines: unknown[] }).lines).toEqual([
      { accountId: "a1", debit: "1234.5", credit: "0", currency: "USD", exchangeRate: "1" },
      { accountId: "a2", debit: "0", credit: "1234.5", currency: "USD", exchangeRate: "1" },
    ]);
    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("Journal posted"));
  });

  test("Save draft sends a create with status draft and no empty counterparty", async () => {
    routes["POST journals"] = () => ({ status: 201, payload: { data: { journal: { id: "j9" }, lines: [] } } });
    const el = await newJournal();
    fill(el, "10", "10");
    await tick();
    button(el, "Save draft")!.click();

    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    const body = writes()[0].body as Record<string, unknown>;
    expect(writes()[0].path).toBe("journals");
    expect(body.status).toBe("draft");
    expect(body).not.toHaveProperty("counterpartyId");
    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("Journal saved"));
    // Then it starts over for the next entry.
    await vi.waitFor(() => expect(field<HTMLTextAreaElement>(el, "Description")!.value).toBe(""));
  });

  test("saving a stored draft PATCHes it, without a status", async () => {
    const stored = {
      id: "j1",
      date: "2026-11-01",
      description: "Rent",
      status: "draft",
      counterpartyId: "cp1",
      lines: [
        { accountId: "a1", debit: "50.0000", credit: "0.0000", currency: "USD", exchangeRate: "1.0000000000" },
        { accountId: "a2", debit: "0.0000", credit: "50.0000", currency: "USD", exchangeRate: "1.0000000000" },
      ],
    };
    routes["GET journals/j1"] = () => ({ payload: { data: stored } });
    routes["PATCH journals/j1"] = () => ({ payload: { data: stored } });
    const el = mount("conta-journal-form", { journalId: "j1" });
    await vi.waitFor(() => expect(field<HTMLTextAreaElement>(el, "Description")?.value).toBe("Rent"));
    expect(labelled(el, "Debit, line 1")!.value).toBe("50");

    button(el, "Save draft")!.click();
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    const call = writes()[0];
    expect(call.method).toBe("PATCH");
    expect(call.path).toBe("journals/j1");
    expect(call.body).not.toHaveProperty("status");
    expect(call.body).toMatchObject({ counterpartyId: "cp1", description: "Rent" });
  });

  test("a server error is shown", async () => {
    routes["POST journals"] = () => ({
      status: 400,
      payload: { error: { code: "KITSUDEN_E_VALIDATION", message: "Account not found: a2" } },
    });
    const el = await newJournal();
    fill(el, "10", "10");
    await tick();
    button(el, "Save draft")!.click();

    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("Account not found: a2"));
    expect(toasts(el).join(" ")).toContain("Could not save the journal");
    // What was typed stays to be fixed.
    expect(field<HTMLTextAreaElement>(el, "Description")!.value).toBe("Office rent");
  });
});

// ── <conta-reports> ──────────────────────────────────────────────────────────

describe("<conta-reports>", () => {
  test("the trial balance renders, in the reader's number format, and the balance sheet on its tab", async () => {
    routes["GET reports/trial-balance"] = () => ({
      payload: {
        data: [
          { account: { id: "a1", code: "1000", name: "Cash" }, totalDebit: "1234.5", totalCredit: "0", balance: "1234.5" },
        ],
      },
    });
    routes["GET reports/balance-sheet"] = () => ({
      payload: {
        data: {
          totalAssets: "900",
          totalLiabilities: "100",
          totalEquity: "800",
          assets: [{ account: { name: "Bank" }, balance: "900" }],
          liabilities: [],
          equity: [],
        },
      },
    });
    const el = mount("conta-reports", {}, "de-DE");
    await vi.waitFor(() => expect(text(el)).toContain("Cash"));
    expect(text(el)).toContain("1.234,50");
    expect(calls.map((c) => c.path)).toEqual(["reports/trial-balance"]);

    const tab = Array.from(shadow(el).querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (t) => t.textContent?.trim() === "Balance sheet"
    )!;
    tab.click();
    await vi.waitFor(() => expect(text(el)).toContain("Bank"));
    expect(field(el, "As of")).toBeTruthy();
    expect(text(el)).toContain("900,00");

    type(field(el, "As of"), "2026-06-30");
    button(el, "Run report")!.click();
    await vi.waitFor(() => expect(calls.at(-1)!.path).toBe("reports/balance-sheet?asOf=2026-06-30"));
  });

  test("the period filters reach the API, and a failed report shows its error", async () => {
    routes["GET reports/trial-balance"] = () => ({ payload: { data: [] } });
    routes["GET reports/profit-loss"] = () => ({ status: 500, payload: { error: { message: "Ledger offline" } } });
    const el = mount("conta-reports");
    await vi.waitFor(() => expect(text(el)).toContain("No data."));

    type(field(el, "From"), "2026-01-01");
    type(field(el, "To"), "2026-03-31");
    button(el, "Run report")!.click();
    await vi.waitFor(() =>
      expect(calls.at(-1)!.path).toBe("reports/trial-balance?dateFrom=2026-01-01&dateTo=2026-03-31")
    );

    Array.from(shadow(el).querySelectorAll<HTMLElement>('[role="tab"]'))
      .find((t) => t.textContent?.trim() === "Profit & loss")!
      .click();
    await vi.waitFor(() => expect(text(el)).toContain("Ledger offline"));
  });
});

// ── <conta-disbursement-form> ────────────────────────────────────────────────

describe("<conta-disbursement-form>", () => {
  beforeEach(() => {
    routes["GET projects"] = () => ({ payload: { data: [{ id: "p1", number: "2026-001", name: "Kiambu lease" }] } });
  });

  test("lists projects from /conta/projects and sends projectId, never matterId", async () => {
    routes["POST disbursements"] = () => ({ status: 201, payload: { data: { disbursement: { id: "d1" } } } });
    const el = mount("conta-disbursement-form");
    await vi.waitFor(() =>
      expect(Array.from(field<HTMLSelectElement>(el, "Project")!.options).map((o) => o.textContent?.trim())).toContain(
        "2026-001 - Kiambu lease"
      )
    );
    expect(calls.some((c) => c.path.startsWith("matters"))).toBe(false);
    expect(calls.map((c) => c.path)).toContain("accounts?type=asset&limit=500");

    choose(field<HTMLSelectElement>(el, "Project"), "p1");
    choose(field<HTMLSelectElement>(el, "Paid from account"), "a1");
    type(field(el, "Amount"), "75.5");
    type(field<HTMLTextAreaElement>(el, "Description"), "Court fees");
    await tick();
    button(el, "Create")!.click();

    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "POST",
      path: "disbursements",
      body: { projectId: "p1", description: "Court fees", amount: "75.5", paidFromAccountId: "a1" },
    });
    expect(JSON.stringify(writes()[0].body)).not.toMatch(/matterId/);
    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("Disbursement created"));
  });

  test("every field is required before anything is sent", async () => {
    const el = mount("conta-disbursement-form");
    await vi.waitFor(() => expect(button(el, "Create")).toBeTruthy());
    button(el, "Create")!.click();
    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("All fields are required"));
    expect(writes()).toEqual([]);
  });

  test("a pending one is billed after a confirmation", async () => {
    let status = "pending";
    routes["GET disbursements/d1"] = () => ({
      payload: { data: { id: "d1", projectId: "p1", description: "Court fees", amount: "75.5000", paidFromAccountId: "a1", status } },
    });
    routes["POST disbursements/d1/bill"] = () => {
      status = "billed";
      return { payload: { data: {} } };
    };
    const el = mount("conta-disbursement-form", { id: "d1" });
    await vi.waitFor(() => expect(button(el, "Bill")).toBeTruthy());
    expect(text(el)).toContain("Pending");
    expect(text(el)).toContain("2026-001");
    expect(field<HTMLSelectElement>(el, "Project")!.disabled).toBe(true);
    expect(button(el, "Create")).toBeUndefined();

    button(el, "Bill")!.click();
    await vi.waitFor(() => expect(confirmButton(el, "Bill")).toBeTruthy());
    confirmButton(el, "Bill")!.click();
    await vi.waitFor(() => expect(writes().map((c) => `${c.method} ${c.path}`)).toEqual(["POST disbursements/d1/bill"]));
    await vi.waitFor(() => expect(button(el, "Pay")).toBeTruthy());
  });
});

// ── <conta-template-form> ────────────────────────────────────────────────────

describe("<conta-template-form>", () => {
  test("rules that are not JSON are refused; a saved template can then be tested", async () => {
    routes["POST templates"] = (body) => ({ status: 201, payload: { data: { id: "t1", ...(body as object) } } });
    routes["POST templates/t1/apply"] = () => ({ payload: { data: { lines: [{ accountCode: "1200", debit: "1070" }] } } });
    const el = mount("conta-template-form");
    await vi.waitFor(() => expect(field(el, "Name")).toBeTruthy());

    type(field(el, "Name"), "Legal fees with tax");
    type(field(el, "Template type"), "legal_fees");
    type(field<HTMLTextAreaElement>(el, "Rules (JSON)"), "[{ broken");
    await tick();
    button(el, "Save template")!.click();
    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("The rules are not a JSON array"));
    expect(writes()).toEqual([]);
    // Test only exists for a saved template.
    expect(button(el, "Test")).toBeUndefined();

    const rules = [{ accountCode: "1200", side: "debit", amountFormula: "total * (1 + taxRate)" }];
    type(field<HTMLTextAreaElement>(el, "Rules (JSON)"), JSON.stringify(rules));
    await tick();
    button(el, "Save template")!.click();
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "POST",
      path: "templates",
      body: { name: "Legal fees with tax", templateType: "legal_fees", rules, requiredMetadata: [] },
    });

    await vi.waitFor(() => expect(button(el, "Test")).toBeTruthy());
    type(field<HTMLTextAreaElement>(el, "Variables (JSON)"), '{ "total": 1000, "taxRate": 0.07 }');
    await tick();
    button(el, "Test")!.click();
    await vi.waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual({
      method: "POST",
      path: "templates/t1/apply",
      body: { variables: { total: 1000, taxRate: 0.07 } },
    });
    await vi.waitFor(() => expect(shadow(el).querySelector("pre")?.textContent).toContain('"1070"'));
  });

  test("an existing template loads into the form and saves with PATCH", async () => {
    routes["GET templates/t2"] = () => ({
      payload: { data: { id: "t2", name: "Retainer", templateType: "retainer", description: null, rules: [], requiredMetadata: ["caseId"] } },
    });
    routes["PATCH templates/t2"] = () => ({ payload: { data: { id: "t2" } } });
    const el = mount("conta-template-form", { templateId: "t2" });
    await vi.waitFor(() => expect(field(el, "Name")?.value).toBe("Retainer"));
    expect(JSON.parse(field<HTMLTextAreaElement>(el, "Required metadata (JSON array)")!.value)).toEqual(["caseId"]);

    button(el, "Save template")!.click();
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ method: "PATCH", path: "templates/t2" });
  });
});

// ── Text is painted as text ──────────────────────────────────────────────────

describe("the views' sources", () => {
  test("nothing written by a user goes through innerHTML or {@html}", () => {
    // Comments are stripped first, so a guard does not fire on its own explanation.
    const code = viewSources()
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code.match(/\{@html/g) ?? []).toHaveLength(0);
    expect(code.match(/innerHTML/g) ?? []).toHaveLength(0);
  });

  test("a counterparty's name is painted as text", async () => {
    routes["GET counterparties"] = () => ({
      payload: { data: [{ id: "cp1", name: "<img src=x onerror=alert(1)>", type: "client" }] },
    });
    const el = await newJournal();
    const counterparty = field<HTMLSelectElement>(el, "Counterparty")!;
    expect(counterparty.querySelector("img")).toBeNull();
    expect(counterparty.textContent).toContain("<img src=x");
  });
});
