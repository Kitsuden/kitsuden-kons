/**
 * tallao — confetti
 *
 * A burst of confetti from a point or an element, drawn on a canvas laid over the page for the
 * length of the burst and removed afterwards. It answers something the person did (a payment that
 * went through, a level reached), so it plays at the "full" and "calm" motion levels and does
 * nothing under reduced motion.
 *
 *   confetti({ from: event });                    from the click (keyboard clicks: the button)
 *   confetti({ from: card, count: 120, colors: ["accent", "accent-2", "warning"] });
 *   const stop = confetti(); stop();              cut it short
 *
 * - Colours are token names ("accent", "accent-2", "success"…), rgb triplets ("34 211 238") or
 *   any CSS colour; token names are read from the page, so a light theme gets its own.
 * - The canvas is `aria-hidden`, `pointer-events: none`, fixed over the viewport, with its device
 *   pixel ratio capped at 2. It stops early when the tab is hidden. Nothing runs on the server.
 */
import { prefersReducedMotion } from "./index";

export interface ConfettiOptions {
  /** Where the burst starts: an event (its pointer), an element (its centre) or a point. Default: the viewport centre. */
  from?: MouseEvent | PointerEvent | Element | { x: number; y: number } | null;
  /** How many pieces. */
  count?: number;
  /** Token names, rgb triplets or CSS colours. Default: accent, accent-2, success, warning, info. */
  colors?: string[];
  /** Width of the cone the pieces fly in, in degrees (360 is all around). */
  spread?: number;
  /** Direction of the cone, in degrees: -90 is up. */
  angle?: number;
  /** Starting speed, in pixels per frame at 60 fps. */
  velocity?: number;
  /** How long the burst lasts, in ms. */
  duration?: number;
  /** Called when the canvas is gone. */
  ondone?: () => void;
}

const DEFAULT_COLORS = ["accent", "accent-2", "success", "warning", "info"];

function resolveColor(color: string, style: CSSStyleDeclaration | null): string {
  const value = color.trim();
  if (/^\d+\s+\d+\s+\d+$/.test(value)) return `rgb(${value})`;
  if (/^[a-z][a-z0-9-]*$/.test(value) && !CSS_NAMED.has(value)) {
    const token = style?.getPropertyValue(`--ta-${value}`).trim();
    if (token) return /^\d/.test(token) ? `rgb(${token})` : token;
  }
  return value;
}

/** Plain CSS colour words that are not tokens. */
const CSS_NAMED = new Set(["white", "black", "red", "green", "blue", "gold", "orange", "pink", "purple", "yellow", "cyan", "magenta", "transparent", "currentcolor"]);

function origin(from: ConfettiOptions["from"]): { x: number; y: number } {
  const centre = { x: innerWidth / 2, y: innerHeight / 2 };
  if (!from) return centre;
  if (typeof Element !== "undefined" && from instanceof Element) {
    const r = from.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  if ("clientX" in from) {
    // A keyboard click has no position: burst from the element that was clicked.
    if (from.detail === 0 && from.clientX === 0 && from.clientY === 0) {
      const el = from.currentTarget instanceof Element ? from.currentTarget : from.target instanceof Element ? from.target : null;
      return el ? origin(el) : centre;
    }
    return { x: from.clientX, y: from.clientY };
  }
  if ("x" in from) return { x: from.x, y: from.y };
  return centre;
}

interface Piece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  spin: number;
  turn: number;
  tilt: number;
  w: number;
  h: number;
  color: string;
  round: boolean;
}

/**
 * Fires a burst. Returns a function that removes it at once. Under reduced motion, on the server
 * or without a 2D canvas it does nothing (and still calls `ondone`).
 */
export function confetti(options: ConfettiOptions = {}): () => void {
  const { count = 80, spread = 70, angle = -90, velocity = 11, duration = 1800, ondone } = options;
  if (typeof document === "undefined" || prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
    ondone?.();
    return () => {};
  }
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext?.("2d");
  if (!ctx) {
    ondone?.();
    return () => {};
  }
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.className = "ta-confetti-canvas";
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, { position: "fixed", inset: "0", width: "100vw", height: "100vh", pointerEvents: "none", zIndex: "2147483000" });
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
  document.body.appendChild(canvas);

  const style = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
  const colors = (options.colors?.length ? options.colors : DEFAULT_COLORS).map((c) => resolveColor(c, style));
  const start = origin(options.from);
  const pieces: Piece[] = Array.from({ length: Math.max(0, Math.round(count)) }, (_, i) => {
    const a = ((angle + (Math.random() - 0.5) * spread) * Math.PI) / 180;
    const v = velocity * (0.55 + Math.random() * 0.6);
    return {
      x: start.x,
      y: start.y,
      vx: Math.cos(a) * v,
      vy: Math.sin(a) * v,
      spin: Math.random() * Math.PI * 2,
      turn: (Math.random() - 0.5) * 0.35,
      tilt: Math.random() * Math.PI,
      w: 5 + Math.random() * 5,
      h: 8 + Math.random() * 6,
      color: colors[i % colors.length],
      round: Math.random() < 0.3,
    };
  });

  let frame = 0;
  let done = false;
  const began = performance.now();
  let last = began;

  const stop = () => {
    if (done) return;
    done = true;
    cancelAnimationFrame(frame);
    document.removeEventListener("visibilitychange", hide);
    canvas.remove();
    ondone?.();
  };
  const hide = () => {
    if (document.hidden) stop();
  };
  document.addEventListener("visibilitychange", hide);

  // The clock is performance.now(), not the frame's timestamp: some engines start those elsewhere.
  const draw = () => {
    const now = performance.now();
    const elapsed = now - began;
    const step = Math.min(3, (now - last) / (1000 / 60));
    last = now;
    if (elapsed >= duration) return stop();
    const fade = Math.min(1, (duration - elapsed) / (duration * 0.3));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    ctx.globalAlpha = fade;
    for (const p of pieces) {
      p.vx *= Math.pow(0.985, step);
      p.vy = p.vy * Math.pow(0.985, step) + 0.32 * step;
      p.x += p.vx * step + Math.sin(p.tilt) * 0.6 * step;
      p.y += p.vy * step;
      p.spin += p.turn * step;
      p.tilt += 0.08 * step;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.spin);
      ctx.scale(1, Math.cos(p.tilt));
      ctx.fillStyle = p.color;
      if (p.round) {
        ctx.beginPath();
        ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      }
      ctx.restore();
    }
    frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  return stop;
}
