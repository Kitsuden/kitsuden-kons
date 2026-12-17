/**
 * kon-blog's posts view — the BUILT element in a real DOM
 * ============================================================================
 *
 * The posts list and the post editor left the core's admin for kon-blog as a Web Component:
 * sources in `kons/kon-blog/admin-src/`, and what the admin loads is the build,
 * `kons/kon-blog/admin/posts.js` (<blog-posts>). That build is what is mounted here, so a stale or
 * broken build fails these tests. It is driven by what a person sees (buttons by their text,
 * fields by their label or placeholder) inside its Shadow DOM, with `fetch` faked.
 *
 * What is pinned down here:
 *
 *   1. The list asks for EVERY status (`status=all`) and renders the posts.
 *   2. "New post" opens the editor in the element; the body is the first field.
 *   3. Saving sends the body the API takes (POST for a new post, PATCH with the version and the
 *      categories for an edit) and returns to the list.
 *   4. A failed save shows the error and keeps the text; a 409 shows the conflict.
 *   5. Images: `/image` and the Image button open the library; the alt comes from it; the cover
 *      and the text are told apart.
 *   6. The local draft: offered only if newer than the server's, kept when leaving, cleared after
 *      a real save, and the history's Restore moves the form.
 *   7. Nothing written by a user goes through innerHTML: a `<script>` in the text stays text.
 *
 * The pure modules and the route checks are in kon-blog-editor.test.ts.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { mountJsdom } from "../../.kitsuden/tests/unit/dom-in-test";

await mountJsdom();

/** jsdom has no modal <dialog>: the minimum to open and close tallao's Dialogs (as in tallao's tests). */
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

// Nor Element.animate, which Svelte's transitions (a toast, the dialog, the popover) call: an
// animation that ends on the next tick (the same shim as kon-conta-admin-view.test.ts).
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
const ADMIN_SRC = resolve(ROOT, "kons/kon-blog/admin-src");

/** The view's own sources. */
function viewSources(): Array<{ path: string; text: string }> {
  const files: Array<{ path: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(svelte|ts)$/.test(entry.name)) files.push({ path, text: readFileSync(path, "utf8") });
    }
  };
  walk(ADMIN_SRC);
  return files;
}

function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

// ── Sample data ──────────────────────────────────────────────────────────────

const TAG = { id: "11111111-1111-4111-8111-111111111111", name: "Guides", slug: "guides" };
const CAT = { id: "22222222-2222-4222-8222-222222222222", name: "News", slug: "news", parentId: null, postCount: 3 };
const VERSION = "2026-12-01T10:00:00.123Z";

const LIST = [
  { id: "p1", title: "First post", slug: "first-post", status: "published", locale: "en", content: "one two", publishedAt: "2026-11-01T00:00:00Z", author: { name: "Ana" } },
  { id: "p2", title: "A draft", slug: "a-draft", status: "draft", locale: "es", content: "", publishedAt: null, author: null },
];

const POST = {
  id: "p1",
  title: "First post",
  slug: "first-post",
  content: "Hello world",
  blocks: [{ type: "hero", data: { title: "Hi" } }],
  excerpt: "An excerpt",
  status: "draft",
  locale: "en",
  layout: "article",
  commentsEnabled: true,
  tagIds: [TAG.id],
  categoryIds: [CAT.id],
  updatedAt: VERSION,
  seoOverrides: { metaTitle: "", facebookGroupUrl: null },
};

const MEDIA = [{ id: "33333333-3333-4333-8333-333333333333", url: "/media/fox.png", filename: "fox.png", alt: "A red fox" }];

type Reply = { status?: number; payload?: unknown };
let routes: Record<string, (body: unknown) => Reply>;
let calls: Array<{ method: string; path: string; query: URLSearchParams; body: unknown; credentials?: string }>;

function stubFetch() {
  calls = [];
  global.fetch = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://admin.test");
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api\//, "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
    calls.push({ method, path, query: url.searchParams, body, credentials: init?.credentials });
    const handler = routes[`${method} ${path}`];
    const result: Reply = handler ? handler(body) : { status: 404, payload: { error: "Not found" } };
    const status = result.status ?? 200;
    return { ok: status < 400, status, json: async () => result.payload ?? {} };
  }) as unknown as typeof fetch;
}

const callsTo = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

type View = HTMLElement & { context: unknown; params: unknown };

function create(params: Record<string, unknown> = {}): View {
  const element = document.createElement("blog-posts") as View;
  element.context = { version: 1, konId: "kon-blog", viewId: "posts", apiBase: "/api", theme: "light", locale: "en" };
  element.params = params;
  document.body.append(element);
  return element;
}

const shadow = (element: HTMLElement) => element.shadowRoot!;
const buttons = (element: HTMLElement) => Array.from(shadow(element).querySelectorAll<HTMLButtonElement>("button"));
const button = (element: HTMLElement, name: string | RegExp) =>
  buttons(element).find((b) => (typeof name === "string" ? b.textContent?.trim() === name : name.test(b.textContent?.trim() ?? "")));
const byLabel = <T extends Element>(element: HTMLElement, label: string) =>
  shadow(element).querySelector<T & Element>(`[aria-label="${label}"]`) as T | null;
const titleInput = (element: HTMLElement) =>
  shadow(element).querySelector<HTMLInputElement>('input[placeholder="Enter an engaging title..."]');
const alerts = (element: HTMLElement) =>
  Array.from(shadow(element).querySelectorAll('[role="alert"], .ta-alert')).map((a) => a.textContent ?? "").join(" | ");

function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.setSelectionRange?.(value.length, value.length);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

async function mountList() {
  const element = create();
  await vi.waitFor(() => expect(button(element, "First post")).toBeTruthy());
  return element;
}

async function openPost(element: HTMLElement, title = "First post") {
  button(element, title)!.click();
  await vi.waitFor(() => expect(titleInput(element)?.value).toBe(POST.title));
}

async function openNew(element: HTMLElement) {
  button(element, "New post")!.click();
  await vi.waitFor(() => expect(titleInput(element)).toBeTruthy());
  // Loading done: the Save button is enabled.
  await vi.waitFor(() => expect(button(element, "Save Post")?.disabled).toBe(false));
}

beforeEach(async () => {
  document.body.innerHTML = "";
  localStorage.clear();
  routes = {
    "GET blog": () => ({ payload: { docs: LIST, totalDocs: LIST.length, hasNextPage: false } }),
    "GET blog/p1": () => ({ payload: POST }),
    "GET auth/get-session": () => ({ payload: { user: { id: "u1", name: "Ana", email: "ana@example.com", role: "editor" } } }),
    "GET games/tags": () => ({ payload: { docs: [TAG] } }),
    "GET blog/categories": () => ({ payload: { docs: [CAT] } }),
    "GET games": () => ({ payload: { docs: [] } }),
    "GET media": () => ({ payload: { docs: MEDIA } }),
    "POST blog": (body) => ({ status: 201, payload: { id: "new-1", ...(body as object) } }),
    "PATCH blog/p1": (body) => ({ payload: { ...POST, ...(body as object), updatedAt: "2026-12-07T00:00:00.000Z" } }),
  };
  stubFetch();
  await import("../../kons/kon-blog/admin/posts.js");
});

afterEach(async () => {
  for (const close of Array.from(document.querySelectorAll("blog-posts")).flatMap((e) =>
    Array.from(e.shadowRoot?.querySelectorAll<HTMLButtonElement>("button.ta-toast-close") ?? [])
  )) {
    close.click();
  }
  document.body.innerHTML = "";
  await new Promise((r) => setTimeout(r, 0));
});

// ── 1. The list ──────────────────────────────────────────────────────────────

describe("the list", () => {
  test("asks for every status, with cookies, and renders the posts", async () => {
    const element = await mountList();
    const list = callsTo("GET", "blog");
    expect(list.length).toBeGreaterThan(0);
    // The route defaults to `published`: without this a site with only drafts shows nothing.
    expect(list[0].query.get("status")).toBe("all");
    expect(list[0].query.get("limit")).toBe("100");
    expect(list[0].credentials).toBe("include");
    const text = shadow(element).textContent ?? "";
    expect(text).toContain("Blog posts");
    expect(text).toContain("2 posts");
    expect(button(element, "A draft")).toBeTruthy();
    expect(text).toContain("Live");
    expect(text).toContain("Not visible");
  });
});

// ── 2-4. The editor: open, save, fail ────────────────────────────────────────

describe("the editor", () => {
  test("New post opens the editor in the element, with the body first", async () => {
    const element = await mountList();
    await openNew(element);
    expect(button(element, "First post"), "the list is gone").toBeFalsy();
    const content = shadow(element).querySelector('[data-field="content"]')!;
    const image = shadow(element).querySelector('[data-field="featured-image"]')!;
    const excerpt = shadow(element).querySelector('textarea[placeholder^="Brief summary"]')!;
    expect(content && image && excerpt).toBeTruthy();
    expect(content.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(content.compareDocumentPosition(excerpt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The catalogs it needs, from the kon and from elsewhere.
    for (const path of ["auth/get-session", "games/tags", "blog/categories", "games"]) {
      expect(callsTo("GET", path).length, path).toBeGreaterThan(0);
    }
  });

  test("saving a new post POSTs the body the API takes and returns to the list", async () => {
    const element = await mountList();
    await openNew(element);
    type(titleInput(element)!, "Hello there");
    type(byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")!, "The body");
    // A category, checked.
    const category = Array.from(shadow(element).querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find((c) =>
      c.closest("label")?.textContent?.includes("News")
    )!;
    category.click();
    const listsBefore = callsTo("GET", "blog").length;
    button(element, "Save Post")!.click();

    await vi.waitFor(() => expect(callsTo("POST", "blog")).toHaveLength(1));
    const body = callsTo("POST", "blog")[0].body as Record<string, unknown>;
    // The text goes in a richtext block; `content` (the old HTML body) stays empty.
    expect(body).toMatchObject({ title: "Hello there", slug: "hello-there", content: "", status: "draft", categoryIds: [CAT.id] });
    expect(body.blocks).toEqual([expect.objectContaining({ type: "richtext", data: { content: "The body", format: "markdown" } })]);
    for (const field of ["publishedAt", "featuredImageId", "tagIds", "tags", "expectedUpdatedAt"]) {
      expect(body, field).not.toHaveProperty(field);
    }
    for (const [key, value] of Object.entries(body)) {
      if (["translationGroupId"].includes(key)) continue;
      expect(value, `${key} is null`).not.toBeNull();
    }
    await vi.waitFor(() => expect(button(element, "First post")).toBeTruthy());
    expect(callsTo("GET", "blog").length).toBeGreaterThan(listsBefore);
  });

  test("an edit loads tags and categories and PATCHes with the version, categories always", async () => {
    const element = await mountList();
    await openPost(element);
    expect(shadow(element).textContent).toContain("Guides");
    const category = Array.from(shadow(element).querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find((c) =>
      c.closest("label")?.textContent?.includes("News")
    )!;
    expect(category.checked).toBe(true);
    // Removing the last category must be saved: `categoryIds: []` travels.
    category.click();
    type(titleInput(element)!, "First post, edited");
    button(element, "Save Post")!.click();

    await vi.waitFor(() => expect(callsTo("PATCH", "blog/p1")).toHaveLength(1));
    const body = callsTo("PATCH", "blog/p1")[0].body as Record<string, unknown>;
    expect(body.expectedUpdatedAt).toBe(VERSION);
    expect(body.categoryIds).toEqual([]);
    expect(body.tagIds).toEqual([TAG.id]);
    expect(body.blocks).toEqual(POST.blocks);
    expect(body.title).toBe("First post, edited");
    await vi.waitFor(() => expect(button(element, "First post")).toBeTruthy());
  });

  test("a 409 shows the conflict, writes nothing and keeps the text", async () => {
    routes["PATCH blog/p1"] = () => ({
      status: 409,
      payload: { error: "Conflict", message: "Someone else saved this post first.", currentUpdatedAt: "2026-12-05T08:00:00.000Z" },
    });
    const element = await mountList();
    await openPost(element);
    type(titleInput(element)!, "My version");
    button(element, "Save Post")!.click();

    await vi.waitFor(() => expect(alerts(element)).toContain("The post has changed since you opened it"));
    expect(alerts(element)).toContain("Someone else saved this post first.");
    expect(titleInput(element)!.value).toBe("My version");
  });

  test("a 409 without a version (a slug taken) is a plain error, not a conflict", async () => {
    routes["POST blog"] = () => ({ status: 409, payload: { error: "Slug already exists" } });
    const element = await mountList();
    await openNew(element);
    type(titleInput(element)!, "Taken");
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(alerts(element)).toContain("Slug already exists"));
    expect(alerts(element)).not.toContain("has changed since");
  });

  test("a failed save shows the error and keeps the text", async () => {
    routes["POST blog"] = () => ({ status: 500, payload: { error: "Database unavailable" } });
    const element = await mountList();
    await openNew(element);
    type(titleInput(element)!, "Unsaved title");
    type(byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")!, "Unsaved body");
    button(element, "Save Post")!.click();

    await vi.waitFor(() => expect(alerts(element)).toContain("Database unavailable"));
    expect(titleInput(element)!.value).toBe("Unsaved title");
    expect(byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")!.value).toBe("Unsaved body");
    expect(button(element, "Save Post")!.disabled).toBe(false);
  });

  test("a post that failed to load cannot be saved over", async () => {
    routes["GET blog/p1"] = () => ({ status: 500, payload: { error: "Boom" } });
    const element = await mountList();
    button(element, "First post")!.click();
    await vi.waitFor(() => expect(alerts(element)).toContain("Boom"));
    expect(button(element, "Save Post")!.disabled).toBe(true);
  });

  test("a title is required", async () => {
    const element = await mountList();
    await openNew(element);
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(alerts(element)).toContain("Title is required"));
    expect(callsTo("POST", "blog")).toHaveLength(0);
  });
});

// ── 5. Images ────────────────────────────────────────────────────────────────

describe("images", () => {
  const dialogOpen = (element: HTMLElement) => !!shadow(element).querySelector("dialog[open]");
  const tile = (element: HTMLElement) => shadow(element).querySelector<HTMLButtonElement>('dialog[open] button[aria-label="A red fox"]');

  test("`/image` in Quick mode opens the library and inserts with the library's alt, not as the cover", async () => {
    const element = await mountList();
    await openNew(element);
    button(element, "Quick")!.click();
    const quick = await vi.waitFor(() => {
      const t = shadow(element).querySelector<HTMLTextAreaElement>('textarea[aria-label="Content"]');
      expect(t).toBeTruthy();
      return t!;
    });
    type(quick, "Intro\n/image");
    await vi.waitFor(() => expect(shadow(element).querySelector('[role="listbox"]')).toBeTruthy());
    quick.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(tile(element)).toBeTruthy());
    expect(callsTo("GET", "media")[0].query.get("type")).toBe("image");
    tile(element)!.click();

    await vi.waitFor(() => expect(quick.value).toBe("Intro\n![A red fox](/media/fox.png)"));
    expect(dialogOpen(element)).toBe(false);
    // The text's image did not become the cover.
    expect(button(element, /Click to select featured image/)).toBeTruthy();
  });

  test("the Image button works in Markdown mode, and the cover goes to the cover only", async () => {
    const element = await mountList();
    await openNew(element);
    const md = byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")!;
    type(md, "Start ");
    button(element, "Image")!.click();
    await vi.waitFor(() => expect(tile(element)).toBeTruthy());
    tile(element)!.click();
    await vi.waitFor(() => expect(md.value).toBe("Start ![A red fox](/media/fox.png)"));

    button(element, /Click to select featured image/)!.click();
    await vi.waitFor(() => expect(tile(element)).toBeTruthy());
    expect(shadow(element).querySelector("dialog[open]")?.textContent).toContain("Cover image");
    tile(element)!.click();
    await vi.waitFor(() => expect(shadow(element).querySelector('img[alt="Featured"]')).toBeTruthy());
    expect(md.value).toBe("Start ![A red fox](/media/fox.png)");

    type(titleInput(element)!, "With cover");
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(callsTo("POST", "blog")).toHaveLength(1));
    expect((callsTo("POST", "blog")[0].body as Record<string, unknown>).featuredImageId).toBe(MEDIA[0].id);
  });
});

// ── 6. The local draft ───────────────────────────────────────────────────────

describe("the local draft", () => {
  const KEY = "kitsuden_autosave_blog_p1";
  const draft = (timestamp: number, title: string) =>
    JSON.stringify([{ timestamp, data: { ...POST, title, tags: [TAG], categoryIds: [CAT.id], featuredImageId: "", featuredImageUrl: "", publishedAt: "", authorId: "", translationGroupId: "", gameIds: [] } }]);

  test("a draft newer than the server's is offered, and Recover moves the form", async () => {
    localStorage.setItem(KEY, draft(Date.parse(VERSION) + 60_000, "Draft title"));
    const element = await mountList();
    await openPost(element);
    expect(shadow(element).textContent).toContain("You have unsaved changes from");
    button(element, "Recover")!.click();
    await vi.waitFor(() => expect(titleInput(element)!.value).toBe("Draft title"));
  });

  test("a draft older than the server's is not offered, and is dropped", async () => {
    localStorage.setItem(KEY, draft(Date.parse(VERSION) - 60_000, "Old draft"));
    const element = await mountList();
    await openPost(element);
    expect(shadow(element).textContent).not.toContain("You have unsaved changes from");
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  test("leaving keeps the draft; a real save clears it; a failed save does not", async () => {
    localStorage.setItem(KEY, draft(Date.parse(VERSION) + 60_000, "Draft title"));
    const element = await mountList();
    await openPost(element);
    button(element, "← All posts")!.click();
    await vi.waitFor(() => expect(button(element, "First post")).toBeTruthy());
    expect(localStorage.getItem(KEY), "leaving deleted the draft").not.toBeNull();

    routes["PATCH blog/p1"] = () => ({ status: 500, payload: { error: "Down" } });
    await openPost(element);
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(alerts(element)).toContain("Down"));
    expect(localStorage.getItem(KEY), "a failed save deleted the draft").not.toBeNull();

    routes["PATCH blog/p1"] = (body) => ({ payload: { ...POST, ...(body as object) } });
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(button(element, "First post")).toBeTruthy());
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  test("Restore in the version history moves the form", async () => {
    localStorage.setItem(KEY, draft(Date.parse(VERSION) + 60_000, "From history"));
    const element = await mountList();
    await openPost(element);
    // Not through the banner's Recover: through the draft indicator's version history.
    button(element, /^(Draft saved|Unsaved draft|Saving draft…)$/)!.click();
    const restore = await vi.waitFor(() => {
      const b = button(element, "Restore");
      expect(b).toBeTruthy();
      return b!;
    });
    restore.click();
    await vi.waitFor(() => expect(titleInput(element)!.value).toBe("From history"));
  });
});

// ── 7. Text is text ──────────────────────────────────────────────────────────

describe("on the server: history, unsaved work, preview link, translations", () => {
  const GROUP = "44444444-4444-4444-8444-444444444444";

  test("unsaved work kept on the server is offered, and Apply moves the form; Discard deletes it", async () => {
    routes["GET blog/p1/autosave"] = () => ({
      payload: { autosave: { id: "a1", snapshot: { title: "From my laptop", content: "Hello world" }, savedAt: "2026-12-02T09:00:00.000Z", postUpdatedAt: VERSION, stale: false } },
    });
    const element = await mountList();
    await openPost(element);
    await vi.waitFor(() => expect(shadow(element).textContent).toContain("You have unsaved work on the server"));
    // Offered, never applied by itself.
    expect(titleInput(element)!.value).toBe(POST.title);
    button(element, "Apply")!.click();
    await vi.waitFor(() => expect(titleInput(element)!.value).toBe("From my laptop"));

    // And an autosave that says the same as the post is not offered at all.
    routes["GET blog/p1/autosave"] = () => ({
      payload: { autosave: { id: "a2", snapshot: { title: POST.title }, savedAt: "2026-12-02T09:00:00.000Z", postUpdatedAt: VERSION, stale: false } },
    });
    button(element, "← All posts")!.click();
    await vi.waitFor(() => expect(button(element, "Discard")).toBeTruthy());
    button(element, "Discard")!.click();
    await vi.waitFor(() => expect(button(element, "First post")).toBeTruthy());
    await openPost(element);
    await new Promise((r) => setTimeout(r, 20));
    expect(shadow(element).textContent).not.toContain("You have unsaved work on the server");
  });

  test("History lists the saved versions, and Restore asks, posts and reloads the post", async () => {
    routes["GET blog/p1/revisions"] = () => ({
      payload: {
        total: 2,
        docs: [
          { id: "r2", kind: "revision", savedBy: "u1", writer: { id: "u1", name: "Ana", image: null }, title: "First post", words: 2, createdAt: "2026-12-01T10:00:00.000Z" },
          { id: "r1", kind: "revision", savedBy: null, writer: null, title: "Older title", words: 9, createdAt: "2026-11-20T10:00:00.000Z" },
        ],
      },
    });
    routes["POST blog/p1/revisions/r1/restore"] = () => ({ payload: { ...POST, title: "Older title" } });
    const element = await mountList();
    await openPost(element);
    button(element, "History")!.click();
    await vi.waitFor(() => expect(shadow(element).textContent).toContain("Older title"));
    expect(shadow(element).textContent).toContain("Before the history existed");
    // The newest version is the post as it is: nothing to restore there.
    expect(buttons(element).filter((b) => b.textContent?.trim() === "Restore")).toHaveLength(1);

    routes["GET blog/p1"] = () => ({ payload: { ...POST, title: "Older title" } });
    button(element, "Restore")!.click();
    await vi.waitFor(() => expect(buttons(element).filter((b) => b.textContent?.trim() === "Restore").length).toBeGreaterThan(1));
    buttons(element)
      .filter((b) => b.textContent?.trim() === "Restore")
      .at(-1)!
      .click();
    await vi.waitFor(() => expect(callsTo("POST", "blog/p1/revisions/r1/restore")).toHaveLength(1));
    await vi.waitFor(() => expect(titleInput(element)!.value).toBe("Older title"));
  });

  test("starting a translation posts the language, and the next save keeps the group it joined", async () => {
    routes["GET blog/p1/translations"] = () => ({
      payload: { groupId: null, docs: [{ id: "p1", locale: "en", slug: "first-post", title: "First post", status: "draft", current: true }] },
    });
    routes["POST blog/p1/translations"] = (body) => ({
      status: 201,
      payload: { id: "p9", locale: (body as { locale: string }).locale, translationGroupId: GROUP },
    });
    const element = await mountList();
    await openPost(element);
    await vi.waitFor(() => expect(button(element, "Translate to Spanish")).toBeTruthy());
    // The post's own language is not offered.
    expect(button(element, "Translate to English")).toBeFalsy();

    button(element, "Translate to Spanish")!.click();
    await vi.waitFor(() => expect(callsTo("POST", "blog/p1/translations")).toHaveLength(1));
    expect(callsTo("POST", "blog/p1/translations")[0]!.body).toEqual({ locale: "es" });
    // The answer arrived: the list is read again with the new version in it.
    await vi.waitFor(() => expect(callsTo("GET", "blog/p1/translations").length).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r, 0));

    // The form held "no group": without being told, this save would send null and untie them.
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(callsTo("PATCH", "blog/p1")).toHaveLength(1));
    expect((callsTo("PATCH", "blog/p1")[0]!.body as { translationGroupId: unknown }).translationGroupId).toBe(GROUP);
  });

  test("a preview link is made for the chosen time and shown once, as an address someone else can open", async () => {
    routes["GET blog/p1/preview-link"] = () => ({ payload: { active: false, expiresAt: null } });
    routes["POST blog/p1/preview-link"] = () => ({
      status: 201,
      payload: { token: "tok", path: "/api/blog/preview/tok", expiresAt: "2026-12-10T00:00:00.000Z" },
    });
    const element = await mountList();
    await openPost(element);
    button(element, "Preview link")!.click();
    await vi.waitFor(() => expect(button(element, "Make link")).toBeTruthy());
    button(element, "Make link")!.click();
    await vi.waitFor(() => expect(byLabel<HTMLInputElement>(element, "Preview link")?.value).toMatch(/^https?:\/\/[^/]+\/api\/blog\/preview\/tok$/));
    expect(callsTo("POST", "blog/p1/preview-link")[0]!.body).toEqual({ expiresInHours: 72 });
    expect(button(element, "Revoke")).toBeTruthy();
  });

  test("the author selector offers everyone who has signed a post, not only whoever is editing", async () => {
    routes["GET blog/authors"] = () => ({ payload: { docs: [{ id: "u1", name: "Ana", image: null, postCount: 3 }, { id: "u2", name: "Bruno", image: null, postCount: 1 }] } });
    const element = await mountList();
    await openPost(element);
    await vi.waitFor(() => expect(callsTo("GET", "blog/authors")).toHaveLength(1));
    await vi.waitFor(() => expect(shadow(element).innerHTML).toContain("Bruno"));
  });
});

describe("the body is the post's blocks", () => {
  const MIXED = {
    ...POST,
    content: null,
    blocks: [
      { id: "t2", type: "richtext", order: 2, data: { content: "Closing words", format: "markdown" } },
      { id: "c1", type: "tier-list", order: 1, data: { list: "s1" } },
      { id: "t0", type: "richtext", order: 0, data: { content: "Opening words" } },
    ],
  };

  test("text blocks are written in place, cards stay as they are, and the save sends them in the site's order", async () => {
    routes["GET blog/p1"] = () => ({ payload: MIXED });
    const element = await mountList();
    button(element, "First post")!.click();
    await vi.waitFor(() => expect(byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")?.value).toBe("Opening words"));
    // The card is named where it goes; the second text is a glimpse until chosen.
    expect(shadow(element).textContent).toContain("tier-list");
    const second = byLabel<HTMLButtonElement>(element, "Write in text block 3")!;
    expect(second.textContent).toContain("Closing words");
    second.click();
    await vi.waitFor(() => expect(byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")?.value).toBe("Closing words"));
    type(byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")!, "Closing words, edited");

    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(callsTo("PATCH", "blog/p1")).toHaveLength(1));
    const body = callsTo("PATCH", "blog/p1")[0]!.body as { blocks: Array<Record<string, any>>; content: unknown };
    expect(body.blocks.map((b) => [b.id, b.order, b.data.content ?? null, b.data.format ?? null])).toEqual([
      ["t0", 0, "Opening words", "markdown"],
      ["c1", 1, null, null],
      ["t2", 2, "Closing words, edited", "markdown"],
    ]);
    expect(body.blocks[1]).toEqual(MIXED.blocks[1]);
    expect(body.content).toBe("");
  });

  test("an old HTML block is edited as HTML and saved as HTML", async () => {
    routes["GET blog/p1"] = () => ({
      payload: { ...POST, content: null, blocks: [{ id: "h", type: "richtext", order: 0, data: { content: '<div class="box">Old</div>', format: "html" } }] },
    });
    const element = await mountList();
    button(element, "First post")!.click();
    const html = await vi.waitFor(() => {
      const t = byLabel<HTMLTextAreaElement>(element, "HTML text block 2");
      expect(t?.value).toBe('<div class="box">Old</div>');
      return t!;
    });
    type(html, '<div class="box">Old, fixed</div>');
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(callsTo("PATCH", "blog/p1")).toHaveLength(1));
    const body = callsTo("PATCH", "blog/p1")[0]!.body as { blocks: Array<Record<string, any>> };
    // The empty text block offered above it is not saved.
    expect(body.blocks).toEqual([{ id: "h", type: "richtext", order: 0, data: { content: '<div class="box">Old, fixed</div>', format: "html" } }]);
  });
});

describe("the edit lock", () => {
  test("opening a post takes the lock and leaving lets it go", async () => {
    routes["PUT blog/p1/lock"] = () => ({ payload: { locked: true, mine: true, holder: { id: "u1", name: "Ana" }, expiresAt: "2026-12-16T10:02:00.000Z" } });
    routes["DELETE blog/p1/lock"] = () => ({ payload: { released: true } });
    const element = await mountList();
    await openPost(element);
    await vi.waitFor(() => expect(callsTo("PUT", "blog/p1/lock")).toHaveLength(1));
    expect(callsTo("PUT", "blog/p1/lock")[0]!.body).toEqual({});
    button(element, "← All posts")!.click();
    await vi.waitFor(() => expect(callsTo("DELETE", "blog/p1/lock")).toHaveLength(1));
  });

  test("someone else's lock is named, and Take over asks for it", async () => {
    routes["PUT blog/p1/lock"] = (body) =>
      (body as { takeOver?: boolean })?.takeOver
        ? { payload: { locked: true, mine: true, holder: { id: "u1", name: "Ana" }, expiresAt: "2026-12-16T10:02:00.000Z" } }
        : { status: 409, payload: { error: "Locked", holder: { id: "u9", name: "Bruno" }, expiresAt: "2026-12-16T10:02:00.000Z" } };
    const element = await mountList();
    await openPost(element);
    await vi.waitFor(() => expect(shadow(element).textContent).toContain("Bruno is editing this post"));
    button(element, "Take over")!.click();
    await vi.waitFor(() => expect(shadow(element).textContent).not.toContain("is editing this post"));
    expect(callsTo("PUT", "blog/p1/lock").at(-1)!.body).toEqual({ takeOver: true });
  });

  test("a save with blocks the sites cannot draw is kept, and the type is named", async () => {
    routes["PATCH blog/p1"] = (body) => ({
      payload: { ...POST, ...(body as object), warnings: [{ code: "unknown-block-type", type: "bracket", blockIds: ["b1"], message: "x" }] },
    });
    const element = await mountList();
    await openPost(element);
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(shadow(element).textContent).toContain("will not show blocks of type bracket"));
    expect(shadow(element).textContent).toContain("Post saved");
  });

  test("a save refused for a lock names who has it instead of a bare error", async () => {
    routes["PATCH blog/p1"] = () => ({
      status: 409,
      payload: { error: "Locked", message: "Bruno is editing", lock: { heldBy: "u9", name: "Bruno", expiresAt: "2026-12-16T10:02:00.000Z" } },
    });
    const element = await mountList();
    await openPost(element);
    button(element, "Save Post")!.click();
    await vi.waitFor(() => expect(shadow(element).textContent).toContain("Bruno is editing this post"));
  });
});

describe("what a user writes is drawn as text", () => {
  test("no innerHTML or {@html} in the view's sources", () => {
    const offenders = viewSources()
      .filter(({ text }) => /\{@html|\.innerHTML\b|outerHTML|insertAdjacentHTML/.test(withoutComments(text)))
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  test("markup in the post's text stays text in the preview", async () => {
    const element = await mountList();
    await openNew(element);
    const md = byLabel<HTMLTextAreaElement>(element, "Content (Markdown)")!;
    type(md, 'Hi **there** <img src=x onerror="alert(1)"> <script>alert(2)</script> [x](javascript:alert(3))');
    const preview = shadow(element).querySelector('[aria-label="Content Preview"]')!;
    await vi.waitFor(() => expect(preview.querySelector("strong")?.textContent).toBe("there"));
    expect(preview.querySelector("script")).toBeNull();
    expect(preview.querySelector("img")).toBeNull();
    expect(preview.querySelector('a[href^="javascript"]')).toBeNull();
    expect(preview.textContent).toContain("<script>alert(2)</script>");
  });

  test("a title with markup is text in the list", async () => {
    routes["GET blog"] = () => ({ payload: { docs: [{ ...LIST[0], title: "<b>bold</b><img src=x onerror=alert(1)>" }], hasNextPage: false } });
    const element = create();
    await vi.waitFor(() => expect(button(element, "<b>bold</b><img src=x onerror=alert(1)>")).toBeTruthy());
    expect(shadow(element).querySelector("table img, [role='grid'] img, b")).toBeNull();
  });
});
