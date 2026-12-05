<!--
  The frame of an admin view: the theme scope, a status strip, the sections one under another
  with one gap, and the Toaster every result of an action goes to.

  The panel draws the page title and the breadcrumb above a kon's view, so a view starts at its
  strip and then its sections: each is a Panel whose title is an h2, and headings inside a section
  are h3.

  The strip is the view's instrument line: whether its data is in sync and how long ago it was
  read, LIVE when the view drives something on air, and the keyboard: R refreshes, the view's own
  keys (N for "new"…), j/k/Enter/x walk the rows of every table, and the Shortcuts button lists
  them. "?", "/" and "g" + letter stay the panel's. `loads` are the view's createLoad()s; with
  `autoRefresh` (seconds) the view reloads itself while the tab is visible.

  The rest of this file is the look every kon view shares: one type scale (`--kon-text-*`),
  quiet surfaces, tabular figures, a plain focus ring, rows the keyboard can hold, and one short
  fade for what comes in (none with reduced motion). Colours are only the panel's tokens (`--ta-*`
  from `--kitsuden-*`), so light and dark both work.
-->
<script lang="ts">
  import { ShortcutList, SyncStatus, ThemeScope, Toaster, type ShortcutItem } from "$lib/components";
  import { setContext, type Snippet } from "svelte";

  import ConfirmHost from "./ConfirmHost.svelte";
  import { activeRow, clearRow, isTyping, moveRow, openRow, ROW_KEYS, toggleRow, type Shortcut } from "./keys";
  import { LOADS, type Load, type LoadRegistry } from "./load.svelte";

  const {
    loads = [],
    onRefresh,
    autoRefresh = 0,
    live = false,
    shortcuts = [],
    children,
  }: {
    /** Loads of the root component (the ones its sections create register by themselves). */
    loads?: Load[];
    /** What R and the strip's refresh button do; by default, reload every load. */
    onRefresh?: () => unknown;
    /** Seconds between automatic refreshes while the tab is visible; 0 is off. */
    autoRefresh?: number;
    /** The view controls something on air: the strip says LIVE (or this text). */
    live?: boolean | string;
    /** The view's own keys, listed first in the shortcuts sheet. */
    shortcuts?: Shortcut[];
    children: Snippet;
  } = $props();

  let registered = $state.raw<Load[]>([]);
  setContext<LoadRegistry>(LOADS, {
    add(load) {
      registered = [...registered, load];
      return () => (registered = registered.filter((l) => l !== load));
    },
  });
  // A load nobody started yet (a section that is not in use) does not hold the strip on "Loading".
  const all = $derived([...new Set([...loads, ...registered])].filter((l) => l.started));

  let strip = $state<HTMLElement>();
  let helpOpen = $state(false);

  let lastG = 0;

  const anyError = $derived(all.some((l) => l.error !== null));
  const firstLoad = $derived(all.some((l) => l.loading));
  const syncing = $derived(all.some((l) => l.refreshing || l.retrying));
  const updatedAt = $derived(
    all.reduce<number | null>(
      (min, l) => (l.updatedAt === null ? min : min === null ? l.updatedAt : Math.min(min, l.updatedAt)),
      null
    )
  );

  const phase = $derived<"error" | "loading" | "syncing" | "ready">(
    anyError ? "error" : firstLoad ? "loading" : syncing ? "syncing" : "ready"
  );

  function visible() {
    return !!strip && strip.offsetParent !== null;
  }

  function root(): ParentNode | null {
    return (strip?.getRootNode() as ParentNode | undefined) ?? null;
  }

  const canRefresh = $derived(!!onRefresh || all.length > 0);

  // The sheet: the view's own keys, R, the row keys every view has, and the panel's "?".
  const sheet = $derived<ShortcutItem[]>([
    ...shortcuts.map((s) => ({ keys: [s.key.length === 1 ? s.key.toUpperCase() : s.key], label: s.label })),
    ...(canRefresh && !shortcuts.some((s) => s.key === "r") ? [{ keys: ["R"], label: "Refresh" }] : []),
    ...ROW_KEYS.map((r) => ({ keys: r.keys.map((k) => (k.length === 1 ? k.toUpperCase() : k)), label: r.label, alternatives: true, group: "Rows" })),
    { keys: ["?"], label: "The panel's shortcuts", group: "Panel" },
  ]);

  async function refresh() {
    if (onRefresh) await onRefresh();
    else await Promise.all(all.map((l) => l.load()));
  }

  $effect(() => {
    if (!autoRefresh || !canRefresh) return;
    const timer = setInterval(() => {
      if (document.hidden || !visible() || helpOpen || phase === "loading" || phase === "syncing") return;
      void refresh();
    }, autoRefresh * 1000);
    return () => clearInterval(timer);
  });

  function onkeydown(e: KeyboardEvent) {
    if (!visible() || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape") {
      if (helpOpen) helpOpen = false;
      else {
        const r = root();
        if (r) clearRow(r);
      }
      return;
    }
    if (isTyping(e)) return;
    // "g" then a letter is the panel's jump to a section; "?" and "/" are the panel's too.
    const afterG = Date.now() - lastG < 1200;
    if (e.key === "g") lastG = Date.now();
    if (afterG || e.key === "?" || e.key === "/") return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const own = shortcuts.find((s) => s.key === key);
    if (own) {
      e.preventDefault();
      own.run();
      return;
    }
    if (key === "r" && canRefresh) {
      e.preventDefault();
      void refresh();
      return;
    }
    const r = root();
    if (!r) return;
    const held = activeRow(r);
    // A button, a link or a menu trigger keeps Enter and the arrows: they open its own menu, not
    // the held row. j and k still move.
    const target = e.composedPath()[0];
    // ...except what opens the held row, where moveRow puts the focus (its "⋯" menu and its
    // checkbox stay their own).
    const opensHeld = target instanceof Element && !!target.closest("[data-hud-active]") && !target.closest("[aria-haspopup], .ta-datatable-check");
    const onControl =
      target instanceof Element &&
      !opensHeld &&
      !!target.closest("button, a[href], summary, select, [role='button'], [role='menuitem'], [role='tab'], [aria-haspopup]");
    if (onControl && (key === "Enter" || key === "ArrowDown" || key === "ArrowUp")) return;
    if (key === "j" || (key === "ArrowDown" && held)) {
      if (moveRow(r, 1)) e.preventDefault();
    } else if (key === "k" || (key === "ArrowUp" && held)) {
      if (moveRow(r, -1)) e.preventDefault();
    } else if (key === "Enter" && held) {
      if (openRow(held)) e.preventDefault();
    } else if (key === "x" && held) {
      if (toggleRow(held)) e.preventDefault();
    }
  }
</script>

<svelte:window {onkeydown} />

<ThemeScope class="kon-view">
  <div class="hud-strip" bind:this={strip}>
    <SyncStatus
      status={phase}
      {updatedAt}
      {live}
      onRefresh={canRefresh ? refresh : undefined}
      refreshKey={canRefresh ? "R" : undefined}
    >
      {#snippet actions()}
        <button
          type="button"
          class="hud-key"
          aria-label="Keyboard shortcuts of this view"
          aria-expanded={helpOpen}
          aria-controls="hud-help"
          onclick={() => (helpOpen = !helpOpen)}
        >
          <kbd aria-hidden="true">?</kbd><span>Shortcuts</span>
        </button>
      {/snippet}
    </SyncStatus>
    {#if helpOpen}
      <div class="hud-help" id="hud-help" role="dialog" aria-label="Keyboard shortcuts">
        <ShortcutList shortcuts={sheet} ariaLabel="Keyboard shortcuts of this view" />
      </div>
    {/if}
  </div>
  {@render children()}
  <Toaster />
  <ConfirmHost />
</ThemeScope>

<style>
  /* ── Frame ─────────────────────────────────────────────────────────────── */
  :global(.kon-view) {
    /* The type scale of every kon view: meta, controls and body, then headings. Nothing is
       under 13px; weights are 400 and 500 only (size carries a heading, not bold); labels are
       sentence case and untracked. tallao's own parts follow through --ta-weight-*,
       --ta-label-* and --ta-text-xs, which the panel sets and which cross the shadow root. */
    --kon-text-xs: 0.8125rem;
    --ta-weight-strong: 500;
    --ta-weight-bold: 500;
    --ta-label-case: none;
    --ta-label-tracking: 0;
    --ta-text-xs: 0.8125rem;
    --kon-text-sm: 0.875rem;
    --kon-text-md: 1rem;
    --kon-text-lg: 1.25rem;
    --kon-text-xl: 1.5rem;

    --hud-lit: rgb(var(--ta-text) / 0.06);
    /* tallao's motion tokens by what the movement does (tallao#18), these values until they exist. */
    --hud-ease: var(--ta-ease-move, cubic-bezier(0.2, 0.8, 0.2, 1));
    --hud-move: var(--ta-duration-move, 200ms);
    /* What comes in (a section, a tab, the shortcuts sheet) only fades in: no slide, no stagger. */
    --hud-fade: 200ms;

    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
    font-variant-numeric: tabular-nums;
    /* The pinned actions column of a DataTable sits on a card here, not on the page. */
    --ta-table-sticky-bg: rgb(var(--ta-surface));
  }

  /* A section never widens the page: what is too wide for it (a table) scrolls inside it. */
  :global(.kon-view > *) {
    min-width: 0;
    max-width: 100%;
  }

  /* ── Surfaces ──────────────────────────────────────────────────────────── */
  :global(.kon-view .ta-card) {
    position: relative;
    /* Tints of the text colour, not --ta-elevated (the border grey on the light theme, where it
       drew a grey band over every card), and shadows soft enough for a light page too. */
    background:
      linear-gradient(180deg, rgb(var(--ta-text) / 0.025), transparent 9rem),
      rgb(var(--ta-surface));
    box-shadow:
      inset 0 1px 0 var(--hud-lit),
      0 1px 2px rgb(0 0 0 / 0.1),
      0 10px 28px -20px rgb(0 0 0 / 0.35);
    animation: hud-fade var(--hud-fade) ease-out both;
  }

  @keyframes -global-hud-fade {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  /* ── Subheadings and codes, once for every view ────────────────────────── */
  /* `:where` keeps these at the weight of one class, so a section's own rule still wins. */
  :global(.kon-view :where(h3, .sub)) {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }
  :global(.kon-view :where(.sub)) {
    margin: 0.5rem 0 0;
  }
  :global(.kon-view :where(code, .hud-mono)) {
    font-family: var(--ta-font-mono);
    font-size: max(0.875em, var(--kon-text-xs));
    font-variant-numeric: tabular-nums slashed-zero;
  }
  :global(.kon-view .ta-table th) {
    font-size: var(--kon-text-xs);
    text-transform: none;
    letter-spacing: 0;
  }

  /* ── Rows: hover, and the row the keyboard holds ───────────────────────── */
  :global(.kon-view .ta-table tbody tr) {
    transition:
      background-color var(--hud-move) var(--hud-ease),
      box-shadow var(--hud-move) var(--hud-ease);
  }
  @media (hover: hover) and (pointer: fine) {
    :global(.kon-view .ta-table tbody tr:hover) {
      background: rgb(var(--ta-text) / 0.035);
    }
  }
  :global(.kon-view .ta-table tbody tr[data-hud-active]),
  :global(.kon-view [data-hud-row][data-hud-active]) {
    background: rgb(var(--ta-accent) / 0.1);
    box-shadow: inset 2px 0 0 rgb(var(--ta-accent));
  }
  :global(.kon-view [data-hud-row]) {
    scroll-margin-block: 4rem;
    transition:
      background-color var(--hud-move) var(--hud-ease),
      box-shadow var(--hud-move) var(--hud-ease);
  }

  /* ── Focus: a plain ring on every control; the element keeps its own shadow ── */
  :global(.kon-view :focus-visible) {
    outline: 2px solid rgb(var(--ta-accent));
    outline-offset: 2px;
  }

  /* Checkboxes a pointer can hit (WCAG 2.2 target size, with the cell's spacing). */
  :global(.kon-view input[type="checkbox"]) {
    inline-size: 1.125rem;
    block-size: 1.125rem;
    accent-color: rgb(var(--ta-accent));
    cursor: pointer;
  }

  /* A field inside a table cell keeps a width it can be read at; the table scrolls sideways. */
  :global(.kon-view .ta-table td .ta-input),
  :global(.kon-view .ta-table td .ta-select) {
    min-width: 6.5rem;
  }
  :global(.kon-view .ta-table td .ta-input[type="number"]) {
    min-width: 4.5rem;
  }

  /* What a tab brings in fades in where it is. */
  :global(.kon-view .ta-tabs-panel > *) {
    animation: hud-fade var(--hud-fade) ease-out both;
  }

  /* Buttons answer the press. */
  :global(.kon-view .ta-btn:active:not(:disabled)) {
    transform: translateY(1px);
  }

  /* ── Status strip: tallao's SyncStatus ─────────────────────────────────── */
  .hud-strip {
    position: relative;
    z-index: 2;
  }
  .hud-strip :global(.ta-sync) {
    border-radius: var(--ta-radius-lg);
    box-shadow: inset 0 1px 0 var(--hud-lit);
  }

  .hud-key {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 1.75rem;
    padding: 0 0.5rem;
    border: 0;
    border-radius: var(--ta-radius-sm);
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    transition:
      background-color var(--hud-move) var(--hud-ease),
      color var(--hud-move) var(--hud-ease);
  }
  @media (hover: hover) and (pointer: fine) {
    .hud-key:hover:not(:disabled) {
      background: rgb(var(--ta-text) / 0.06);
      color: rgb(var(--ta-text));
    }
  }
  .hud-key:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .hud-key kbd {
    display: inline-grid;
    place-items: center;
    min-width: 1.375rem;
    height: 1.375rem;
    padding: 0 0.3125rem;
    border: 1px solid rgb(var(--ta-border));
    border-bottom-width: 2px;
    border-radius: var(--ta-radius-sm);
    background: rgb(var(--ta-elevated) / 0.6);
    font-size: var(--kon-text-xs);
    line-height: 1;
  }

  /* The shortcuts sheet: an opaque raised surface, nothing seen through it. */
  .hud-help {
    position: absolute;
    z-index: 30;
    top: calc(100% + 0.375rem);
    right: 0;
    width: min(22rem, 100%);
    padding: 0.75rem;
    /* The panel's floating material (the same --ta-float-* tokens tallao's popover reads). */
    border: 1px solid rgb(var(--ta-float-edge, var(--ta-border)) / var(--ta-float-edge-alpha, 1));
    border-radius: var(--ta-radius-lg);
    background: rgb(var(--ta-float, var(--ta-elevated)) / var(--ta-float-alpha, 1));
    -webkit-backdrop-filter: blur(var(--ta-float-blur, 0px));
    backdrop-filter: blur(var(--ta-float-blur, 0px));
    box-shadow: var(--ta-float-ring, 0 0 #0000), 0 18px 48px -16px rgb(0 0 0 / 0.6);
    color: rgb(var(--ta-text));
    animation: hud-fade var(--hud-fade) ease-out both;
  }

  @media (max-width: 480px) {
    .hud-key span,
    .hud-strip :global(.ta-sync-btn span) {
      display: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    :global(.kon-view *),
    :global(.kon-view *::before),
    :global(.kon-view *::after) {
      animation-duration: 1ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: 1ms !important;
    }
  }
</style>
