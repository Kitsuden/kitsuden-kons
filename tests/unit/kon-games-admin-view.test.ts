/**
 * kon-games' admin view in a real DOM
 * ============================================================================
 *
 * The game library's desk (counts, games, collections, platforms, tags) used to be drawn by the
 * panel (GamesView.svelte in the core). The kon ships it now as a Web Component
 * (`kons/kon-games/admin-src/`), and what the admin loads is its BUILD
 * (`admin/collections.js`, `<games-collections>`): that is what is mounted here, so a stale or
 * broken build fails these tests. Nothing here talks to a database: `fetch` is faked.
 *
 * What is pinned down:
 *
 *   1. The data renders: the counts, the collections (the tab the "Collections" view opens on),
 *      the games, platforms and tags in their tabs; a name is painted as text.
 *   2. Editing a collection sends PATCH /api/games/collections/:id with title, slug and order;
 *      creating one sends title and slug; featuring a game sends PATCH /api/games/:id.
 *   3. Deleting asks first, and cancelling deletes nothing; a dialog with unsaved changes asks
 *      before it closes.
 *   4. A server error is shown with its message, not as an empty list.
 *   5. The view's own sources never use `{@html}` or `innerHTML`.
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

/** jsdom has no Web Animations, and Svelte's transitions call `element.animate()`. */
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
const ADMIN_SRC = resolve(ROOT, "kons/kon-games/admin-src");
const TAG = "games-collections";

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

const COLLECTION = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Indie Gems",
  slug: "indie-gems",
  displayOrder: 2,
  games: [{ id: "g1" }, { id: "g2" }],
};

const GAME = {
  id: "22222222-2222-4222-8222-222222222222",
  title: "Hollow Knight",
  slug: "hollow-knight",
  status: "published",
  developer: "Team Cherry",
  releaseDate: "2017-02-24",
  metacriticScore: 87,
  isFeaturedOnHome: false,
  coverArtId: "33333333-3333-4333-8333-333333333333",
};

const page = (docs: unknown[], totalDocs = docs.length) => ({
  docs,
  totalDocs,
  totalPages: Math.max(1, Math.ceil(totalDocs / 15)),
  page: 1,
  limit: 15,
  hasNextPage: false,
  hasPrevPage: false,
});

// ── Faked fetch ──────────────────────────────────────────────────────────────

type Reply = { status?: number; payload: unknown };
let routes: Record<string, (query: URLSearchParams) => Reply>;
let calls: Array<{ path: string; query: URLSearchParams; method: string; body: unknown; credentials?: string }>;

function stubFetch() {
  calls = [];
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const [rawPath, rawQuery = ""] = String(url).split("?");
    const path = rawPath.replace(/^\/api\//, "");
    const query = new URLSearchParams(rawQuery);
    const method = init?.method ?? "GET";
    calls.push({ path, query, method, body: init?.body ? JSON.parse(String(init.body)) : null, credentials: init?.credentials });
    const handler = routes[`${method} ${path}`];
    const result = handler ? handler(query) : { status: 404, payload: { error: "Not found" } };
    const status = result.status ?? 200;
    const text = JSON.stringify(result.payload);
    return { ok: status < 400, status, text: async () => text, json: async () => result.payload };
  }) as unknown as typeof fetch;
}

const sent = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

// ── Driving the element ──────────────────────────────────────────────────────

type ViewElement = HTMLElement & { context: unknown };

function create(viewId = "collections"): ViewElement {
  const element = document.createElement(TAG) as ViewElement;
  document.body.append(element);
  element.context = { version: 1, konId: "kon-games", viewId, apiBase: "/api", theme: "dark", locale: "en" };
  return element;
}

const shadow = (element: HTMLElement) => element.shadowRoot!;
const text = (element: HTMLElement) => shadow(element).textContent ?? "";

/** Buttons by their visible text. */
const button = (root: ParentNode, name: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.trim() === name)!;

/** The table row that holds this text. */
const row = (element: HTMLElement, contains: string) =>
  Array.from(shadow(element).querySelectorAll<HTMLTableRowElement>("tbody tr")).find((r) =>
    r.textContent?.includes(contains)
  )!;

const openDialog = (element: HTMLElement) => shadow(element).querySelector<HTMLDialogElement>("dialog[open]");

function tab(element: HTMLElement, name: string) {
  Array.from(shadow(element).querySelectorAll<HTMLElement>('[role="tab"]'))
    .find((t) => t.textContent?.includes(name))!
    .click();
}

/** Opens a row's "⋯" menu and picks an item. */
async function rowAction(element: HTMLElement, rowText: string, item: string) {
  const trigger = row(element, rowText).querySelector<HTMLButtonElement>('button[aria-haspopup]')!;
  trigger.click();
  await vi.waitFor(() =>
    expect(Array.from(shadow(element).querySelectorAll('[role="menuitem"]')).some((m) => m.textContent?.trim() === item)).toBe(true)
  );
  Array.from(shadow(element).querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find((m) => m.textContent?.trim() === item)!
    .click();
}

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function mount(viewId?: string) {
  const element = create(viewId);
  await vi.waitFor(() => expect(row(element, "Indie Gems")).toBeTruthy());
  return element;
}

beforeEach(async () => {
  document.body.innerHTML = "";
  routes = {
    "GET games": (q) => {
      // The counts ask for one game per status; the games tab asks for a page.
      if (q.get("limit") === "1") {
        const n = q.get("status") === "published" ? 9 : q.get("status") === "draft" ? 3 : 12;
        return { payload: page([GAME], n) };
      }
      return { payload: page([GAME, { ...GAME, id: "44444444-4444-4444-8444-444444444444", title: "<img src=x onerror=alert(1)>", slug: "x" }]) };
    },
    "GET games/collections": () => ({ payload: { docs: [COLLECTION], totalDocs: 1 } }),
    "GET games/platforms": () => ({
      payload: { docs: [{ id: "p1", name: "PlayStation 5", slug: "ps5", manufacturer: "Sony", shortName: "PS5" }], totalDocs: 1 },
    }),
    "GET games/tags": () => ({
      payload: { docs: [{ id: "t1", name: "RPG", slug: "rpg", color: "#ff00ff", category: "genre" }], totalDocs: 1, hasMore: false },
    }),
  };
  stubFetch();
  // The build registers the custom element on import; the module is cached after the first.
  await import("../../kons/kon-games/admin/collections.js");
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
  test("the counts and the collections, the tab the Collections view opens on", async () => {
    const element = await mount();

    expect(customElements.get(TAG), "the build registers <games-collections>").toBeTruthy();
    await vi.waitFor(() => expect(text(element)).toContain("Total games"));
    for (const [label, value] of [
      ["Total games", "12"],
      ["Published", "9"],
      ["Drafts", "3"],
      ["Collections", "1"],
    ]) {
      expect(text(element)).toContain(label);
      expect(text(element)).toContain(value);
    }

    const collection = row(element, "Indie Gems");
    expect(collection.textContent).toContain("/indie-gems");
    // Its order and how many games it holds.
    expect(Array.from(collection.cells).map((c) => c.textContent?.trim())).toEqual(expect.arrayContaining(["2"]));
    expect(collection.textContent).toContain("2");

    // "New game" goes to the kon's own grid, which opens its create form.
    const newGame = Array.from(shadow(element).querySelectorAll("a")).find((a) => a.textContent?.trim() === "New game")!;
    expect(newGame.getAttribute("href")).toBe("/g/kon-games?create=1");

    // Every call goes to the kon's routes with the browser's cookies, never a token.
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.path.startsWith("games"), call.path).toBe(true);
      expect(call.credentials).toBe("include");
    }
  });

  test("games, platforms and tags in their tabs; a title is painted as text", async () => {
    const element = await mount();

    tab(element, "Games");
    await vi.waitFor(() => expect(row(element, "Hollow Knight")).toBeTruthy());
    const game = row(element, "Hollow Knight");
    expect(game.textContent).toContain("Team Cherry");
    expect(game.textContent).toContain("published");
    expect(game.textContent).toContain("87");
    expect(game.querySelector("img")?.getAttribute("src")).toBe(`/api/media/preset/${GAME.coverArtId}/thumbnail`);
    // The list is asked one page at a time, sorted by the server.
    const list = calls.find((c) => c.path === "games" && c.query.get("limit") === "15")!;
    expect(list.query.get("page")).toBe("1");
    expect(list.query.get("sort")).toBe("title");

    const hostile = row(element, "<img src=x");
    expect(hostile.querySelector("img[src='x']"), "a title never becomes markup").toBeNull();

    tab(element, "Platforms");
    await vi.waitFor(() => expect(row(element, "PlayStation 5")).toBeTruthy());
    expect(row(element, "PlayStation 5").textContent).toContain("Sony");

    tab(element, "Tags");
    await vi.waitFor(() => expect(row(element, "RPG")).toBeTruthy());
    expect(row(element, "RPG").textContent).toContain("#ff00ff");
    expect(row(element, "RPG").textContent).toContain("genre");
  });

  test("a view id that names another tab opens that tab", async () => {
    const element = create("kon-games-platforms");
    await vi.waitFor(() => expect(row(element, "PlayStation 5")).toBeTruthy());
  });
});

// ── Editing ──────────────────────────────────────────────────────────────────

describe("editing", () => {
  test("editing a collection sends its title, slug and order", async () => {
    routes[`PATCH games/collections/${COLLECTION.id}`] = () => ({ payload: { ...COLLECTION, title: "Indie Darlings" } });
    const element = await mount();

    await rowAction(element, "Indie Gems", "Edit");
    await vi.waitFor(() => expect(openDialog(element)).toBeTruthy());
    const dialog = openDialog(element)!;
    const [name, slug] = Array.from(dialog.querySelectorAll<HTMLInputElement>("input"));
    expect(name.value).toBe("Indie Gems");
    expect(slug.value).toBe("indie-gems");
    type(name, "Indie Darlings");

    button(dialog, "Save").click();
    await vi.waitFor(() => expect(sent("PATCH", `games/collections/${COLLECTION.id}`)).toHaveLength(1));
    // Editing keeps the slug it had: only creating derives it from the name.
    expect(sent("PATCH", `games/collections/${COLLECTION.id}`)[0].body).toEqual({
      title: "Indie Darlings",
      slug: "indie-gems",
      displayOrder: 2,
    });
    await vi.waitFor(() => expect(text(element)).toContain("Collection updated"));
    // And the list is read again.
    expect(sent("GET", "games/collections").length).toBeGreaterThan(1);
  });

  test("creating a collection sends title and the slug derived from it", async () => {
    routes["POST games/collections"] = () => ({ status: 201, payload: { id: "new", title: "Co-op Nights", slug: "co-op-nights" } });
    const element = await mount();

    button(shadow(element), "New collection").click();
    await vi.waitFor(() => expect(openDialog(element)).toBeTruthy());
    const dialog = openDialog(element)!;
    const [name, slug] = Array.from(dialog.querySelectorAll<HTMLInputElement>("input"));
    type(name, "Co-op Nights");
    await vi.waitFor(() => expect(slug.value).toBe("co-op-nights"));

    button(dialog, "Create").click();
    await vi.waitFor(() => expect(sent("POST", "games/collections")).toHaveLength(1));
    expect(sent("POST", "games/collections")[0].body).toEqual({ title: "Co-op Nights", slug: "co-op-nights" });
    await vi.waitFor(() => expect(text(element)).toContain("Collection created"));
  });

  test("featuring a game sends PATCH /api/games/:id", async () => {
    routes[`PATCH games/${GAME.id}`] = () => ({ payload: { ...GAME, isFeaturedOnHome: true } });
    const element = await mount();
    tab(element, "Games");
    await vi.waitFor(() => expect(row(element, "Hollow Knight")).toBeTruthy());

    row(element, "Hollow Knight")
      .querySelector<HTMLInputElement>('input[aria-label="Feature Hollow Knight on the home page"]')!
      .click();
    await vi.waitFor(() => expect(sent("PATCH", `games/${GAME.id}`)).toHaveLength(1));
    expect(sent("PATCH", `games/${GAME.id}`)[0].body).toEqual({ isFeaturedOnHome: true });
    await vi.waitFor(() => expect(text(element)).toContain('"Hollow Knight" featured'));
  });

  test("a dialog with changes asks before it closes", async () => {
    const element = await mount();
    button(shadow(element), "New collection").click();
    await vi.waitFor(() => expect(openDialog(element)).toBeTruthy());
    type(openDialog(element)!.querySelector<HTMLInputElement>("input")!, "Half typed");

    shadow(element).querySelector<HTMLButtonElement>('dialog[open] button[aria-label="Close"]')!.click();
    await vi.waitFor(() => expect(text(element)).toContain("Discard the changes?"));
    expect(sent("POST", "games/collections")).toHaveLength(0);
  });
});

// ── Destructive actions ──────────────────────────────────────────────────────

describe("deleting asks first", () => {
  test("a collection is deleted only after the confirmation", async () => {
    routes[`DELETE games/collections/${COLLECTION.id}`] = () => ({ payload: { success: true, id: COLLECTION.id } });
    const element = await mount();

    await rowAction(element, "Indie Gems", "Delete");
    await vi.waitFor(() => expect(text(element)).toContain('Delete "Indie Gems"?'));
    expect(sent("DELETE", `games/collections/${COLLECTION.id}`)).toHaveLength(0);

    button(openDialog(element)!, "Delete").click();
    await vi.waitFor(() => expect(sent("DELETE", `games/collections/${COLLECTION.id}`)).toHaveLength(1));
    await vi.waitFor(() => expect(text(element)).toContain("Collection deleted"));
  });

  test("cancelling deletes nothing", async () => {
    const element = await mount();
    tab(element, "Games");
    await vi.waitFor(() => expect(row(element, "Hollow Knight")).toBeTruthy());

    await rowAction(element, "Hollow Knight", "Delete");
    await vi.waitFor(() => expect(text(element)).toContain('Delete "Hollow Knight"?'));
    button(openDialog(element)!, "Cancel").click();

    await new Promise((r) => setTimeout(r, 20));
    expect(sent("DELETE", `games/${GAME.id}`)).toHaveLength(0);
  });
});

// ── Errors ───────────────────────────────────────────────────────────────────

describe("server errors are shown", () => {
  test("a list that fails shows the message, not an empty list", async () => {
    routes["GET games/collections"] = () => ({ status: 500, payload: { error: "Database unavailable" } });
    const element = create();

    await vi.waitFor(() => expect(text(element)).toContain("Database unavailable"));
    expect(text(element)).not.toContain("No collections yet");
    expect(button(shadow(element), "Retry"), "the error offers a retry").toBeTruthy();
  });

  test("an edit the server refuses shows its message", async () => {
    routes[`PATCH games/collections/${COLLECTION.id}`] = () => ({
      status: 403,
      payload: { error: "Forbidden", message: "Only the team can edit a collection" },
    });
    const element = await mount();

    await rowAction(element, "Indie Gems", "Edit");
    await vi.waitFor(() => expect(openDialog(element)).toBeTruthy());
    button(openDialog(element)!, "Save").click();

    await vi.waitFor(() => expect(text(element)).toContain("Only the team can edit a collection"));
    expect(text(element)).toContain('Could not update "Indie Gems"');
    // The dialog stays open with what was typed.
    expect(openDialog(element)).toBeTruthy();
  });
});

// ── Sources ──────────────────────────────────────────────────────────────────

test("nothing written by a user goes through innerHTML", () => {
  // Comments are stripped first, so a note that names the rule does not trip it.
  const code = viewSources()
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  expect(code.match(/\{@html/g) ?? [], "the view cannot paint anything with {@html}").toHaveLength(0);
  expect(code.match(/innerHTML/g) ?? [], "the view cannot write innerHTML").toHaveLength(0);
});
