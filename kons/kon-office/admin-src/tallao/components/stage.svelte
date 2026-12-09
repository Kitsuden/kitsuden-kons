<!--
  tallao — Stage
  A fixed-size scene that fits the width it is given: a floor plan, a pixel-art room, a board
  game, a seating chart. Its children are laid out in the scene's own units (`width` × `height`,
  with `position: absolute` and px), and the stage scales all of it at once to the space there is.
  - `pixelated` keeps pixel art crisp: the scale snaps to a whole number whenever it is 1 or more,
    and the scene is centred in the width left over.
  - `zoomable` adds zoom in, zoom out and fit buttons (`tools`: at the top corner or the bottom), Ctrl/⌘ + wheel to zoom, drag to move a
    zoomed scene, and keys while the stage has focus: + and − zoom, 0 fits, the arrows move.
    A drag never clicks what it started on.
  - `overlay` is drawn over the scene at the page's size, not scaled: a ticker, a legend.
  - The scene carries its current scale in `--ta-stage-scale`: a label in it can undo it
    (`transform: scale(calc(1 / var(--ta-stage-scale)))`) to keep the page's text size while it
    moves with the scene, zoomed or not.
  - The stage is a group named by `label` (default "Scene"). It says nothing of its own: the
    things in it carry their names (a button per character, a caption per marker).
  - Motion: zoom and pan follow the pointer and keys at once, with no animation of their own.
-->
<script lang="ts">
  import { untrack, type Snippet } from "svelte";

  import { useLabels } from "$lib/i18n";
  import { cn } from "$lib/utils";

  import Button from "./button.svelte";

  const L = useLabels();

  interface Props {
    /** The scene's width, in its own units. */
    width: number;
    /** The scene's height, in its own units. */
    height: number;
    /** The group's name (default "Scene"). */
    label?: string;
    /** Snap the scale to whole numbers from 1 up, for crisp pixel art. */
    pixelated?: boolean;
    /** Zoom buttons, Ctrl/⌘ + wheel, drag and keys. */
    zoomable?: boolean;
    /** The most it zooms in, as a multiple of the fitted scale. */
    maxZoom?: number;
    /** Where the zoom buttons sit: the top or the bottom corner at the end of the line. */
    tools?: "top" | "bottom";
    /** The scene, laid out in its own units. */
    children: Snippet;
    /** Over the scene, at the page's size. */
    overlay?: Snippet;
    class?: string;
    /** Any other attribute goes to the root element. */
    [key: string]: unknown;
  }

  const {
    width,
    height,
    label,
    pixelated = false,
    zoomable = false,
    maxZoom = 3,
    tools = "top",
    children,
    overlay,
    class: className = "",
    ...rest
  }: Props = $props();

  let boxWidth = $state(0);
  let zoom = $state(1);
  let pan = $state({ x: 0, y: 0 });

  /** The scale at which the whole scene fits the width. */
  const fit = $derived.by(() => {
    if (boxWidth <= 0 || width <= 0) return 1;
    const raw = boxWidth / width;
    return pixelated && raw >= 1 ? Math.floor(raw) : raw;
  });
  const viewW = $derived(width * fit);
  const viewH = $derived(height * fit);

  function clamp(p: { x: number; y: number }, z = zoom) {
    const cw = width * fit * z;
    const ch = height * fit * z;
    return {
      x: Math.min(0, Math.max(viewW - cw, p.x)),
      y: Math.min(0, Math.max(viewH - ch, p.y)),
    };
  }

  /** Zooms keeping the point (in the view's px) where it is; the centre by default. */
  export function zoomTo(next: number, at: { x: number; y: number } = { x: viewW / 2, y: viewH / 2 }) {
    const z = Math.min(maxZoom, Math.max(1, next));
    const s0 = fit * zoom;
    const s1 = fit * z;
    const cx = (at.x - pan.x) / s0;
    const cy = (at.y - pan.y) / s0;
    zoom = z;
    pan = clamp({ x: at.x - cx * s1, y: at.y - cy * s1 }, z);
  }

  /** Back to the whole scene. */
  export function reset() {
    zoom = 1;
    pan = { x: 0, y: 0 };
  }

  // The fitted scale changed (a resize): keep the pan inside the scene.
  $effect(() => {
    void fit;
    untrack(() => (pan = clamp(pan)));
  });

  // ── Drag to move a zoomed scene ────────────────────────────────────────────
  let drag: { id: number; x: number; y: number; from: { x: number; y: number }; moved: boolean } | null = null;
  let swallowClick = false;

  function down(e: PointerEvent) {
    if (!zoomable || zoom <= 1 || e.button !== 0) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, from: pan, moved: false };
  }
  function move(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    }
    pan = clamp({ x: drag.from.x + dx, y: drag.from.y + dy });
  }
  function up(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.id) return;
    swallowClick = drag.moved;
    drag = null;
  }
  function click(e: MouseEvent) {
    // A drag that ends on a button must not press it.
    if (swallowClick) {
      e.stopPropagation();
      e.preventDefault();
      swallowClick = false;
    }
  }

  function keydown(e: KeyboardEvent) {
    if (!zoomable || e.target !== e.currentTarget) return;
    const step = 40;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [step, 0],
      ArrowRight: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    if (e.key === "+" || e.key === "=") zoomTo(zoom * 1.5);
    else if (e.key === "-" || e.key === "_") zoomTo(zoom / 1.5);
    else if (e.key === "0") reset();
    else if (moves[e.key] && zoom > 1) pan = clamp({ x: pan.x + moves[e.key][0], y: pan.y + moves[e.key][1] });
    else return;
    e.preventDefault();
  }

  /** Ctrl/⌘ + wheel zooms at the pointer; a plain wheel scrolls the page as always. */
  function wheel(node: HTMLElement) {
    const on = (e: WheelEvent) => {
      if (!zoomable || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const box = node.getBoundingClientRect();
      zoomTo(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), { x: e.clientX - box.left, y: e.clientY - box.top });
    };
    node.addEventListener("wheel", on, { passive: false });
    return () => node.removeEventListener("wheel", on);
  }
</script>

<div {...rest} class={cn("ta-stage", pixelated && "ta-stage--pixelated", className)} bind:clientWidth={boxWidth}>
  <!-- A zoomable stage takes focus for its keys (+, −, 0, arrows) and drags with the pointer; the
       buttons do the same for anyone who cannot use them. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="ta-stage-view"
    class:ta-stage-view--zoomed={zoom > 1}
    role="group"
    aria-label={label ?? L.stage}
    tabindex={zoomable ? 0 : undefined}
    style:width={boxWidth > 0 ? `${viewW}px` : undefined}
    style:height={boxWidth > 0 ? `${viewH}px` : undefined}
    style:aspect-ratio={boxWidth > 0 ? undefined : `${width} / ${height}`}
    data-zoom={zoom}
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onpointercancel={up}
    onclickcapture={click}
    onkeydown={keydown}
    {@attach wheel}
  >
    <div
      class="ta-stage-scene"
      style:width="{width}px"
      style:height="{height}px"
      style:transform="translate({pan.x}px, {pan.y}px) scale({fit * zoom})"
      style:--ta-stage-scale={fit * zoom}
    >
      {@render children()}
    </div>
    {#if overlay}<div class="ta-stage-overlay">{@render overlay()}</div>{/if}
    {#if zoomable}
      <div class="ta-stage-tools ta-stage-tools--{tools}">
        <Button variant="secondary" size="icon" ariaLabel={L.stageZoomIn} disabled={zoom >= maxZoom} onclick={() => zoomTo(zoom * 1.5)}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
        </Button>
        <Button variant="secondary" size="icon" ariaLabel={L.stageZoomOut} disabled={zoom <= 1} onclick={() => zoomTo(zoom / 1.5)}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10" /></svg>
        </Button>
        <Button variant="secondary" size="icon" ariaLabel={L.stageFit} disabled={zoom <= 1} onclick={reset}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" /></svg>
        </Button>
      </div>
    {/if}
  </div>
</div>

<style>
  .ta-stage {
    position: relative;
    width: 100%;
    min-width: 0;
  }
  .ta-stage-view {
    position: relative;
    margin-inline: auto;
    max-width: 100%;
    overflow: hidden;
    border-radius: var(--ta-radius-lg, 0.75rem);
    touch-action: pan-y;
  }
  .ta-stage-view--zoomed {
    cursor: grab;
    touch-action: none;
  }
  .ta-stage-view:focus-visible {
    outline: 2px solid rgb(var(--ta-accent));
    outline-offset: 2px;
  }
  .ta-stage-scene {
    position: absolute;
    top: 0;
    left: 0;
    transform-origin: 0 0;
  }
  .ta-stage--pixelated .ta-stage-scene {
    image-rendering: pixelated;
  }
  .ta-stage-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .ta-stage-overlay > :global(*) {
    pointer-events: auto;
  }
  .ta-stage-tools {
    position: absolute;
    inset-inline-end: 0.5rem;
    display: flex;
    gap: 0.25rem;
  }
  .ta-stage-tools--top {
    top: 0.5rem;
  }
  .ta-stage-tools--bottom {
    bottom: 0.5rem;
  }
  /* The zoom buttons and the focusable view: 44px targets on a touch screen. */
  @media (pointer: coarse) {
    .ta-stage-tools :global(.ta-btn) {
      min-width: 2.75rem;
      min-height: 2.75rem;
    }
    .ta-stage-view {
      min-height: 2.75rem;
    }
  }
  .ta-stage-tools svg {
    width: 1rem;
    height: 1rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
</style>
