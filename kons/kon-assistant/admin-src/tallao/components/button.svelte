<!--
  tallao — Button
  Extracted from the Kitsuden admin and decoupled from Tailwind.
-->
<script lang="ts">
  import { cn } from "$lib/utils";

  interface Props {
    /** `danger-ghost`: the quiet destructive action (red text, no fill until hover),
        for a row or a bar where a filled red button would weigh too much.
        `aurora`: the primary fill inside a slowly turning accent border with a soft glow, for the
        ONE main action of a page (a landing's call to action); still under reduced motion. */
    variant?: "primary" | "secondary" | "danger" | "danger-ghost" | "ghost" | "outline" | "soft" | "aurora";
    size?: "sm" | "md" | "lg" | "icon";
    type?: "button" | "submit" | "reset";
    disabled?: boolean;
    loading?: boolean;
    class?: string;
    href?: string;
    /** Accessible name: essential on an icon-only button. */
    ariaLabel?: string;
    title?: string;
    children?: import("svelte").Snippet;
    onclick?: (e: MouseEvent) => void;
    /** Any other attribute (aria-*, data-*, events) and attachments ({@attach}) go to the element:
        that way a Popover, a Menu or a Tooltip can use the button as its trigger. */
    [key: string | symbol]: unknown;
  }

  const {
    variant = "primary",
    size = "md",
    type = "button",
    disabled = false,
    loading = false,
    class: className = "",
    href,
    ariaLabel,
    title,
    children,
    onclick,
    ...rest
  }: Props = $props();
</script>

{#snippet content()}
  {#if loading}
    <span class="ta-btn-spinner" aria-hidden="true"></span>
  {/if}
  {@render children?.()}
{/snippet}

{#if href}
  <!-- A disabled link loses its href (it stops navigating and receiving Tab),
       as the APG recommends: role="link" + aria-disabled still announce it. -->
  <a
    {...rest}
    href={disabled || loading ? undefined : href}
    role={disabled || loading ? "link" : undefined}
    class={cn("ta-btn", `ta-btn--${variant}`, `ta-btn--${size}`, className)}
    aria-disabled={disabled || loading ? "true" : undefined}
    aria-busy={loading || undefined}
    aria-label={ariaLabel}
    {title}
    onclick={disabled || loading ? undefined : onclick}
  >
    {@render content()}
  </a>
{:else}
  <button
    {...rest}
    {type}
    class={cn("ta-btn", `ta-btn--${variant}`, `ta-btn--${size}`, className)}
    disabled={disabled || loading}
    {onclick}
    aria-label={ariaLabel}
    {title}
    aria-busy={loading || undefined}
  >
    {@render content()}
  </button>
{/if}

<style>
  .ta-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    font-family: inherit;
    font-weight: 500;
    border-radius: var(--ta-radius);
    border: 1px solid transparent;
    cursor: pointer;
    text-decoration: none;
    transition:
      background-color 0.2s,
      color 0.2s,
      border-color 0.2s,
      opacity 0.2s;
    outline: none;
  }

  .ta-btn:focus-visible {
    box-shadow: 0 0 0 2px rgb(var(--ta-bg)), 0 0 0 4px rgb(var(--ta-accent) / 0.6);
  }

  .ta-btn:disabled,
  .ta-btn[aria-disabled="true"] {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* — Sizes — */
  .ta-btn--sm { padding: 0.375rem 0.75rem; font-size: var(--ta-text-xs, 0.75rem); gap: 0.375rem; }
  .ta-btn--md { padding: 0.5rem 1rem; font-size: 0.875rem; }
  .ta-btn--lg { padding: 0.75rem 1.5rem; font-size: 1rem; }
  .ta-btn--icon { padding: 0.5rem; }

  /* — Variants — */
  /* The accent is light enough to read as text on a dark surface, which leaves it too light
     under white text (3.96:1). A fill is the same hue darkened until the text on it reaches
     4.5:1; `--ta-accent-fill` and `--ta-accent-fill-hover` override it. */
  .ta-btn--primary {
    background: var(--ta-accent-fill, color-mix(in srgb, rgb(var(--ta-accent)) 88%, black));
    color: rgb(var(--ta-on-accent));
  }
  .ta-btn--primary:hover:not(:disabled) {
    background: var(--ta-accent-fill-hover, color-mix(in srgb, rgb(var(--ta-accent)) 76%, black));
  }
  .ta-btn--primary:active:not(:disabled) {
    background: rgb(var(--ta-accent-dim));
  }

  .ta-btn--secondary {
    background: rgb(var(--ta-surface));
    color: rgb(var(--ta-text));
    border-color: rgb(var(--ta-border));
  }
  .ta-btn--secondary:hover:not(:disabled) {
    background: rgb(var(--ta-elevated));
  }

  /* Same for the destructive fill: `--ta-danger` is a light tone (2.8:1 under white). */
  .ta-btn--danger {
    background: var(--ta-danger-fill, color-mix(in srgb, rgb(var(--ta-danger)) 70%, black));
    color: rgb(var(--ta-on-danger-fill, 255 255 255));
  }
  .ta-btn--danger:hover:not(:disabled) {
    background: var(--ta-danger-fill-hover, color-mix(in srgb, rgb(var(--ta-danger)) 60%, black));
  }

  .ta-btn--danger-ghost {
    background: transparent;
    color: rgb(var(--ta-danger));
  }
  .ta-btn--danger-ghost:hover:not(:disabled) {
    background: rgb(var(--ta-danger) / 0.12);
  }
  .ta-btn--danger-ghost:focus-visible {
    box-shadow: 0 0 0 2px rgb(var(--ta-bg)), 0 0 0 4px rgb(var(--ta-danger) / 0.6);
  }

  .ta-btn--ghost {
    background: transparent;
    color: rgb(var(--ta-text-dim));
  }
  .ta-btn--ghost:hover:not(:disabled) {
    color: rgb(var(--ta-text));
    background: rgb(var(--ta-elevated) / 0.5);
  }

  /* Accent tint: a highlighted action that is not the primary one. */
  .ta-btn--soft {
    background: rgb(var(--ta-accent) / 0.12);
    border-color: rgb(var(--ta-accent) / 0.35);
    color: rgb(var(--ta-accent-text, var(--ta-accent)));
  }
  .ta-btn--soft:hover:not(:disabled) {
    background: rgb(var(--ta-accent) / 0.2);
    border-color: rgb(var(--ta-accent) / 0.55);
  }

  .ta-btn--outline {
    background: transparent;
    border-color: rgb(var(--ta-muted));
    color: rgb(var(--ta-text));
  }
  .ta-btn--outline:hover:not(:disabled) {
    background: rgb(var(--ta-elevated));
  }

  /* The one main action of a page: the primary fill (padding-box) over a conic gradient of the two
     accents (border-box) that turns through a registered angle. It only turns when motion is
     allowed: under prefers-reduced-motion or data-tallao-motion="reduce" the border stays still. */
  .ta-btn--aurora {
    --ta-aurora-fill: var(--ta-accent-fill, color-mix(in srgb, rgb(var(--ta-accent)) 88%, black));
    border: 1.5px solid transparent;
    background:
      linear-gradient(var(--ta-aurora-fill), var(--ta-aurora-fill)) padding-box,
      conic-gradient(
          from var(--ta-aurora-angle),
          rgb(var(--ta-accent-hover)),
          rgb(var(--ta-accent-2)),
          rgb(var(--ta-accent-hover))
        )
        border-box;
    color: rgb(var(--ta-on-accent));
    box-shadow: 0 0 18px -4px rgb(var(--ta-accent) / 0.55);
  }
  .ta-btn--aurora:hover:not(:disabled) {
    --ta-aurora-fill: var(--ta-accent-fill-hover, color-mix(in srgb, rgb(var(--ta-accent)) 76%, black));
    box-shadow: 0 0 24px -4px rgb(var(--ta-accent) / 0.7);
  }
  .ta-btn--aurora:focus-visible {
    box-shadow: 0 0 0 2px rgb(var(--ta-bg)), 0 0 0 4px rgb(var(--ta-accent) / 0.6), 0 0 18px -4px rgb(var(--ta-accent) / 0.55);
  }

  @property --ta-aurora-angle {
    syntax: "<angle>";
    inherits: false;
    initial-value: 0deg;
  }

  @keyframes ta-aurora-spin {
    to { --ta-aurora-angle: 360deg; }
  }

  @media (prefers-reduced-motion: no-preference) {
    .ta-btn--aurora {
      animation: ta-aurora-spin 4s linear infinite;
    }
    .ta-btn--aurora:hover:not(:disabled) {
      animation-duration: 1.6s;
    }
    :global([data-tallao-motion="reduce"]) .ta-btn--aurora {
      animation: none;
    }
  }

  .ta-btn-spinner {
    width: 1em;
    height: 1em;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: ta-spin 0.7s linear infinite;
    flex-shrink: 0;
  }

  @keyframes ta-spin {
    to { transform: rotate(360deg); }
  }

  /* Reduced motion: the busy mark stays, still (aria-busy says the rest). */
  @media (prefers-reduced-motion: reduce) {
    .ta-btn-spinner { animation: none; border-style: dashed; border-right-color: currentColor; }
    .ta-btn { transition: none; }
  }

  /* On touch screens: sm and md reach the 44px of WCAG 2.5.5 (icon-only, 44×44). */
  @media (pointer: coarse) {
    .ta-btn { min-height: 2.75rem; }
    .ta-btn--icon { min-width: 2.75rem; }
  }
  /* Ambient loop: stands still at the "calm" motion level (tallao/motion `setMotionLevel`). */
  :global([data-tallao-motion="calm"]) .ta-btn--aurora { animation: none; }
</style>
