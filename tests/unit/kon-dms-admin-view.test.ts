/**
 * kon-dms admin view (`<dms-documents>`) — render and actions in a real DOM
 * ============================================================================
 *
 * The view is Svelte 5 + tallao (`kons/kon-dms/admin-src/`), and what the admin loads is its
 * BUILD (`admin/documents.js`, a self-contained custom element): that is what is mounted here, so
 * a stale or broken build fails these tests. `fetch` is faked per route; no database is touched.
 *
 * What is pinned down here:
 *
 *   1. The documents render, their titles as TEXT.
 *   2. A file upload is multipart, to the kon's upload route, with the browser's cookies.
 *   3. A 403 from the kon is shown as its message, and the view keeps working.
 *   4. Archiving (the kon's DELETE) asks first, and Cancel sends nothing.
 *   5. Nothing in the view's sources goes through `{@html}` or `innerHTML`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { mountJsdom } from "../../.kitsuden/tests/unit/dom-in-test";

await mountJsdom();

/**
 * jsdom has no modal <dialog>. The view's dialogs and its sheet are tallao Dialogs, which call
 * showModal()/close(); the minimum to open and close them is enough here (same shim as tallao's
 * own tests/setup.ts and tierlist-editor-render.test.ts).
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
 * jsdom has no Web Animations either: tallao's motion (the tabs' indicator, dialogs) calls
 * `element.animate()`. A finished, inert animation stands in for it.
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
      addEventListener() {},
      removeEventListener() {},
    };
    queueMicrotask(() => animation.onfinish?.());
    return animation as unknown as Animation;
  };
}

const ROOT = resolve(__dirname, "../..");
const ADMIN_SRC = resolve(ROOT, "kons/kon-dms/admin-src");

/** The view's own sources; the synced copy of tallao (`admin-src/tallao/`) is the kit, not this view. */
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

const HOSTILE = "<img src=x onerror=alert(1)> Handbook";

const DOC = {
  id: "d1",
  code: "MAN-001",
  title: "Employee handbook",
  slug: "employee-handbook",
  type: "manual",
  status: "draft",
  categoryId: null,
  categoryName: null,
  tags: [],
  currentVersionNumber: "1.0.0",
  updatedAt: "2026-12-01T10:00:00.000Z",
  requiresReview: false,
};

const VERSION = {
  id: "v1",
  documentId: "d1",
  versionNumber: "1.0.0",
  status: "draft",
  changelog: "First draft",
  content: "# Handbook",
  contentFormat: "markdown",
  createdAt: "2026-12-01T10:00:00.000Z",
  createdById: "user-1",
  isLatest: false,
  fileCount: 0,
};

const DETAIL = {
  ...DOC,
  isTemplate: false,
  visibility: "internal",
  allowedUserIds: [],
  allowedRoleIds: [],
  versions: [VERSION],
  currentVersion: VERSION,
};

// ── Faked API ────────────────────────────────────────────────────────────────

interface Reply {
  status?: number;
  payload?: unknown;
}

/** Responses per "METHOD path" (path after /api/dms/, without the query). */
let routes: Record<string, () => Reply>;
let calls: Array<{ method: string; path: string; query: string; init: RequestInit }>;

function stubFetch() {
  calls = [];
  global.fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const [full, query = ""] = String(url).split("?");
    const path = full.replace(/^\/api\/dms\//, "");
    const method = init.method ?? "GET";
    calls.push({ method, path, query, init });
    const handler = routes[`${method} ${path}`];
    const reply: Reply = handler
      ? handler()
      : { status: 404, payload: { error: { code: "KITSUDEN_E_NOT_FOUND", message: "Not found" } } };
    const status = reply.status ?? 200;
    return {
      ok: status < 400,
      status,
      text: async () => JSON.stringify(reply.payload ?? null),
      json: async () => reply.payload ?? null,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

type View = HTMLElement & { context: unknown };

function create(): View {
  const element = document.createElement("dms-documents") as View;
  document.body.append(element);
  element.context = { version: 1, konId: "kon-dms", viewId: "dashboard", apiBase: "/api", theme: "dark", locale: "en" };
  return element;
}

const shadow = (element: HTMLElement) => element.shadowRoot!;
const text = (element: HTMLElement) => shadow(element).textContent ?? "";

const buttons = (element: HTMLElement) => Array.from(shadow(element).querySelectorAll<HTMLButtonElement>("button"));
/** A button by its visible text (or its accessible name). */
const button = (element: HTMLElement, name: string | RegExp) =>
  buttons(element).find((b) => {
    const label = (b.getAttribute("aria-label") ?? "").trim();
    const shown = (b.textContent ?? "").replace(/\s+/g, " ").trim();
    return typeof name === "string" ? shown === name || label === name : name.test(shown) || name.test(label);
  });

/** The title button of a document row: it opens the document. */
const titleButton = (element: HTMLElement, title: string) =>
  Array.from(shadow(element).querySelectorAll<HTMLButtonElement>("button.doc-link")).find(
    (b) => b.textContent?.trim() === title
  );

const tab = (element: HTMLElement, name: string) =>
  Array.from(shadow(element).querySelectorAll<HTMLElement>('[role="tab"]')).find((t) =>
    (t.textContent ?? "").trim().startsWith(name)
  );

/** The dialogs open right now (the sheet is one too). */
const openDialogs = (element: HTMLElement) =>
  Array.from(shadow(element).querySelectorAll<HTMLDialogElement>("dialog[open]"));

async function mount(): Promise<View> {
  const element = create();
  await vi.waitFor(() => expect(titleButton(element, DOC.title)).toBeTruthy());
  return element;
}

async function openDocument(element: View) {
  titleButton(element, DOC.title)!.click();
  await vi.waitFor(() => expect(tab(element, "Versions")).toBeTruthy());
}

beforeEach(async () => {
  document.body.innerHTML = "";
  try {
    localStorage.clear();
  } catch {
    // No storage: the column choice is not kept.
  }
  routes = {
    "GET categories/tree": () => ({ payload: { docs: [] } }),
    "GET stats": () => ({
      payload: { documents: { total: 1, published: 0, draft: 1, archived: 0 }, byType: [], upcomingReviews: [], pendingApprovals: 0 },
    }),
    "GET notifications": () => ({ payload: { docs: [], pagination: { total: 0, page: 1, limit: 1, totalPages: 0 } } }),
    "GET documents": () => ({ payload: { docs: [DOC], pagination: { total: 1, page: 1, limit: 25, totalPages: 1 } } }),
    "GET documents/d1": () => ({ payload: DETAIL }),
    "GET documents/d1/versions": () => ({ payload: { docs: [VERSION], hasMore: false } }),
    "GET versions/v1": () => ({ payload: { ...VERSION, files: [] } }),
  };
  stubFetch();
  // The build registers the custom element on import; once is enough because the module is cached.
  await import("../../kons/kon-dms/admin/documents.js");
});

// A Svelte custom element destroys itself a microtask after it is disconnected: the views are
// removed and that tick is awaited HERE, while jsdom is still mounted.
afterEach(async () => {
  for (const close of Array.from(document.querySelectorAll("dms-documents")).flatMap((e) =>
    Array.from(e.shadowRoot?.querySelectorAll<HTMLButtonElement>("button.ta-toast-close") ?? [])
  )) {
    close.click();
  }
  document.body.innerHTML = "";
  await new Promise((r) => setTimeout(r, 0));
});

// ── The view renders ─────────────────────────────────────────────────────────

describe("the view", () => {
  test("the documents render with their sections and controls", async () => {
    const element = await mount();

    expect(text(element)).toContain("MAN-001");
    expect(text(element)).toContain("Draft");
    for (const name of ["Documents", "Templates", "Folders", "Notifications", "Statistics"]) {
      expect(tab(element, name), `tab «${name}»`).toBeTruthy();
    }
    expect(button(element, "New document"), "button «New document»").toBeTruthy();
    expect(button(element, "All documents"), "the folder list").toBeTruthy();
    // The list asks the kon for the first page, newest change first.
    const list = calls.find((c) => c.method === "GET" && c.path === "documents")!;
    expect(new URLSearchParams(list.query).get("page")).toBe("1");
    // Every call carries the browser's cookies and no token.
    for (const call of calls) {
      expect(call.init.credentials).toBe("include");
      expect(JSON.stringify(call.init.headers ?? {})).not.toMatch(/authorization/i);
    }
  });

  test("a title is painted as TEXT", async () => {
    routes["GET documents"] = () => ({
      payload: { docs: [{ ...DOC, title: HOSTILE }], pagination: { total: 1, page: 1, limit: 25, totalPages: 1 } },
    });
    const element = create();
    await vi.waitFor(() => expect(titleButton(element, HOSTILE)).toBeTruthy());

    expect(titleButton(element, HOSTILE)!.querySelector("img")).toBeNull();
    expect(shadow(element).querySelector("img[onerror]")).toBeNull();
  });

  test("nothing in the view's sources goes through innerHTML or {@html}", () => {
    // Comments are stripped first, so a guard does not fire on its own explanation.
    const code = viewSources()
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    expect(code.match(/\{@html/g) ?? [], "the view cannot paint anything with {@html}").toHaveLength(0);
    expect(code.match(/innerHTML/g) ?? [], "the view cannot write innerHTML").toHaveLength(0);
  });
});

// ── Upload ───────────────────────────────────────────────────────────────────

describe("files", () => {
  test("an upload sends the file as multipart to the version's route, with the cookies", async () => {
    routes["POST versions/v1/files"] = () => ({
      status: 201,
      payload: { id: "f1", versionId: "v1", filename: "policy.pdf", mimeType: "application/pdf", sizeBytes: 9 },
    });
    const element = await mount();
    await openDocument(element);

    tab(element, "Versions")!.click();
    await vi.waitFor(() => expect(button(element, "Files (0)")).toBeTruthy());
    button(element, "Files (0)")!.click();
    await vi.waitFor(() => expect(shadow(element).querySelector('input[type="file"]')).toBeTruthy());

    const input = shadow(element).querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["%PDF-1.4"], "policy.pdf", { type: "application/pdf" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path === "versions/v1/files")).toBe(true));
    const upload = calls.find((c) => c.method === "POST" && c.path === "versions/v1/files")!;
    expect(upload.init.credentials).toBe("include");
    expect(upload.init.body).toBeInstanceOf(FormData);
    const sent = (upload.init.body as FormData).get("file") as File;
    expect(sent.name).toBe("policy.pdf");
    expect(sent.type).toBe("application/pdf");
    // The browser writes the multipart content-type with its boundary: the view must not set one.
    expect(JSON.stringify(upload.init.headers ?? {})).not.toMatch(/content-type/i);
    await vi.waitFor(() => expect(text(element)).toContain('"policy.pdf" attached to v1.0.0'));
  });

  test("a file downloads through the kon's download route", async () => {
    routes["GET versions/v1"] = () => ({
      payload: {
        ...VERSION,
        fileCount: 1,
        files: [{ id: "f1", versionId: "v1", filename: "policy.pdf", mimeType: "application/pdf", sizeBytes: 9 }],
      },
    });
    const element = await mount();
    await openDocument(element);
    tab(element, "Versions")!.click();
    await vi.waitFor(() => expect(button(element, "Files (0)")).toBeTruthy());
    button(element, "Files (0)")!.click();

    await vi.waitFor(() =>
      expect(shadow(element).querySelector('a[href="/api/dms/files/f1/download"]')?.textContent).toBe("policy.pdf")
    );
  });
});

// ── Errors ───────────────────────────────────────────────────────────────────

describe("errors", () => {
  test("a 403 from the kon is shown as its message, not a crash", async () => {
    routes["GET documents"] = () => ({
      status: 403,
      payload: { error: { code: "KITSUDEN_E_FORBIDDEN", message: "Only the team reads every document" } },
    });
    const element = create();

    await vi.waitFor(() => expect(text(element)).toContain("Only the team reads every document"));
    // The rest of the view still works: the tabs and the folder list are there.
    expect(tab(element, "Folders")).toBeTruthy();
    expect(button(element, "All documents")).toBeTruthy();
  });

  test("a 403 on an upload ends in a message and the view stays usable", async () => {
    routes["POST versions/v1/files"] = () => ({
      status: 403,
      payload: { error: { code: "KITSUDEN_E_FORBIDDEN", message: "Admin only" } },
    });
    const element = await mount();
    await openDocument(element);
    tab(element, "Versions")!.click();
    await vi.waitFor(() => expect(button(element, "Files (0)")).toBeTruthy());
    button(element, "Files (0)")!.click();
    await vi.waitFor(() => expect(shadow(element).querySelector('input[type="file"]')).toBeTruthy());

    const input = shadow(element).querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File(["x"], "notes.txt", { type: "text/plain" })],
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));

    await vi.waitFor(() => expect(text(element)).toContain("Admin only"));
    expect(button(element, /Attach a file/)).toBeTruthy();
  });
});

// ── Archive asks first ───────────────────────────────────────────────────────

describe("archiving a document", () => {
  const deletes = () => calls.filter((c) => c.method === "DELETE");

  test("asks first; Cancel sends nothing", async () => {
    const element = await mount();
    await openDocument(element);

    button(element, "Archive")!.click();
    await vi.waitFor(() => expect(text(element)).toContain(`Archive "${DOC.title}"?`));
    expect(deletes()).toHaveLength(0);

    const cancel = openDialogs(element)
      .flatMap((d) => Array.from(d.querySelectorAll<HTMLButtonElement>("button")))
      .find((b) => b.textContent?.trim() === "Cancel")!;
    cancel.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(deletes()).toHaveLength(0);
  });

  test("confirming archives it through the kon's DELETE", async () => {
    routes["DELETE documents/d1"] = () => ({ payload: { success: true } });
    const element = await mount();
    await openDocument(element);

    button(element, "Archive")!.click();
    await vi.waitFor(() => expect(text(element)).toContain(`Archive "${DOC.title}"?`));
    expect(deletes()).toHaveLength(0);

    // The confirmation's own "Archive" is the last one drawn (ConfirmHost comes after the sheet).
    const confirm = openDialogs(element)
      .flatMap((d) => Array.from(d.querySelectorAll<HTMLButtonElement>("button")))
      .filter((b) => b.textContent?.trim() === "Archive")
      .at(-1)!;
    confirm.click();

    await vi.waitFor(() => expect(deletes().map((c) => c.path)).toEqual(["documents/d1"]));
    expect(deletes()[0].init.credentials).toBe("include");
  });
});
