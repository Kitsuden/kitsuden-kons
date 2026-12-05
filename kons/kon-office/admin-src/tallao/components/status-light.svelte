<!--
  tallao — StatusLight
  A lamp and a word, inline: the state of the thing a sentence or a header is about ("Online",
  "2 to check"). The lamp is quiet when all is well and loud when it is not, as on a cockpit
  panel: `ok` is a small steady dot, `warn` an amber triangle and `down` a red diamond, both
  glowing; `live` is a red dot that breathes; `unknown` a hollow ring.
  - Each state differs by shape and word, not only by colour (WCAG 1.4.1). The word comes from
    the labels (`statusOk`, `statusWarn`, `statusDown`, `statusUnknown`, `statusLive`); children
    replace it ("Data from 14:05").
  - The lamp is `aria-hidden`; the word is the text a screen reader reads, in normal flow. Use
    `role="status"` through the rest props when the state changes while the person watches.
  - `live` breathes only at the "full" motion level (tallao/motion); at "calm" and "reduce" it
    stays lit and still.
  - Same states and words as StatusBar and StatusTile, whose glyphs (check, triangle, cross) suit
    a list of verdicts; the lamp suits one state inside a line of text.
-->
<script lang="ts" module>
  export type StatusLightStatus = "ok" | "warn" | "down" | "unknown" | "live";
</script>

<script lang="ts">
  import type { Snippet } from "svelte";

  import { useLabels } from "$lib/i18n";
  import { cn } from "$lib/utils";

  const L = useLabels();

  interface Props {
    status: StatusLightStatus;
    /** Replaces the state's word. */
    children?: Snippet;
    size?: "sm" | "md";
    class?: string;
    /** Any other attribute goes to the root element. */
    [key: string]: unknown;
  }

  const { status, children, size = "md", class: className = "", ...rest }: Props = $props();

  const word = $derived(
    { ok: L.statusOk, warn: L.statusWarn, down: L.statusDown, unknown: L.statusUnknown, live: L.statusLive }[status]
  );
</script>

<span {...rest} class={cn("ta-light", `ta-light--${status}`, `ta-light--${size}`, className)} data-status={status}>
  <svg class="ta-light-lamp" viewBox="0 0 12 12" aria-hidden="true">
    {#if status === "warn"}
      <path d="M6 1.5 10.75 10H1.25Z" />
    {:else if status === "down"}
      <path d="M6 1 11 6 6 11 1 6Z" />
    {:else if status === "unknown"}
      <circle cx="6" cy="6" r="3.5" class="ta-light-ring" />
    {:else}
      <circle cx="6" cy="6" r={status === "live" ? 3.75 : 3} />
    {/if}
  </svg>
  <span class="ta-light-word">{#if children}{@render children()}{:else}{word}{/if}</span>
</span>

<style>
  .ta-light {
    --ta-light-tone: var(--ta-success);
    display: inline-flex;
    align-items: center;
    gap: 0.4375rem;
    color: rgb(var(--ta-text));
    font-size: 0.875rem;
    line-height: 1.3;
    vertical-align: middle;
  }
  .ta-light--sm {
    gap: 0.375rem;
    font-size: 0.8125rem;
  }
  .ta-light--warn { --ta-light-tone: var(--ta-warning); }
  .ta-light--down,
  .ta-light--live { --ta-light-tone: var(--ta-danger); }
  .ta-light--unknown { --ta-light-tone: var(--ta-text-dim); }

  .ta-light-lamp {
    flex: none;
    width: 0.75rem;
    height: 0.75rem;
    overflow: visible;
    fill: rgb(var(--ta-light-tone));
  }
  .ta-light--sm .ta-light-lamp {
    width: 0.625rem;
    height: 0.625rem;
  }
  /* Loud only when something needs a look: warn and down glow, ok stays quiet. */
  .ta-light--warn .ta-light-lamp,
  .ta-light--down .ta-light-lamp,
  .ta-light--live .ta-light-lamp {
    filter: drop-shadow(0 0 3px rgb(var(--ta-light-tone) / 0.75));
  }
  .ta-light-ring {
    fill: none;
    stroke: rgb(var(--ta-light-tone));
    stroke-width: 1.5;
  }
  .ta-light--live .ta-light-lamp circle {
    transform-origin: center;
    animation: ta-light-breathe 1.8s var(--ta-ease-in-out, ease-in-out) infinite;
  }
  @keyframes ta-light-breathe {
    50% { opacity: 0.45; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ta-light--live .ta-light-lamp circle { animation: none; }
  }
  /* Ambient loop: stands still at the "calm" motion level (tallao/motion `setMotionLevel`). */
  :global([data-tallao-motion="calm"]) .ta-light--live .ta-light-lamp circle { animation: none; }
  /* On a light page a glow reads as blur: the shape and the word carry it. */
  :global([data-tallao-theme="light"]) .ta-light-lamp {
    filter: none;
  }
</style>
