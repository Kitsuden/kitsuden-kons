/**
 * kon-directory's org chart view in a real DOM
 * ============================================================================
 *
 * The org chart used to be a page of the core's admin; it is now the kon's own element view
 * (`kons/kon-directory/admin-src/OrgChart.svelte`), and what the admin loads is its BUILD
 * (`admin/org-chart.js`, a self-contained custom element). That build is what is mounted here,
 * with `fetch` faked, so a stale or broken build fails these tests.
 *
 * What is pinned down:
 *   1. The organizations load and the first one's chart is drawn.
 *   2. Choosing another organization asks for its chart and draws it.
 *   3. Creating an organization sends POST /api/directory/organizations { name }.
 *   4. A failed load is shown, not swallowed; a failed create says why.
 *   5. Names are text: nothing a user writes goes through innerHTML or {@html}.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { mountJsdom } from "../../.kitsuden/tests/unit/dom-in-test";

await mountJsdom();

/** jsdom has no modal <dialog>: the minimum tallao's Dialog needs (same shim as tallao's tests). */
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

/** jsdom has no Web Animations, and Svelte's transitions (the toasts) call `element.animate()`. */
if (typeof Element.prototype.animate !== "function") {
  Element.prototype.animate = function () {
    const animation = {
      finished: Promise.resolve(),
      onfinish: null as null | (() => void),
      cancel() {},
      finish() {},
      play() {},
      pause() {},
      reverse() {},
      currentTime: 0,
      effect: null,
      addEventListener() {},
      removeEventListener() {},
    };
    queueMicrotask(() => animation.onfinish?.());
    return animation as unknown as Animation;
  };
}

const ROOT = resolve(__dirname, "../..");
const ADMIN_SRC = resolve(ROOT, "kons/kon-directory/admin-src");

// ── Sample data ──────────────────────────────────────────────────────────────

const ACME = { id: "org-acme", name: "Acme Corp", employeeCount: 3 };
const GLOBEX = { id: "org-globex", name: "Globex", employeeCount: 1 };

/** A name a careless view would parse as markup. */
const TRICKY = "<img src=x onerror=alert(1)>";

const ACME_CHART = {
  organizationId: ACME.id,
  totalEmployees: 3,
  roots: [
    {
      id: "e-ada",
      firstName: "Ada",
      lastName: "Lovelace",
      positionTitle: "CEO",
      departmentName: "Board",
      email: "ada@acme.test",
      children: [
        { id: "e-bob", firstName: "Bob", lastName: "Builder", positionTitle: "CTO", children: [] },
        { id: "e-x", firstName: TRICKY, lastName: "Smith", positionTitle: null, children: [] },
      ],
    },
  ],
};

const GLOBEX_CHART = {
  organizationId: GLOBEX.id,
  totalEmployees: 1,
  roots: [{ id: "e-hank", firstName: "Hank", lastName: "Scorpio", positionTitle: "Founder", children: [] }],
};

// ── Fake API ─────────────────────────────────────────────────────────────────

type Reply = { status?: number; payload: unknown };
let routes: Record<string, (body: unknown) => Reply>;
let calls: Array<{ path: string; method: string; body: unknown; credentials?: RequestCredentials }>;

function stubFetch() {
  calls = [];
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = String(url).replace(/^\/api\/directory\//, "");
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ path, method, body, credentials: init?.credentials });
    const handler = routes[`${method} ${path}`];
    const reply = handler ? handler(body) : { status: 404, payload: { error: { message: "Not found" } } };
    const status = reply.status ?? 200;
    return {
      ok: status < 400,
      status,
      text: async () => JSON.stringify(reply.payload),
      json: async () => reply.payload,
    };
  }) as unknown as typeof fetch;
}

type ViewElement = HTMLElement & { context: unknown };

function create(): ViewElement {
  const element = document.createElement("directory-org-chart") as ViewElement;
  document.body.append(element);
  element.context = { version: 1, konId: "kon-directory", viewId: "org-chart", apiBase: "/api", theme: "dark", locale: "en" };
  return element;
}

const shadow = (el: HTMLElement) => el.shadowRoot!;
const text = (el: HTMLElement) => shadow(el).textContent ?? "";
const buttons = (el: HTMLElement) => Array.from(shadow(el).querySelectorAll<HTMLButtonElement>("button"));
const button = (el: HTMLElement, name: string) =>
  buttons(el).find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
const orgSelect = (el: HTMLElement) => shadow(el).querySelector<HTMLSelectElement>('select[aria-label="Organization"]');
const rows = (el: HTMLElement) =>
  Array.from(shadow(el).querySelectorAll<HTMLElement>("[data-hud-row] .name")).map((n) => n.textContent?.trim());
const toasts = (el: HTMLElement) =>
  Array.from(shadow(el).querySelectorAll(".ta-toast")).map((t) => t.textContent ?? "");

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(async () => {
  document.body.innerHTML = "";
  routes = {
    "GET organizations": () => ({ payload: { docs: [ACME, GLOBEX], hasMore: false } }),
    [`GET org-chart?organizationId=${ACME.id}`]: () => ({ payload: ACME_CHART }),
    [`GET org-chart?organizationId=${GLOBEX.id}`]: () => ({ payload: GLOBEX_CHART }),
  };
  stubFetch();
  await import("../../kons/kon-directory/admin/org-chart.js");
});

afterEach(async () => {
  document.body.innerHTML = "";
  await new Promise((r) => setTimeout(r, 0));
});

describe("kon-directory org chart view", () => {
  test("the organizations load and the first one's chart is drawn", async () => {
    const el = create();
    await vi.waitFor(() => expect(rows(el)).toContain("Ada Lovelace"));

    const select = orgSelect(el)!;
    expect(Array.from(select.options).map((o) => o.textContent?.trim())).toEqual(["Acme Corp", "Globex"]);
    expect(select.value).toBe(ACME.id);
    // The first level is open: the CEO's reports show without a click.
    expect(rows(el)).toEqual(["Ada Lovelace", "Bob Builder", `${TRICKY} Smith`]);
    expect(button(el, "Show or hide the reports of Ada Lovelace")?.getAttribute("aria-expanded")).toBe("true");

    // Every call went to the kon's routes with the browser's cookies.
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET organizations",
      `GET org-chart?organizationId=${ACME.id}`,
    ]);
    expect(calls.every((c) => c.credentials === "include")).toBe(true);

    // Collapsing hides the reports.
    button(el, "Show or hide the reports of Ada Lovelace")!.click();
    await vi.waitFor(() => expect(rows(el)).toEqual(["Ada Lovelace"]));

    // The profile link goes to the employee's record in the admin's employees table.
    const profile = shadow(el).querySelector<HTMLAnchorElement>('a[aria-label="Open the profile of Ada Lovelace"]');
    expect(profile?.getAttribute("href")).toBe("/g/kon-directory/grid-employees/e-ada");
  });

  test("choosing another organization draws its chart", async () => {
    const el = create();
    await vi.waitFor(() => expect(rows(el)).toContain("Ada Lovelace"));

    const select = orgSelect(el)!;
    select.value = GLOBEX.id;
    select.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() => expect(rows(el)).toEqual(["Hank Scorpio"]));
    expect(calls.at(-1)).toMatchObject({ method: "GET", path: `org-chart?organizationId=${GLOBEX.id}` });
  });

  test("the search keeps the branches that hold a match and opens the way to it", async () => {
    const el = create();
    await vi.waitFor(() => expect(rows(el)).toContain("Ada Lovelace"));
    button(el, "Show or hide the reports of Ada Lovelace")!.click();
    await vi.waitFor(() => expect(rows(el)).toEqual(["Ada Lovelace"]));

    type(shadow(el).querySelector<HTMLInputElement>('input[aria-label="Search employee"]')!, "cto");
    await vi.waitFor(() => expect(rows(el)).toEqual(["Ada Lovelace", "Bob Builder", `${TRICKY} Smith`]));

    type(shadow(el).querySelector<HTMLInputElement>('input[aria-label="Search employee"]')!, "nobody");
    await vi.waitFor(() => expect(text(el)).toContain("No employee matches the search"));
  });

  test("a person's card shows their position, department and email", async () => {
    const el = create();
    await vi.waitFor(() => expect(rows(el)).toContain("Ada Lovelace"));

    shadow(el).querySelector<HTMLButtonElement>('[data-id="e-ada"] .who')!.click();
    await vi.waitFor(() => expect(shadow(el).querySelector("dialog[open]")).toBeTruthy());
    const dialog = shadow(el).querySelector("dialog[open]")!;
    expect(dialog.textContent).toContain("CEO · Board");
    expect(dialog.querySelector<HTMLAnchorElement>('a[href="mailto:ada@acme.test"]')).toBeTruthy();
  });

  test("with no organizations it offers to create one, and creating sends the right request", async () => {
    let created = false;
    routes["GET organizations"] = () => ({
      payload: { docs: created ? [{ id: "org-new", name: "Initech", employeeCount: 0 }] : [], hasMore: false },
    });
    routes["POST organizations"] = () => {
      created = true;
      return { status: 201, payload: { id: "org-new", name: "Initech", slug: "initech" } };
    };
    routes["GET org-chart?organizationId=org-new"] = () => ({
      payload: { organizationId: "org-new", roots: [], totalEmployees: 0 },
    });

    const el = create();
    await vi.waitFor(() => expect(text(el)).toContain("No organizations"));
    expect(text(el)).toContain("Create an organization to see the org chart");

    const offers = buttons(el).filter((b) => b.textContent?.trim() === "New organization");
    offers.at(-1)!.click();
    const input = await vi.waitFor(() => {
      const i = shadow(el).querySelector<HTMLInputElement>("dialog[open] input");
      expect(i).toBeTruthy();
      return i!;
    });
    type(input, "  Initech  ");
    await vi.waitFor(() => expect(button(el, "Create")?.disabled).toBe(false));
    button(el, "Create")!.click();

    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      path: "organizations",
      body: { name: "Initech" },
      credentials: "include",
    });

    // The list reloads, the new one is chosen, and its (empty) chart is asked for.
    await vi.waitFor(() => expect(text(el)).toContain("The selected organization has no registered employees"));
    expect(orgSelect(el)?.value).toBe("org-new");
    expect(calls.at(-1)).toMatchObject({ method: "GET", path: "org-chart?organizationId=org-new" });
  });

  test("a failed create says why", async () => {
    routes["POST organizations"] = () => ({
      status: 409,
      payload: { error: { code: "KITSUDEN_E_CONFLICT", message: "An organization with that slug already exists" } },
    });
    const el = create();
    await vi.waitFor(() => expect(rows(el)).toContain("Ada Lovelace"));

    button(el, "New organization")!.click();
    const input = await vi.waitFor(() => {
      const i = shadow(el).querySelector<HTMLInputElement>("dialog[open] input");
      expect(i).toBeTruthy();
      return i!;
    });
    type(input, "Acme Corp");
    await vi.waitFor(() => expect(button(el, "Create")?.disabled).toBe(false));
    button(el, "Create")!.click();

    await vi.waitFor(() => expect(toasts(el).join(" ")).toContain("Error creating organization"));
    expect(toasts(el).join(" ")).toContain("An organization with that slug already exists");
  });

  test("a failed load is shown with the API's message and a retry", async () => {
    routes["GET organizations"] = () => ({ status: 403, payload: { error: { message: "Not allowed here" } } });
    const el = create();
    await vi.waitFor(() => expect(text(el)).toContain("Could not load the organizations"));
    expect(text(el)).toContain("Not allowed here");

    routes["GET organizations"] = () => ({ payload: { docs: [ACME], hasMore: false } });
    buttons(el).find((b) => /retry/i.test(b.textContent ?? ""))!.click();
    await vi.waitFor(() => expect(rows(el)).toContain("Ada Lovelace"));
  });

  test("a failed chart is shown, not an empty chart", async () => {
    routes[`GET org-chart?organizationId=${ACME.id}`] = () => ({ status: 500, payload: { error: { message: "Boom" } } });
    const el = create();
    await vi.waitFor(() => expect(text(el)).toContain("Could not load the org chart"));
    expect(text(el)).toContain("Boom");
    expect(text(el)).not.toContain("No employees");
  });

  test("names are text, never markup", async () => {
    const el = create();
    await vi.waitFor(() => expect(rows(el)).toContain(`${TRICKY} Smith`));
    expect(shadow(el).querySelector("img")).toBeNull();

    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (dir === ADMIN_SRC && entry.name === "tallao") continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(svelte|ts)$/.test(entry.name)) sources.push(readFileSync(path, "utf8"));
      }
    };
    walk(ADMIN_SRC);
    const all = sources.join("\n");
    expect(all).not.toMatch(/\{@html/);
    expect(all).not.toMatch(/\.innerHTML\s*=/);
  });
});
