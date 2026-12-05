<!--
  tallao — AgentDesk
  An agent drawn as a character at a desk, and what it is doing in a word: a seat in an "office"
  of agents that a person watches work. The scene is decoration; the caption carries the facts.
  - `state` sets the scene and the word: `idle` (screen off, hands down), `working` (screen lit,
    typing), `waiting` (a hand up and a bubble: something waits for a person's approval),
    `failed` (the screen shows "!"), `blocked` (a lock: a write it tried was set aside), `done`
    (a check) and `offline` (the desk greyed out: the agent is switched off).
  - The state is said by a StatusLight in the caption (lamp shape plus word), never by colour
    alone (WCAG 1.4.1); `stateLabel` replaces the word. `note` adds a line under it ("2 waiting",
    "Ran 4 min ago") and `children` anything else (a sparkline of the last runs).
  - It is a `<figure>`: the SVG is `aria-hidden` and the `<figcaption>` (name, state, note) is
    what a screen reader reads. It draws no control: wrap it in a button or a link to open
    the agent, and give that its name.
  - `look` picks the character (`bot`, `headphones`, `cap`, `glasses`, `bun`, `beanie`) and
    `tone` (1-8) its colour from the chart series tokens (`--ta-series-<n>`), so a floor of
    agents reads apart and matches their lines in a chart.
  - Motion: typing, the scrolling screen and the bubble's bob are ambient loops: they run only
    at the "full" motion level (tallao/motion) and stop under "calm" and `prefers-reduced-motion`.
    Entering `failed` shakes the head once (an answer to an event, not ambient); reduced motion
    stills it too. SSR renders the scene as it is, with no script.
-->
<script lang="ts" module>
  export type AgentDeskState = "idle" | "working" | "waiting" | "failed" | "blocked" | "done" | "offline";
  export type AgentDeskLook = "bot" | "headphones" | "cap" | "glasses" | "bun" | "beanie";
</script>

<script lang="ts">
  import type { Snippet } from "svelte";

  import { useLabels } from "$lib/i18n";
  import { cn } from "$lib/utils";

  import StatusLight, { type StatusLightStatus } from "./status-light.svelte";

  const L = useLabels();

  interface Props {
    /** The agent's name, the caption's first line. */
    name: string;
    state?: AgentDeskState;
    /** Which character draws it. */
    look?: AgentDeskLook;
    /** Its colour: chart series token 1-8 (`--ta-series-<n>`). */
    tone?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
    /** Replaces the state's word. */
    stateLabel?: string;
    /** A second line under the state ("2 waiting for approval"). */
    note?: string;
    /** A few characters in the speech bubble of `waiting` (default "?"). Decorative: say it in `note`. */
    bubble?: string;
    size?: "sm" | "md" | "lg";
    /** Anything else under the caption: a sparkline of the last runs, a badge. */
    children?: Snippet;
    class?: string;
    /** Any other attribute goes to the root element. */
    [key: string]: unknown;
  }

  const {
    name,
    state = "idle",
    look = "bot",
    tone = 1,
    stateLabel,
    note,
    bubble,
    size = "md",
    children,
    class: className = "",
    ...rest
  }: Props = $props();

  const word = $derived(
    stateLabel ??
      {
        idle: L.agentDeskIdle,
        working: L.agentDeskWorking,
        waiting: L.agentDeskWaiting,
        failed: L.agentDeskFailed,
        blocked: L.agentDeskBlocked,
        done: L.agentDeskDone,
        offline: L.agentDeskOffline,
      }[state]
  );

  /** The lamp: loud only when a person should look. */
  const lamp = $derived<StatusLightStatus>(
    ({
      idle: "unknown",
      working: "live",
      waiting: "warn",
      failed: "down",
      blocked: "down",
      done: "ok",
      offline: "unknown",
    } as const)[state]
  );

  const typing = $derived(state === "working");
  const handUp = $derived(state === "waiting");
</script>

<figure
  {...rest}
  class={cn("ta-desk", `ta-desk--${state}`, `ta-desk--${size}`, className)}
  data-state={state}
  data-look={look}
  style:--ta-desk-tone="var(--ta-series-{tone}, var(--ta-accent))"
>
  <div class="ta-desk-scene">
    <svg viewBox="0 0 120 100" aria-hidden="true" focusable="false">
      <ellipse class="ta-desk-floor" cx="60" cy="95" rx="50" ry="3.5" />
      <rect class="ta-desk-chair" x="39" y="36" width="42" height="40" rx="9" />

      <!-- The character -->
      <g class="ta-desk-body">
        <rect class="ta-desk-torso" x="42" y="54" width="36" height="26" rx="12" />
        <g class="ta-desk-head">
          {#if look === "bun"}<circle class="ta-desk-hair" cx="60" cy="21" r="6" />{/if}
          {#if look === "bot"}
            <line class="ta-desk-line" x1="60" y1="24" x2="60" y2="17" />
            <circle class="ta-desk-tone-fill" cx="60" cy="16" r="2.5" />
          {/if}
          <circle class="ta-desk-face" cx="60" cy="39" r="14" />
          {#if look === "bot"}
            <rect class="ta-desk-tone-fill" x="44" y="36" width="3" height="6" rx="1" />
            <rect class="ta-desk-tone-fill" x="73" y="36" width="3" height="6" rx="1" />
          {/if}
          <circle class="ta-desk-eye" cx="55" cy="40" r="1.7" />
          <circle class="ta-desk-eye" cx="65" cy="40" r="1.7" />
          {#if state === "failed"}
            <path class="ta-desk-line" d="M56 47q4-3 8 0" />
          {:else if state === "done" || state === "working"}
            <path class="ta-desk-line" d="M56 45q4 3 8 0" />
          {:else}
            <line class="ta-desk-line" x1="56.5" y1="46" x2="63.5" y2="46" />
          {/if}
          {#if look === "glasses"}
            <circle class="ta-desk-frame" cx="55" cy="40" r="4.2" />
            <circle class="ta-desk-frame" cx="65" cy="40" r="4.2" />
            <line class="ta-desk-frame" x1="59.2" y1="40" x2="60.8" y2="40" />
          {:else if look === "headphones"}
            <path class="ta-desk-frame ta-desk-frame--thick" d="M45 38a15 15 0 0 1 30 0" />
            <rect class="ta-desk-tone-fill" x="42" y="35" width="6" height="10" rx="3" />
            <rect class="ta-desk-tone-fill" x="72" y="35" width="6" height="10" rx="3" />
          {:else if look === "cap"}
            <path class="ta-desk-tone-fill" d="M46.5 34a13.5 13.5 0 0 1 27 0Z" />
            <path class="ta-desk-tone-fill" d="M60 32.5h19a2 2 0 0 1 0 3H60Z" />
          {:else if look === "beanie"}
            <path class="ta-desk-tone-fill" d="M46.2 35a13.8 13.8 0 0 1 27.6 0Z" />
            <rect class="ta-desk-band" x="45.5" y="32.5" width="29" height="4" rx="2" />
            <circle class="ta-desk-tone-fill" cx="60" cy="22" r="2.8" />
          {:else if look === "bun"}
            <path class="ta-desk-hair" d="M46.4 37a13.6 13.6 0 0 1 27.2 0q-6-5-13.6-5t-13.6 5Z" />
          {/if}
        </g>
        <!-- Hands: on the keyboard when typing, one up when waiting -->
        {#if handUp}
          <line class="ta-desk-arm" x1="47" y1="60" x2="38" y2="30" />
          <circle class="ta-desk-hand" cx="38" cy="28" r="3.6" />
        {/if}
        {#if typing}
          <circle class="ta-desk-hand ta-desk-hand--left" cx="52" cy="70" r="3.4" />
          <circle class="ta-desk-hand ta-desk-hand--right" cx="66" cy="70" r="3.4" />
        {/if}
      </g>

      <!-- The desk, the keyboard and the monitor -->
      <rect class="ta-desk-top" x="10" y="72" width="100" height="6" rx="2" />
      <rect class="ta-desk-leg" x="16" y="78" width="4" height="16" rx="1" />
      <rect class="ta-desk-leg" x="100" y="78" width="4" height="16" rx="1" />
      <rect class="ta-desk-keys" x="46" y="69" width="26" height="3" rx="1" />
      <rect class="ta-desk-stand" x="89" y="64" width="4" height="8" />
      <rect class="ta-desk-monitor" x="78" y="44" width="26" height="21" rx="2.5" />
      <rect class="ta-desk-screen" x="80" y="46" width="22" height="17" rx="1.5" />
      <g class="ta-desk-glyph">
        {#if state === "working"}
          <g class="ta-desk-code">
            <rect x="83" y="49" width="12" height="1.6" rx="0.8" />
            <rect x="83" y="53" width="16" height="1.6" rx="0.8" />
            <rect x="83" y="57" width="9" height="1.6" rx="0.8" />
            <rect x="83" y="61" width="14" height="1.6" rx="0.8" />
          </g>
        {:else if state === "failed"}
          <rect x="90" y="48.5" width="2.4" height="8" rx="1.2" />
          <circle cx="91.2" cy="59.5" r="1.4" />
        {:else if state === "blocked"}
          <rect x="86.5" y="53.5" width="9.5" height="7" rx="1.2" />
          <path class="ta-desk-shackle" d="M88.5 53.5v-2a2.75 2.75 0 0 1 5.5 0v2" />
        {:else if state === "done"}
          <path class="ta-desk-check" d="M85.5 55l3.5 3.5 7-7" />
        {:else if state === "waiting"}
          <circle cx="86" cy="55" r="1.3" />
          <circle cx="91" cy="55" r="1.3" />
          <circle cx="96" cy="55" r="1.3" />
        {/if}
      </g>
    </svg>
    {#if state === "waiting"}
      <span class="ta-desk-bubble" aria-hidden="true">{bubble ?? "?"}</span>
    {/if}
  </div>
  <figcaption class="ta-desk-caption">
    <span class="ta-desk-name">{name}</span>
    <StatusLight status={lamp} size="sm">{word}</StatusLight>
    {#if note}<span class="ta-desk-note">{note}</span>{/if}
    {#if children}{@render children()}{/if}
  </figcaption>
</figure>

<style>
  .ta-desk {
    --ta-desk-width: 9rem;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 0.375rem;
    width: var(--ta-desk-width);
    max-width: 100%;
    margin: 0;
    color: rgb(var(--ta-text));
  }
  .ta-desk--sm { --ta-desk-width: 7rem; }
  .ta-desk--lg { --ta-desk-width: 12rem; }

  .ta-desk-scene {
    position: relative;
    width: 100%;
  }
  .ta-desk-scene svg {
    display: block;
    width: 100%;
    height: auto;
    overflow: visible;
  }

  .ta-desk-floor { fill: rgb(var(--ta-text) / 0.08); }
  .ta-desk-chair { fill: rgb(var(--ta-text) / 0.1); }
  .ta-desk-torso,
  .ta-desk-tone-fill,
  .ta-desk-hand { fill: rgb(var(--ta-desk-tone)); }
  .ta-desk-face { fill: rgb(var(--ta-desk-tone) / 0.22); stroke: rgb(var(--ta-desk-tone) / 0.6); stroke-width: 1.2; }
  .ta-desk-hair { fill: rgb(var(--ta-text) / 0.7); }
  .ta-desk-band { fill: rgb(var(--ta-desk-tone) / 0.6); }
  .ta-desk-eye { fill: rgb(var(--ta-text)); }
  .ta-desk-line,
  .ta-desk-frame {
    fill: none;
    stroke: rgb(var(--ta-text) / 0.85);
    stroke-width: 1.3;
    stroke-linecap: round;
  }
  .ta-desk-frame--thick { stroke: rgb(var(--ta-desk-tone)); stroke-width: 2.4; }
  .ta-desk-arm {
    stroke: rgb(var(--ta-desk-tone));
    stroke-width: 5;
    stroke-linecap: round;
  }
  .ta-desk-top { fill: rgb(var(--ta-text) / 0.28); }
  .ta-desk-leg,
  .ta-desk-stand { fill: rgb(var(--ta-text) / 0.2); }
  .ta-desk-keys { fill: rgb(var(--ta-text) / 0.4); }
  .ta-desk-monitor { fill: rgb(var(--ta-text) / 0.45); }
  .ta-desk-screen {
    fill: rgb(var(--ta-bg, 0 0 0));
    transition: fill var(--ta-duration-base, 180ms) var(--ta-ease-out, ease-out);
  }
  .ta-desk-glyph { fill: rgb(var(--ta-desk-screen-ink, var(--ta-text-dim))); }
  .ta-desk-shackle,
  .ta-desk-check {
    fill: none;
    stroke: rgb(var(--ta-desk-screen-ink, var(--ta-text-dim)));
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  /* The screen says the state, with its own glyph (never only a colour). */
  .ta-desk--working { --ta-desk-screen-ink: var(--ta-accent); }
  .ta-desk--working .ta-desk-screen { fill: rgb(var(--ta-accent) / 0.16); }
  .ta-desk--waiting { --ta-desk-screen-ink: var(--ta-warning); }
  .ta-desk--failed,
  .ta-desk--blocked { --ta-desk-screen-ink: var(--ta-danger); }
  .ta-desk--failed .ta-desk-screen,
  .ta-desk--blocked .ta-desk-screen { fill: rgb(var(--ta-danger) / 0.14); }
  .ta-desk--done { --ta-desk-screen-ink: var(--ta-success); }
  .ta-desk--offline .ta-desk-scene { opacity: 0.45; filter: grayscale(1); }

  .ta-desk-bubble {
    position: absolute;
    top: -0.25rem;
    left: 6%;
    min-width: 1.75rem;
    padding: 0.125rem 0.4375rem;
    border: 1px solid rgb(var(--ta-warning) / 0.7);
    border-radius: 0.75rem 0.75rem 0.75rem 0.25rem;
    background: rgb(var(--ta-surface));
    color: rgb(var(--ta-text));
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.3;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }

  .ta-desk-caption {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.125rem;
    min-width: 0;
    max-width: 100%;
    text-align: center;
  }
  .ta-desk-name {
    max-width: 100%;
    overflow: hidden;
    font-weight: 600;
    font-size: 0.875rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ta-desk-note {
    color: rgb(var(--ta-text-dim));
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
  }

  /* Ambient loops: the typing, the scrolling code and the waiting bubble. */
  .ta-desk-hand--left { animation: ta-desk-type 0.9s steps(2, jump-none) infinite; }
  .ta-desk-hand--right { animation: ta-desk-type 0.9s steps(2, jump-none) 0.45s infinite; }
  .ta-desk-code { animation: ta-desk-scroll 2.4s var(--ta-ease-in-out, ease-in-out) infinite; }
  .ta-desk-bubble { animation: ta-desk-bob 2.6s var(--ta-ease-in-out, ease-in-out) infinite; }
  @keyframes ta-desk-type {
    50% { transform: translateY(-1.5px); }
  }
  @keyframes ta-desk-scroll {
    50% { transform: translateY(-1.5px); opacity: 0.7; }
  }
  @keyframes ta-desk-bob {
    50% { transform: translateY(-3px); }
  }
  /* An answer to an event, not a loop: the head shakes once when a run fails. */
  .ta-desk--failed .ta-desk-head {
    transform-origin: 60px 52px;
    animation: ta-desk-shake var(--ta-duration-slow, 240ms) var(--ta-ease-out, ease-out) 2;
  }
  @keyframes ta-desk-shake {
    33% { transform: rotate(-6deg); }
    66% { transform: rotate(6deg); }
  }

  /* Ambient loops stand still at the "calm" motion level (tallao/motion `setMotionLevel`). */
  :global([data-tallao-motion="calm"]) .ta-desk-hand,
  :global([data-tallao-motion="calm"]) .ta-desk-code,
  :global([data-tallao-motion="calm"]) .ta-desk-bubble {
    animation: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .ta-desk-hand,
    .ta-desk-code,
    .ta-desk-bubble,
    .ta-desk--failed .ta-desk-head {
      animation: none;
    }
    .ta-desk-screen { transition: none; }
  }
  /* And nothing moves at "reduce", set by the app whatever the system says. */
  :global([data-tallao-motion="reduce"]) .ta-desk-hand,
  :global([data-tallao-motion="reduce"]) .ta-desk-code,
  :global([data-tallao-motion="reduce"]) .ta-desk-bubble,
  :global([data-tallao-motion="reduce"]) .ta-desk--failed .ta-desk-head {
    animation: none;
  }
  :global([data-tallao-motion="reduce"]) .ta-desk-screen { transition: none; }
</style>
