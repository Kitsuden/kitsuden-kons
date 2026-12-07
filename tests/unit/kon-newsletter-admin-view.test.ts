/**
 * kon-newsletter's admin view in a real DOM
 * ============================================================================
 *
 * The newsletter's administration used to be drawn by the panel (NewsletterView.svelte in the
 * core). The kon ships it now as a Web Component (`kons/kon-newsletter/admin-src/`), and what
 * the admin loads is its BUILD (`admin/newsletter.js`): that is what is mounted here, so a stale
 * or broken build fails these tests. Nothing here talks to a database: `fetch` is faked.
 *
 * What is pinned down:
 *
 *   1. The data renders: campaigns, the summary line, members in their tab.
 *   2. A send ASKS first, with the number of recipients from /prepare, and only after the
 *      confirmation calls /send. Cancelling sends nothing.
 *   3. A destructive action (removing a suppression) asks first too.
 *   4. A server error is shown with its message, not as an empty list.
 *   5. The email HTML is only drawn in an iframe with an empty sandbox; the view's own sources
 *      never use `{@html}` or `innerHTML`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { mountJsdom } from "../../.kitsuden/tests/unit/dom-in-test";

// jsdom is set up here and not with vitest's environment comment: see dom-in-test.ts.
await mountJsdom();

/**
 * jsdom has no modal <dialog>. The view's dialogs are tallao Dialogs, which call
 * showModal()/close(); the minimum to open and close them is enough here. Same shim as
 * tierlist-editor-render.test.ts and tallao's own tests/setup.ts.
 */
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

/**
 * jsdom has no Web Animations either, and Svelte's transitions (the toast's fade, the dialog's
 * scale) call `element.animate()`. An animation that is over at once is enough here.
 */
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
const ADMIN_SRC = resolve(ROOT, "kons/kon-newsletter/admin-src");
const TAG = "newsletter-admin";

/** The view's own sources; the synced copy of tallao (`admin-src/tallao/`) is the kit. */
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

// ── Sample data ──────────────────────────────────────────────────────────────

const NEWSLETTER = { id: "11111111-1111-4111-8111-111111111111", name: "Weekly digest", slug: "weekly" };

const DRAFT = {
  id: "22222222-2222-4222-8222-222222222222",
  newsletterId: NEWSLETTER.id,
  segmentId: null,
  subject: "December news",
  previewText: null,
  html: "<p>Hi</p>",
  status: "draft",
  scheduledAt: null,
  startedAt: null,
  completedAt: null,
  stats: {},
  postId: null,
  createdAt: "2026-12-01T10:00:00.000Z",
};

const SENT = {
  ...DRAFT,
  id: "33333333-3333-4333-8333-333333333333",
  subject: "November news",
  status: "sent",
  stats: { recipients: 10, sent: 10, opened: 4 },
};

const MEMBER = {
  id: "m1",
  email: "ana@example.com",
  name: "Ana",
  status: "subscribed",
  locale: "en",
  consentAt: "2026-11-01T10:00:00.000Z",
  createdAt: "2026-11-01T10:00:00.000Z",
};

const SUPPRESSION = {
  id: "s1",
  email: "bounce@example.com",
  reason: "bounce",
  source: "webhook",
  detail: null,
  createdAt: "2026-11-02T10:00:00.000Z",
};

// ── Faked fetch ──────────────────────────────────────────────────────────────

type Reply = { status?: number; payload: unknown };
let routes: Record<string, () => Reply>;
let calls: Array<{ url: string; method: string; body: unknown; credentials?: string }>;

const BASE = "/api/newsletter/";

function stubFetch() {
  calls = [];
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(BASE, "");
    const method = init?.method ?? "GET";
    calls.push({
      url: path,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      credentials: init?.credentials,
    });
    const handler = routes[`${method} ${path}`];
    const result = handler ? handler() : { status: 404, payload: { error: "Not found" } };
    const status = result.status ?? 200;
    const text = JSON.stringify(result.payload);
    return { ok: status < 400, status, text: async () => text, json: async () => result.payload };
  }) as unknown as typeof fetch;
}

const sent = (method: string, url: string) => calls.filter((c) => c.method === method && c.url === url);

// ── Driving the element ──────────────────────────────────────────────────────

type ViewElement = HTMLElement & { context: unknown };

function create(): ViewElement {
  const element = document.createElement(TAG) as ViewElement;
  document.body.append(element);
  element.context = { version: 1, konId: "kon-newsletter", viewId: "dashboard", apiBase: "/api", theme: "dark", locale: "en" };
  return element;
}

const shadow = (element: HTMLElement) => element.shadowRoot!;
const text = (element: HTMLElement) => shadow(element).textContent ?? "";

/** Buttons by their visible text (a Button's loading mark adds nothing to it). */
const buttons = (root: ParentNode, name: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>("button")).filter((b) => b.textContent?.trim() === name);
const button = (root: ParentNode, name: string) => buttons(root, name)[0];

/** The table row that holds this text. */
const row = (element: HTMLElement, contains: string) =>
  Array.from(shadow(element).querySelectorAll<HTMLTableRowElement>("tbody tr")).find((r) =>
    r.textContent?.includes(contains)
  )!;

const openDialogs = (element: HTMLElement) => Array.from(shadow(element).querySelectorAll<HTMLDialogElement>("dialog[open]"));

async function mount() {
  const element = create();
  await vi.waitFor(() => expect(row(element, "December news")).toBeTruthy());
  return element;
}

beforeEach(async () => {
  document.body.innerHTML = "";
  routes = {
    "GET newsletters": () => ({ payload: { newsletters: [NEWSLETTER] } }),
    "GET campaigns": () => ({ payload: { campaigns: [DRAFT, SENT], hasMore: false } }),
    "GET members": () => ({ payload: { members: [MEMBER], hasMore: false } }),
    "GET suppressions": () => ({ payload: { suppressions: [SUPPRESSION], hasMore: false } }),
  };
  stubFetch();
  // The build registers the custom element on import; the module is cached after the first.
  await import("../../kons/kon-newsletter/admin/newsletter.js");
});

// A Svelte custom element destroys itself a microtask after it is disconnected: that tick is
// awaited here, while jsdom is still mounted. Toasts outlive the view that raised them, so the
// ones a test left are dismissed first.
afterEach(async () => {
  for (const close of Array.from(document.querySelectorAll(TAG)).flatMap((e) =>
    Array.from(e.shadowRoot?.querySelectorAll<HTMLButtonElement>("button.ta-toast-close") ?? [])
  )) {
    close.click();
  }
  document.body.innerHTML = "";
  await new Promise((r) => setTimeout(r, 0));
});

// ── Rendering ────────────────────────────────────────────────────────────────

describe("the view renders the kon's data", () => {
  test("campaigns, their status and the summary line", async () => {
    const element = await mount();

    expect(customElements.get(TAG), "the build registers <newsletter-admin>").toBeTruthy();
    expect(Array.from(shadow(element).querySelectorAll("h2")).map((h) => h.textContent?.trim())).toContain("Newsletter");
    expect(text(element)).toContain("Weekly digest · 1 member · 1 suppressed");

    const draft = row(element, "December news");
    expect(draft.textContent).toContain("draft");
    expect(button(draft, "Send"), "a draft can be sent").toBeTruthy();
    expect(button(draft, "Edit"), "a draft can be edited").toBeTruthy();

    const done = row(element, "November news");
    expect(done.textContent).toContain("10/10");
    expect(done.textContent).toContain("40.0%");
    expect(button(done, "Send"), "a sent campaign cannot be sent again").toBeUndefined();
    // "View" is the kon's own rendered preview, in a new tab.
    const view = Array.from(done.querySelectorAll("a")).find((a) => a.textContent?.trim() === "View")!;
    expect(view.getAttribute("href")).toBe(`/api/newsletter/campaigns/${SENT.id}/preview?format=html`);
    expect(view.getAttribute("target")).toBe("_blank");

    // Every call goes with the browser's cookies, never a token.
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call.credentials).toBe("include");
  });

  test("members and suppressions in their tabs", async () => {
    const element = await mount();

    Array.from(shadow(element).querySelectorAll<HTMLElement>('[role="tab"]'))
      .find((t) => t.textContent?.includes("Members"))!
      .click();
    await vi.waitFor(() => expect(row(element, "ana@example.com")).toBeTruthy());
    expect(row(element, "ana@example.com").textContent).toContain("subscribed");

    Array.from(shadow(element).querySelectorAll<HTMLElement>('[role="tab"]'))
      .find((t) => t.textContent?.includes("Suppressions"))!
      .click();
    await vi.waitFor(() => expect(row(element, "bounce@example.com")).toBeTruthy());
  });
});

// ── Sending ──────────────────────────────────────────────────────────────────

describe("sending a campaign", () => {
  beforeEach(() => {
    routes[`POST campaigns/${DRAFT.id}/prepare`] = () => ({ payload: { ok: true, recipients: 42 } });
    routes[`POST campaigns/${DRAFT.id}/send`] = () => ({ status: 202, payload: { ok: true, status: "sending" } });
  });

  test("asks with the number of recipients, then calls /send", async () => {
    const element = await mount();
    button(row(element, "December news"), "Send").click();

    // The question comes with the real number, and nothing has been sent yet.
    await vi.waitFor(() => expect(button(shadow(element), "Send to 42")).toBeTruthy());
    expect(sent("POST", `campaigns/${DRAFT.id}/prepare`)).toHaveLength(1);
    expect(sent("POST", `campaigns/${DRAFT.id}/send`)).toHaveLength(0);
    expect(text(element)).toContain('"December news" will be sent to 42 recipients');

    button(shadow(element), "Send to 42").click();
    await vi.waitFor(() => expect(sent("POST", `campaigns/${DRAFT.id}/send`)).toHaveLength(1));
    await vi.waitFor(() => expect(text(element)).toContain("Sending started"));
  });

  test("cancelling the question sends nothing", async () => {
    const element = await mount();
    button(row(element, "December news"), "Send").click();
    await vi.waitFor(() => expect(button(shadow(element), "Send to 42")).toBeTruthy());

    const dialog = openDialogs(element).find((d) => d.textContent?.includes("Send to 42"))!;
    button(dialog, "Cancel").click();

    await vi.waitFor(() => expect(sent("GET", "campaigns").length).toBeGreaterThan(1));
    expect(sent("POST", `campaigns/${DRAFT.id}/send`)).toHaveLength(0);
  });

  test("a send the server refuses shows its message", async () => {
    routes[`POST campaigns/${DRAFT.id}/send`] = () => ({ status: 409, payload: { error: "Already being sent" } });
    const element = await mount();
    button(row(element, "December news"), "Send").click();
    await vi.waitFor(() => expect(button(shadow(element), "Send to 42")).toBeTruthy());
    button(shadow(element), "Send to 42").click();

    await vi.waitFor(() => expect(text(element)).toContain("Already being sent"));
    expect(text(element)).toContain("Could not send the campaign");
  });
});

// ── Destructive actions ──────────────────────────────────────────────────────

describe("removing a suppression", () => {
  test("asks first, then calls DELETE with the address", async () => {
    routes[`DELETE suppressions/${encodeURIComponent(SUPPRESSION.email)}`] = () => ({ payload: { ok: true } });
    const element = await mount();
    Array.from(shadow(element).querySelectorAll<HTMLElement>('[role="tab"]'))
      .find((t) => t.textContent?.includes("Suppressions"))!
      .click();
    await vi.waitFor(() => expect(row(element, "bounce@example.com")).toBeTruthy());

    button(row(element, "bounce@example.com"), "Remove").click();
    await vi.waitFor(() => expect(text(element)).toContain("Remove bounce@example.com from the suppression list?"));
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    const dialog = openDialogs(element).find((d) => d.textContent?.includes("from the suppression list"))!;
    button(dialog, "Remove").click();
    await vi.waitFor(() =>
      expect(sent("DELETE", `suppressions/${encodeURIComponent(SUPPRESSION.email)}`)).toHaveLength(1)
    );
  });
});

// ── Errors ───────────────────────────────────────────────────────────────────

describe("a server error", () => {
  test("is shown with its message, with a retry", async () => {
    routes["GET campaigns"] = () => ({ status: 500, payload: { error: { message: "Database is down" } } });
    const element = create();

    await vi.waitFor(() => expect(text(element)).toContain("Database is down"));
    expect(text(element)).not.toContain("No campaigns yet");

    // Retry loads again, and the list comes back when the server does.
    routes["GET campaigns"] = () => ({ payload: { campaigns: [DRAFT], hasMore: false } });
    const retry = Array.from(shadow(element).querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      /retry/i.test(b.textContent ?? "")
    )!;
    expect(retry).toBeTruthy();
    retry.click();
    await vi.waitFor(() => expect(row(element, "December news")).toBeTruthy());
  });
});

// ── The email's HTML ─────────────────────────────────────────────────────────

describe("the email HTML", () => {
  test("is previewed only in an iframe with an empty sandbox", async () => {
    const element = await mount();
    button(shadow(element), "New campaign").click();

    await vi.waitFor(() => expect(shadow(element).querySelector("iframe")).toBeTruthy());
    const frame = shadow(element).querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toContain("Write your newsletter here");
  });

  test("the view's sources never use {@html} or innerHTML", () => {
    // Comments are stripped first, so a guard does not fire on its own explanation.
    const code = viewSources()
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code.match(/\{@html/g) ?? []).toHaveLength(0);
    expect(code.match(/innerHTML/g) ?? []).toHaveLength(0);
  });
});
