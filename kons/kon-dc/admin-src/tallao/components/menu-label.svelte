<!-- tallao — MenuLabel: heading of a group of options inside a DropdownMenu (cannot be chosen). -->
<script lang="ts">
  const { children }: { children: import("svelte").Snippet } = $props();
</script>

<div role="presentation" class="ta-menu-label">{@render children()}</div>

<style>
  .ta-menu-label {
    padding: 0.35rem 0.6rem 0.2rem;
    font-size: var(--ta-text-xs, 0.75rem);
    font-weight: var(--ta-weight-strong, 600);
    letter-spacing: var(--ta-label-tracking, 0.04em);
    text-transform: var(--ta-label-case, uppercase);
    color: rgb(var(--ta-text-dim));
  }
</style>
