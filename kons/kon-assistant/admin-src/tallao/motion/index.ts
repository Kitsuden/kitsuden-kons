/**
 * tallao — motion
 *
 * A small library of transitions for the cases an application needs, on the kit's motion
 * tokens (`--ta-duration-*`, `--ta-ease-*` in tokens.css). Three kinds of thing:
 *
 *   Svelte transitions      <div transition:rise>            fade, rise, scaleIn, slide, collapse
 *                           <li in:rise={stagger(i)}>        stagger (a delay per index)
 *                           const [send, receive] = crossfade()   an item that moves between lists
 *   Attachments             <button {@attach press()}>       press, shimmer, rollNumber,
 *                           <div {@attach tabIndicator(...)}  tabIndicator, drawCheck, impact
 *   Functions               shake(node), viewTransition(update), themeTransition(update, opts),
 *                           depthTransition(update, opts), confetti(opts), playImpact(el),
 *                           prefersReducedMotion()
 *   The motion level        motionLevel(), setMotionLevel(level), ambientMotion(), motion.level
 *                           ("full" | "calm" | "reduce": an effects setting for the person)
 *
 * Rules every piece keeps:
 * - Reduced motion (the system setting, or `data-tallao-motion="reduce"` on <html>) turns the
 *   movement off: transitions last 0 ms, attachments do nothing, the final state is still set.
 *   `data-tallao-motion="calm"` keeps all of that and stills only the ambient loops.
 * - Short and interruptible: 120–240 ms, opacity and transform only (no layout), except
 *   `collapse`, which animates height because that is its job.
 * - SSR-safe: nothing here touches `window` or `document` when imported or on the server
 *   (transitions and attachments only run in the browser).
 * - No dependency: Svelte's transition contract and the Web Animations API.
 *
 * Page-wide transitions run inside a View Transition when the browser has them and motion is on,
 * and otherwise just run the update:
 * - `themeTransition` reveals a new theme from a point: "circle", "ink" (a ragged edge), "fade",
 *   or "pour" (a liquid blob that wobbles out from the point and runs downward like something
 *   poured; where pseudo-element animations are missing it falls back to the circle).
 * - `depthTransition` flies the old page back into the screen and brings the new one forward
 *   (CSS 3D: perspective, translateZ and a blur), or the other way round with
 *   `direction: "back"`: for a route change that goes deeper or returns. Its CSS lives in
 *   `tallao/base.css`, scoped by `data-ta-depth-transition` on <html>.
 * - `confetti()` is not a transition but a one-shot burst on a canvas laid over the page; it
 *   answers the person, so it plays at "calm" and is skipped under reduced motion.
 */
import { createSubscriber } from "svelte/reactivity";
import { crossfade as svelteCrossfade, type CrossfadeParams, type TransitionConfig } from "svelte/transition";

/**
 * The kit's durations in ms; the same as `--ta-duration-*`. `enter`, `exit` and `move` are
 * by what the movement does: arriving takes a little longer, leaving is quicker, moving from
 * one place to another is the longest. The transitions below pick `enter` or `exit` from
 * their direction (`in:` / `out:` / `transition:`) unless a `duration` is given.
 */
export const DURATION = { fast: 120, base: 180, slow: 240, enter: 200, exit: 150, move: 240 } as const;

/** The kit's easings as CSS, for the Web Animations API; the same as `--ta-ease-*`. */
export const EASE = {
  enter: "cubic-bezier(0.16, 1, 0.3, 1)",
  exit: "cubic-bezier(0.7, 0, 0.84, 0)",
  move: "cubic-bezier(0.65, 0, 0.35, 1)",
  out: "cubic-bezier(0.16, 1, 0.3, 1)",
  inOut: "cubic-bezier(0.65, 0, 0.35, 1)",
  spring:
    "linear(0, 0.009, 0.035 2.1%, 0.141 4.4%, 0.723 12.9%, 0.938 16.7%, 1.017, 1.077, 1.121, 1.149 24.3%, 1.159, 1.163, 1.161, 1.154 29.9%, 1.129 32.8%, 1.051 39.6%, 1.017 43.1%, 0.991, 0.977 51%, 0.974 53.8%, 0.975 57.1%, 0.997 69.8%, 1.003 76.9%, 1.004 83.8%, 1)",
} as const;

type Speed = keyof typeof DURATION | number;
const ms = (speed: Speed | undefined, fallback: Speed) => {
  const value = speed ?? fallback;
  return typeof value === "number" ? value : DURATION[value];
};

/** The curve of `--ta-ease-out` as a function (cubic-bezier(0.16, 1, 0.3, 1) is close to 1 - (1 - t)^5). */
export const easeOut = (t: number) => 1 - Math.pow(1 - t, 5);
/** The curve of `--ta-ease-exit` as a function (cubic-bezier(0.7, 0, 0.84, 0) is close to t^5). */
export const easeIn = (t: number) => Math.pow(t, 5);
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/**
 * Whether movement is off: the system's "reduce motion", or `data-tallao-motion="reduce"` on
 * <html> (`"full"` or `"calm"` there overrides the system). On the server it answers true:
 * nothing moves.
 */
export function prefersReducedMotion(): boolean {
  return motionLevel() === "reduce";
}

/**
 * How much moves, as an app setting a person can choose (an "effects" menu):
 * - `"full"`: everything, including ambient loops nobody asked for (a beam running along a
 *   line, a floating scene drifting, a live dot pulsing, an aurora border turning);
 * - `"calm"`: what answers the person still moves (a menu opening, a tab sliding, a toast
 *   arriving, a spinner while something loads); ambient loops stand still;
 * - `"reduce"`: nothing moves, as with the system's "reduce motion".
 * `"calm"` is the pause control WCAG 2.2.2 asks for when motion starts by itself and lasts.
 */
export type MotionLevel = "full" | "calm" | "reduce";

const LEVELS: readonly MotionLevel[] = ["full", "calm", "reduce"];

/**
 * The level in force: `data-tallao-motion` on <html> when the app set one (it wins over the
 * system either way), otherwise `"reduce"` when the system asks for reduced motion and `"full"`
 * when it does not. On the server it answers `"reduce"`: nothing moves.
 */
export function motionLevel(): MotionLevel {
  if (typeof document === "undefined") return "reduce";
  const forced = document.documentElement.dataset.tallaoMotion as MotionLevel | undefined;
  if (forced && LEVELS.includes(forced)) return forced;
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "full";
}

/** Whether ambient loops may run: only at `"full"`. Gate a canvas, a shader or a JS loop on it. */
export function ambientMotion(): boolean {
  return motionLevel() === "full";
}

/**
 * Sets `data-tallao-motion` on <html>, or removes it with `null` so the system setting rules
 * again. Keeping the choice is the app's job (a cookie, localStorage): set the attribute before
 * the first paint, from the server or an inline script, so nothing starts moving and then stops.
 */
export function setMotionLevel(level: MotionLevel | null): void {
  if (typeof document === "undefined") return;
  if (level === null) delete document.documentElement.dataset.tallaoMotion;
  else document.documentElement.dataset.tallaoMotion = level;
}

/**
 * `motionLevel()` and `ambientMotion()`, reactive: read `motion.level` or `motion.ambient` in
 * markup, `$derived` or `$effect` and it follows `setMotionLevel()`, the attribute set by any
 * other code, and the system setting.
 *
 *   $effect(() => { if (!motion.ambient) return; return startShader(canvas); });
 */
class MotionSetting {
  #subscribe = createSubscriber((update) => {
    if (typeof document === "undefined") return;
    const observer = typeof MutationObserver === "function" ? new MutationObserver(update) : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-tallao-motion"] });
    const query = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
    query?.addEventListener?.("change", update);
    return () => {
      observer?.disconnect();
      query?.removeEventListener?.("change", update);
    };
  });

  get level(): MotionLevel {
    this.#subscribe();
    return motionLevel();
  }

  get ambient(): boolean {
    return this.level === "full";
  }

  set(level: MotionLevel | null): void {
    setMotionLevel(level);
  }
}

export const motion = new MotionSetting();

export interface MotionParams {
  /**
   * "enter" (200 ms), "exit" (150 ms), "move" (240 ms), "fast" (120 ms), "base" (180 ms),
   * "slow" (240 ms) or a number of ms. Without it, `enter` on the way in, `exit` on the way out.
   */
  duration?: Speed;
  delay?: number;
}

/** Svelte passes the direction of a transition as its third argument. */
type Direction = { direction?: "in" | "out" | "both" };
const leaving = (options?: Direction) => options?.direction === "out";
/** The default speed and curve for a direction: settle on the way in, accelerate out. */
const byDirection = (options: Direction | undefined, duration: Speed | undefined) => ({
  duration: ms(duration, leaving(options) ? "exit" : "enter"),
  easing: leaving(options) ? easeIn : easeOut,
});

const still = (delay = 0): TransitionConfig => ({ delay, duration: 0 });

/** Opacity only: for anything that appears in place. */
export function fade(_node: Element, { duration, delay = 0 }: MotionParams = {}, options?: Direction): TransitionConfig {
  if (prefersReducedMotion()) return still();
  return { delay, duration: byDirection(options, duration).duration, css: (t) => `opacity: ${t}` };
}

/** Fades in while rising a few pixels: list items, cards, messages. `y` is the distance. */
export function rise(_node: Element, { duration, delay = 0, y = 6 }: MotionParams & { y?: number } = {}, options?: Direction): TransitionConfig {
  if (prefersReducedMotion()) return still();
  return {
    delay,
    ...byDirection(options, duration),
    css: (t, u) => `opacity: ${t}; transform: translateY(${u * y}px)`,
  };
}

/** Grows from slightly smaller while fading in: dialogs, popovers, menus. */
export function scaleIn(_node: Element, { duration, delay = 0, from = 0.96 }: MotionParams & { from?: number } = {}, options?: Direction): TransitionConfig {
  if (prefersReducedMotion()) return still();
  return {
    delay,
    ...byDirection(options, duration),
    css: (t) => `opacity: ${t}; transform: scale(${from + (1 - from) * t})`,
  };
}

/** Slides in from an edge: sheets and drawers. `distance` is a CSS length (its own size by default). */
export function slide(
  _node: Element,
  { duration, delay = 0, from = "right", distance = "100%" }: MotionParams & { from?: "left" | "right" | "top" | "bottom"; distance?: string } = {},
  options?: Direction
): TransitionConfig {
  if (prefersReducedMotion()) return still();
  const axis = from === "left" || from === "right" ? "X" : "Y";
  const sign = from === "left" || from === "top" ? "-" : "";
  return {
    delay,
    ...byDirection(options, duration),
    css: (_t, u) => `transform: translate${axis}(calc(${sign}${distance} * ${u}))`,
  };
}

/** Opens and closes a block of unknown height (an accordion panel, a details row). */
export function collapse(node: Element, { duration, delay = 0 }: MotionParams = {}, options?: Direction): TransitionConfig {
  if (prefersReducedMotion()) return still();
  const height = (node as HTMLElement).offsetHeight;
  return {
    delay,
    ...byDirection(options, duration),
    css: (t) => `overflow: hidden; height: ${t * height}px; opacity: ${Math.min(1, t * 1.5)}`,
  };
}

/**
 * Parameters for the item at `index` of a list that enters in sequence:
 * `<li in:rise={stagger(i)}>`. The delay stops growing after `max` items so a long list
 * does not make anyone wait.
 */
export function stagger(index: number, { step = 30, max = 8, ...params }: MotionParams & { step?: number; max?: number; y?: number } = {}) {
  return { ...params, delay: (params.delay ?? 0) + Math.min(index, max) * step };
}

/**
 * A pair of transitions for an element that leaves one place and appears in another
 * (a card moved to another column, a selected chip): `out:send={{ key }}` on one,
 * `in:receive={{ key }}` on the other. Without a counterpart it falls back to `scaleIn`.
 */
export function crossfade({ duration }: { duration?: Speed } = {}) {
  const [send, receive] = svelteCrossfade({
    duration: () => (prefersReducedMotion() ? 0 : ms(duration, "move")),
    easing: easeInOut,
    fallback: (node) => scaleIn(node),
  });
  const quiet =
    (fn: typeof send) =>
    (node: Element, params: CrossfadeParams & { key: unknown }) =>
      fn(node, prefersReducedMotion() ? { ...params, duration: 0 } : params);
  return [quiet(send), quiet(receive)] as const;
}

// ——— Attachments ———

type Attachment<T extends Element = HTMLElement> = (node: T) => void | (() => void);

const canAnimate = (node: Element) => typeof node.animate === "function" && !prefersReducedMotion();

/** Press feedback: the element shrinks a little while held. `scale` is how small it gets. */
export function press({ scale = 0.97 }: { scale?: number } = {}): Attachment {
  return (node) => {
    let animation: Animation | undefined;
    const down = () => {
      if (!canAnimate(node)) return;
      animation = node.animate([{ transform: `scale(${scale})` }], { duration: 80, easing: EASE.out, fill: "forwards" });
    };
    const up = () => {
      if (!animation) return;
      animation.cancel();
      animation = undefined;
      if (canAnimate(node)) node.animate([{ transform: `scale(${scale})` }, { transform: "scale(1)" }], { duration: DURATION.base, easing: EASE.spring });
    };
    node.addEventListener("pointerdown", down);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointerleave", up);
    node.addEventListener("pointercancel", up);
    return () => {
      animation?.cancel();
      node.removeEventListener("pointerdown", down);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointerleave", up);
      node.removeEventListener("pointercancel", up);
    };
  };
}

/**
 * A light that sweeps across a placeholder while something loads. The element needs
 * `overflow: hidden` and `position: relative` (or any positioning); the sweep is drawn with a
 * moving background, so it costs no layout.
 */
export function shimmer({ duration = 1400 }: { duration?: number } = {}): Attachment {
  return (node) => {
    if (!canAnimate(node)) return;
    const previous = node.style.backgroundImage;
    node.style.backgroundImage = "linear-gradient(100deg, transparent 30%, rgb(var(--ta-text) / 0.08) 50%, transparent 70%)";
    node.style.backgroundSize = "200% 100%";
    node.style.backgroundRepeat = "no-repeat";
    const animation = node.animate([{ backgroundPosition: "150% 0" }, { backgroundPosition: "-50% 0" }], { duration, iterations: Infinity, easing: "linear" });
    return () => {
      animation.cancel();
      node.style.backgroundImage = previous;
      node.style.backgroundSize = "";
      node.style.backgroundRepeat = "";
    };
  };
}

/** Shakes an element sideways once: an invalid field, a refused action. Call it when it happens. */
export function shake(node: Element | null | undefined, { distance = 5 }: { distance?: number } = {}): void {
  if (!node || !canAnimate(node)) return;
  const d = distance;
  node.animate(
    [0, -d, d, -d * 0.6, d * 0.6, -d * 0.3, 0].map((x) => ({ transform: `translateX(${x}px)` })),
    { duration: 320, easing: "ease-out" }
  );
}

/**
 * Draws the stroke of an SVG shape from nothing (a success check, a ring): attach it to a
 * `<path>`, `<circle>` or `<polyline>`. The shape is drawn whole under reduced motion.
 */
export function drawCheck({ duration, delay = 0 }: MotionParams = {}): Attachment<SVGGeometryElement> {
  return (node) => {
    if (!canAnimate(node) || typeof node.getTotalLength !== "function") return;
    const length = node.getTotalLength();
    node.style.strokeDasharray = String(length);
    const animation = node.animate([{ strokeDashoffset: length }, { strokeDashoffset: 0 }], {
      duration: ms(duration, "slow"),
      delay,
      easing: EASE.out,
      fill: "backwards",
    });
    return () => animation.cancel();
  };
}

/**
 * Rolls the element's text from the number it showed to `value`. The text is always set to
 * the final `format(value)` first, so the server, screen readers and reduced motion get the
 * real figure; only the painted frames in between count up. Re-create it when the value
 * changes: `{@attach rollNumber(total)}`.
 */
export function rollNumber(value: number, { duration, format = (n: number) => String(Math.round(n)) }: { duration?: Speed; format?: (n: number) => string } = {}): Attachment {
  return (node) => {
    const store = node as HTMLElement & { __taNumber?: number };
    const from = store.__taNumber ?? value;
    store.__taNumber = value;
    node.textContent = format(value);
    if (from === value || prefersReducedMotion() || typeof requestAnimationFrame !== "function") return;
    const total = ms(duration, 600);
    const start = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const t = Math.min(1, (now - start) / total);
      node.textContent = format(from + (value - from) * easeOut(t));
      if (t < 1) frame = requestAnimationFrame(step);
    });
    return () => {
      cancelAnimationFrame(frame);
      node.textContent = format(value);
    };
  };
}

/**
 * Slides an indicator under (or behind) the active item of a group: attach it to the
 * indicator element, absolutely positioned inside the positioned container of the items.
 * `active()` returns the active item (or a selector for it inside the container). It follows
 * the item when it changes and when the container resizes; the first placement does not move.
 *
 *   <div class="tabs" style="position: relative">
 *     {#each tabs as t}<button aria-selected={t === current}>…</button>{/each}
 *     <span class="bar" {@attach tabIndicator(() => `[aria-selected="true"]`, () => current)}></span>
 *   </div>
 */
export function tabIndicator(active: () => HTMLElement | string | null | undefined, track?: () => unknown): Attachment {
  return (node) => {
    const container = node.parentElement;
    if (!container) return;
    track?.();
    const place = (animate: boolean) => {
      const target = active();
      const item = typeof target === "string" ? container.querySelector<HTMLElement>(target) : target;
      if (!item) {
        node.style.opacity = "0";
        return;
      }
      const moves = animate && !prefersReducedMotion() && node.style.width !== "";
      node.style.transition = moves ? `transform ${DURATION.base}ms ${EASE.out}, width ${DURATION.base}ms ${EASE.out}` : "none";
      node.style.opacity = "1";
      node.style.width = `${item.offsetWidth}px`;
      node.style.transform = `translateX(${item.offsetLeft}px)`;
    };
    place(true);
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => place(false));
    observer.observe(container);
    return () => observer.disconnect();
  };
}

/** Where `tilt()` listens: over the element itself, or anywhere in the window (a full-page scene). */
export type TiltArea = "self" | "window";

/**
 * Depth under the pointer. As a mouse or pen moves, it sets `--ta-tilt-x` and `--ta-tilt-y` on the
 * element, from -1 to 1 (0 at the centre and at rest), and the class `ta-tilting` while it is live.
 * The CSS decides what they move, so one pointer can drive a whole room:
 *
 *   .card.ta-tilting { transform: perspective(1200px) rotateY(calc(var(--ta-tilt-x) * 4deg)) rotateX(calc(var(--ta-tilt-y) * -3deg)); }
 *   .layer { translate: calc(var(--ta-tilt-x) * var(--depth) * -16px) calc(var(--ta-tilt-y) * var(--depth) * -12px); }
 *
 * Children read the variables too: give a layer a `--depth` and it drifts by it. With `area:
 * "window"` the pointer anywhere on the page counts (a sign-in page, a hero); the values are then
 * relative to the window. Touch is left alone (no pointer hovers there), updates run once a frame,
 * leaving resets to 0, and under reduced motion nothing is set. Ease the result with a CSS
 * `transition` on whatever the variables move.
 */
export function tilt({ area = "self" }: { area?: TiltArea } = {}): Attachment {
  return (node) => {
    if (typeof window === "undefined") return;
    const target: HTMLElement | Window = area === "window" ? window : node;
    const leave = area === "window" ? "pointerout" : "pointerleave";
    let frame = 0;
    let next: { x: number; y: number } | null = null;

    const write = () => {
      frame = 0;
      if (!next) return;
      node.style.setProperty("--ta-tilt-x", next.x.toFixed(3));
      node.style.setProperty("--ta-tilt-y", next.y.toFixed(3));
    };
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    const move = (e: PointerEvent) => {
      if (e.pointerType === "touch" || prefersReducedMotion()) return;
      const box = area === "window" ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight } : node.getBoundingClientRect();
      if (!box.width || !box.height) return;
      next = { x: clamp(((e.clientX - box.left) / box.width) * 2 - 1), y: clamp(((e.clientY - box.top) / box.height) * 2 - 1) };
      node.classList.add("ta-tilting");
      if (!frame) frame = requestAnimationFrame(write);
    };
    const rest = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      next = null;
      node.style.setProperty("--ta-tilt-x", "0");
      node.style.setProperty("--ta-tilt-y", "0");
      node.classList.remove("ta-tilting");
    };
    // Over the window, "out" with nothing under the pointer means it left the page.
    const out = (e: PointerEvent) => {
      if (area === "self" || !e.relatedTarget) rest();
    };

    rest();
    target.addEventListener("pointermove", move as EventListener);
    target.addEventListener(leave, out as EventListener);
    return () => {
      target.removeEventListener("pointermove", move as EventListener);
      target.removeEventListener(leave, out as EventListener);
      if (frame) cancelAnimationFrame(frame);
      node.style.removeProperty("--ta-tilt-x");
      node.style.removeProperty("--ta-tilt-y");
      node.classList.remove("ta-tilting");
    };
  };
}

/**
 * Runs a DOM update inside a View Transition (a route change, a list that reorders) when the
 * browser has them and motion is on; otherwise it just runs the update. Resolves when the
 * transition is over.
 */
export async function viewTransition(update: () => void | Promise<void>): Promise<void> {
  const doc = typeof document === "undefined" ? undefined : (document as Document & { startViewTransition?: (cb: () => void | Promise<void>) => { finished: Promise<void> } });
  if (!doc?.startViewTransition || prefersReducedMotion()) {
    await update();
    return;
  }
  const transition = doc.startViewTransition(update) as { finished: Promise<void>; ready?: Promise<void> };
  // A transition that is skipped (a newer one started) rejects `ready` too: not an error here,
  // and not an "Uncaught (in promise)" in the console.
  transition.ready?.catch(() => {});
  try {
    await transition.finished;
  } catch {
    // A transition that is skipped (a newer one started) is not an error for the caller.
  }
}

export type ThemeTransitionStyle = "fade" | "circle" | "ink" | "pour";

export interface ThemeTransitionOptions {
  /** Where the reveal starts: a pointer/mouse event, a point, or an element (its centre). Default: viewport centre. */
  from?: MouseEvent | PointerEvent | { x: number; y: number } | Element | null;
  /**
   * Default "circle" (neutral). "ink": the circle edge broken by a noise mask. "pour": a liquid
   * blob with a wobbling edge that spreads from the point and runs downward.
   */
  style?: ThemeTransitionStyle;
  /** ms; default from the tokens' slow scale but a reveal needs longer: default 650. */
  duration?: number;
}

type ViewTransitionLike = { finished: Promise<void>; ready?: Promise<void>; skipTransition?: () => void };
type DocumentWithVT = Document & { startViewTransition?: (cb: () => void | Promise<void>) => ViewTransitionLike };

const VT_PROPS = ["--ta-vt-x", "--ta-vt-y", "--ta-vt-r", "--ta-vt-duration"] as const;
let runningTheme: ViewTransitionLike | undefined;

function revealOrigin(from: ThemeTransitionOptions["from"]): { x: number; y: number } {
  const centre = { x: innerWidth / 2, y: innerHeight / 2 };
  if (!from) return centre;
  if (typeof Element !== "undefined" && from instanceof Element) {
    const r = from.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  if ("clientX" in from) {
    // A keyboard "click" has no position (0, 0 with detail 0): reveal from the clicked element.
    // With a listener on the document, currentTarget is the document: the target says where.
    if (from.detail === 0 && from.clientX === 0 && from.clientY === 0) {
      const el = from.currentTarget instanceof Element ? from.currentTarget : from.target instanceof Element ? from.target : null;
      return el ? revealOrigin(el) : centre;
    }
    return { x: from.clientX, y: from.clientY };
  }
  if ("x" in from) return { x: from.x, y: from.y };
  return centre;
}

/**
 * Switches the theme (or anything page-wide) inside a View Transition whose new state is
 * revealed from a point: a circle growing from the click (`circle`), the same with an inked,
 * ragged edge (`ink`), or a cross-fade (`fade`). `update` is what changes the page, typically
 * setting `data-tallao-theme` on <html>. The CSS lives in `tallao/base.css`, scoped by
 * `data-ta-theme-transition` on <html>; `--ta-ink-mask` swaps the ink blot for a site's own brush.
 *
 *   <Button onclick={(e) => themeTransition(() => toggleTheme(), { from: e, style: "ink" })}>
 *
 * Without View Transitions, or with reduced motion, it just runs `update`. Resolves when done.
 */
export async function themeTransition(update: () => void | Promise<void>, options: ThemeTransitionOptions = {}): Promise<void> {
  const doc = typeof document === "undefined" ? undefined : (document as DocumentWithVT);
  if (!doc?.startViewTransition || prefersReducedMotion()) {
    await update();
    return;
  }
  const { from = null, style = "circle", duration = 650 } = options;
  const { x, y } = revealOrigin(from);
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  // A reveal still running is cut short: the new one starts from the page as it is now.
  runningTheme?.skipTransition?.();
  const root = doc.documentElement;
  root.style.setProperty("--ta-vt-x", `${Math.round(x)}px`);
  root.style.setProperty("--ta-vt-y", `${Math.round(y)}px`);
  root.style.setProperty("--ta-vt-r", `${Math.ceil(r)}px`);
  root.style.setProperty("--ta-vt-duration", `${duration}ms`);
  root.setAttribute("data-ta-theme-transition", style);
  const transition = doc.startViewTransition(update);
  runningTheme = transition;
  if (style === "pour") pour(transition, root, x, y, r, duration);
  try {
    // A skipped reveal still fulfils `finished`; it rejects only when `update` threw, and that
    // error is the caller's, as it is without View Transitions.
    await transition.finished;
  } finally {
    // A newer reveal owns the attribute and the properties now: leave them to it.
    if (runningTheme === transition) {
      runningTheme = undefined;
      root.removeAttribute("data-ta-theme-transition");
      for (const p of VT_PROPS) root.style.removeProperty(p);
    }
  }
}

/**
 * The frames of the "pour" reveal: a polygon around the point whose radius grows past the
 * farthest corner, with a wobble that settles and a bias downward (the liquid runs down). Every
 * frame has the same number of points, so the browser interpolates between them.
 */
export function pourFrames(x: number, y: number, r: number, { points = 40, frames = 7 } = {}): string[] {
  const out: string[] = [];
  for (let k = 0; k < frames; k++) {
    const t = k / (frames - 1);
    const grow = r * 1.45 * easeOut(t);
    const wobble = (1 - t) * 0.16;
    const coords: string[] = [];
    for (let i = 0; i < points; i++) {
      const a = (i / points) * Math.PI * 2;
      const down = 1 + 0.4 * Math.max(0, Math.sin(a)) * (1 - t * 0.5);
      const edge = 1 + wobble * (Math.sin(a * 5 + k * 1.3) * 0.6 + Math.sin(a * 3 - k * 0.9) * 0.4);
      const d = grow * down * edge;
      coords.push(`${(x + Math.cos(a) * d).toFixed(1)}px ${(y + Math.sin(a) * d).toFixed(1)}px`);
    }
    out.push(`polygon(${coords.join(", ")})`);
  }
  return out;
}

/** Plays the pour on the new page's snapshot; the CSS circle stays underneath as the fallback. */
function pour(transition: ViewTransitionLike, root: HTMLElement, x: number, y: number, r: number, duration: number) {
  if (typeof root.animate !== "function") return;
  transition.ready
    ?.then(() => {
      root.animate(
        { clipPath: pourFrames(x, y, r) },
        { duration, easing: EASE.inOut, fill: "both", pseudoElement: "::view-transition-new(root)" } as KeyframeAnimationOptions
      );
    })
    .catch(() => {});
}

export type DepthDirection = "forward" | "back";

export interface DepthTransitionOptions {
  /** "forward" (default): the old page recedes, the new one arrives from the front. "back": the reverse. */
  direction?: DepthDirection;
  /** ms; default 420. */
  duration?: number;
}

let runningDepth: ViewTransitionLike | undefined;

/**
 * Runs a page change (a route, a step of a wizard) inside a View Transition where the old page
 * flies back into the screen, blurring and fading, while the new one comes forward into place:
 * CSS 3D on the transition's snapshots (`perspective`, `translateZ`, `blur`). The CSS lives in
 * `tallao/base.css` under `data-ta-depth-transition` on <html>.
 *
 *   await depthTransition(() => goto(next), { direction: "forward" });
 *
 * Without View Transitions, or under reduced motion, it just runs `update`. Resolves when done.
 */
export async function depthTransition(update: () => void | Promise<void>, options: DepthTransitionOptions = {}): Promise<void> {
  const doc = typeof document === "undefined" ? undefined : (document as DocumentWithVT);
  if (!doc?.startViewTransition || prefersReducedMotion()) {
    await update();
    return;
  }
  const { direction = "forward", duration = 420 } = options;
  runningDepth?.skipTransition?.();
  const root = doc.documentElement;
  root.style.setProperty("--ta-vt-duration", `${duration}ms`);
  root.setAttribute("data-ta-depth-transition", direction);
  const transition = doc.startViewTransition(update);
  runningDepth = transition;
  transition.ready?.catch(() => {});
  try {
    await transition.finished;
  } finally {
    if (runningDepth === transition) {
      runningDepth = undefined;
      root.removeAttribute("data-ta-depth-transition");
      root.style.removeProperty("--ta-vt-duration");
    }
  }
}

export { impact, playImpact, type ImpactFlavor, type ImpactOptions } from "./impact";
export { confetti, type ConfettiOptions } from "./confetti";
