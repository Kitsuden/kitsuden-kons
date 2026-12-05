<!--
  tallao — SpeechBubble
  A short line said by something on screen: a character in a scene, a marker on a map, a step of
  a tour. A few words, an optional icon before them, and a tail that points at the speaker.
  - `tail` says where the speaker is: `bottom` (the default: the bubble sits above it), `top`,
    `left`, `right`, or `none`.
  - `tone` colours the border and the icon: `neutral`, `info`, `success`, `warning`, `danger`.
    The words carry the meaning, never the colour alone (WCAG 1.4.1): put the state in the text
    or in an icon of its own shape.
  - `pixel` draws it as pixel art: square notched corners, a stepped tail and the mono font, for
    a PixelSprite scene.
  - It is plain text for assistive tech. When the same words are said elsewhere (a caption, a
    button's name), pass `aria-hidden="true"` so they are not read twice.
  - Motion: `bob` floats it up and down, an ambient loop that runs only at the "full" motion level.
-->
<script lang="ts" module>
  export type SpeechBubbleTone = "neutral" | "info" | "success" | "warning" | "danger";
</script>

<script lang="ts">
  import type { Snippet } from "svelte";

  import { cn } from "$lib/utils";

  interface Props {
    /** Where the speaker is. */
    tail?: "bottom" | "top" | "left" | "right" | "none";
    tone?: SpeechBubbleTone;
    /** Pixel-art corners and tail, in the mono font. */
    pixel?: boolean;
    size?: "sm" | "md";
    /** Floats up and down (ambient: only at the "full" motion level). */
    bob?: boolean;
    /** Before the words: a glyph of its own shape for the tone. */
    icon?: Snippet;
    children: Snippet;
    class?: string;
    /** Any other attribute goes to the root element. */
    [key: string]: unknown;
  }

  const {
    tail = "bottom",
    tone = "neutral",
    pixel = false,
    size = "md",
    bob = false,
    icon,
    children,
    class: className = "",
    ...rest
  }: Props = $props();
</script>

<span
  {...rest}
  class={cn(
    "ta-bubble",
    `ta-bubble--${tone}`,
    `ta-bubble--tail-${tail}`,
    `ta-bubble--${size}`,
    pixel && "ta-bubble--pixel",
    bob && "ta-bubble--bob",
    className
  )}
  data-tone={tone}
>
  {#if icon}<span class="ta-bubble-icon">{@render icon()}</span>{/if}
  <span class="ta-bubble-text">{@render children()}</span>
</span>

<style>
  .ta-bubble {
    --ta-bubble-ink: var(--ta-text-dim);
    --ta-bubble-edge: rgb(var(--ta-border));
    --ta-bubble-tail: 0.4375rem;
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    max-width: 16rem;
    padding: 0.25rem 0.5625rem;
    border: 1px solid var(--ta-bubble-edge);
    border-radius: 0.75rem;
    background: rgb(var(--ta-surface));
    color: rgb(var(--ta-text));
    font-size: 0.8125rem;
    font-weight: 500;
    line-height: 1.25;
    white-space: nowrap;
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.12);
  }
  .ta-bubble--sm {
    padding: 0.125rem 0.4375rem;
    font-size: 0.75rem;
    --ta-bubble-tail: 0.3125rem;
  }
  .ta-bubble-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ta-bubble-icon {
    display: inline-flex;
    flex: none;
    color: rgb(var(--ta-bubble-ink));
  }
  .ta-bubble-icon :global(svg) {
    width: 0.875em;
    height: 0.875em;
  }

  .ta-bubble--info { --ta-bubble-ink: var(--ta-info); --ta-bubble-edge: rgb(var(--ta-info) / 0.75); }
  .ta-bubble--success { --ta-bubble-ink: var(--ta-success); --ta-bubble-edge: rgb(var(--ta-success) / 0.75); }
  .ta-bubble--warning { --ta-bubble-ink: var(--ta-warning); --ta-bubble-edge: rgb(var(--ta-warning) / 0.8); }
  .ta-bubble--danger { --ta-bubble-ink: var(--ta-danger); --ta-bubble-edge: rgb(var(--ta-danger) / 0.8); }

  /* The tail: a square turned 45°, with the bubble's border on its two outer sides. */
  .ta-bubble::after {
    content: "";
    position: absolute;
    width: var(--ta-bubble-tail);
    height: var(--ta-bubble-tail);
    background: inherit;
    border: inherit;
    border-radius: 0 0 0.125rem 0;
  }
  .ta-bubble--tail-none::after { display: none; }
  .ta-bubble--tail-bottom::after {
    top: 100%;
    left: 50%;
    transform: translate(-50%, -50%) rotate(45deg);
    border-width: 0 1px 1px 0;
  }
  .ta-bubble--tail-top::after {
    bottom: 100%;
    left: 50%;
    transform: translate(-50%, 50%) rotate(225deg);
    border-width: 0 1px 1px 0;
  }
  .ta-bubble--tail-left::after {
    right: 100%;
    top: 50%;
    transform: translate(50%, -50%) rotate(135deg);
    border-width: 0 1px 1px 0;
  }
  .ta-bubble--tail-right::after {
    left: 100%;
    top: 50%;
    transform: translate(-50%, -50%) rotate(-45deg);
    border-width: 0 1px 1px 0;
  }

  /* Pixel art: no radius, the border drawn as four offset shadows so the corners stay notched. */
  .ta-bubble--pixel {
    --ta-bubble-px: 2px;
    border: 0;
    border-radius: 0;
    margin: var(--ta-bubble-px);
    font-family: var(--ta-font-mono, ui-monospace, monospace);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    box-shadow:
      0 calc(-1 * var(--ta-bubble-px)) 0 0 var(--ta-bubble-edge),
      0 var(--ta-bubble-px) 0 0 var(--ta-bubble-edge),
      calc(-1 * var(--ta-bubble-px)) 0 0 0 var(--ta-bubble-edge),
      var(--ta-bubble-px) 0 0 0 var(--ta-bubble-edge),
      0 calc(2 * var(--ta-bubble-px)) 0 0 rgb(0 0 0 / 0.18);
  }
  .ta-bubble--pixel.ta-bubble--sm { font-size: 0.75rem; letter-spacing: 0; }
  .ta-bubble--pixel::after {
    border: 0;
    border-radius: 0;
    width: calc(3 * var(--ta-bubble-px));
    height: calc(2 * var(--ta-bubble-px));
    background: var(--ta-bubble-edge);
    clip-path: polygon(0 0, 100% 0, 100% 50%, 66.6% 50%, 66.6% 100%, 33.3% 100%, 33.3% 50%, 0 50%);
    transform: translateX(-50%);
  }
  .ta-bubble--pixel.ta-bubble--tail-bottom::after { top: calc(100% + var(--ta-bubble-px)); }
  .ta-bubble--pixel.ta-bubble--tail-top::after {
    top: auto;
    bottom: calc(100% + var(--ta-bubble-px));
    transform: translateX(-50%) scaleY(-1);
  }
  .ta-bubble--pixel.ta-bubble--tail-left::after {
    right: calc(100% + var(--ta-bubble-px) - 1px);
    left: auto;
    transform: translate(0, -50%) rotate(90deg);
  }
  .ta-bubble--pixel.ta-bubble--tail-right::after {
    left: calc(100% + var(--ta-bubble-px) - 1px);
    transform: translate(0, -50%) rotate(-90deg);
  }

  .ta-bubble--bob {
    animation: ta-bubble-bob 2.6s var(--ta-ease-in-out, ease-in-out) infinite;
  }
  @keyframes ta-bubble-bob {
    50% {
      translate: 0 -2px;
    }
  }
  :global([data-tallao-motion="calm"]) .ta-bubble--bob,
  :global([data-tallao-motion="reduce"]) .ta-bubble--bob {
    animation: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .ta-bubble--bob {
      animation: none;
    }
  }
</style>
