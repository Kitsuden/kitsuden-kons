<!--
  tallao — Field
  Label + control + error. The <label> wraps the control, so clicking the label text focuses it
  and there is no need to make up ids.
  The control is named by the label text alone (`aria-labelledby` on its id), never by the text
  of a button, hint or error inside the same Field: a wrapping <label> would otherwise lend it all
  of its text ("Password Show password"). The kit's controls get that id through context, so the
  server's HTML already has it; any other control gets it when the page hydrates. A control with
  its own name (`aria-label`, `aria-labelledby`, a Checkbox with its own text) keeps it.
  With `error`, the control gets `aria-invalid="true"` and `aria-describedby` pointing at the
  message (added to any ids it already had), and both go when the error does (WCAG 3.3.1).
  `hint` is a quiet line under the control ("Empty: no budget"); the control's description points at
  it, and it stays out of the control's name (the <label> would otherwise read it as part of it).
-->
<script lang="ts">
  import { provideField } from "$lib/internal/field";
  import { cn } from "$lib/utils";

  interface Props {
    label: string;
    /** Error message under the control; it also marks the field. */
    error?: string;
    /** Help under the control: its accessible description, not part of its name. */
    hint?: string;
    required?: boolean;
    class?: string;
    children: import("svelte").Snippet;
  }

  const { label, error, hint, required = false, class: className = "", children }: Props = $props();

  const uid = $props.id();
  const errorId = `${uid}-error`;
  const hintId = `${uid}-hint`;
  const labelId = `${uid}-label`;
  let root = $state<HTMLLabelElement>();
  provideField(labelId);

  // The first control inside: a field, or a custom one that names its role.
  const CONTROL = "input:not([type=hidden]), select, textarea, [role=combobox], [role=spinbutton], [role=textbox]";

  // The name: the label text alone. A kit control already has it from context; any other first
  // control gets it here, unless it names itself or sits in a <label> of its own.
  $effect(() => {
    const control = root?.querySelector<HTMLElement>(CONTROL);
    if (!root || !control) return;
    const named = [...root.querySelectorAll("[aria-labelledby]")].some((el) =>
      (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).includes(labelId)
    );
    if (named || control.hasAttribute("aria-label") || control.hasAttribute("aria-labelledby")) return;
    if (control.closest("label") !== root) return;
    control.setAttribute("aria-labelledby", labelId);
    return () => {
      if (control.getAttribute("aria-labelledby") === labelId) control.removeAttribute("aria-labelledby");
    };
  });

  $effect(() => {
    const control = root?.querySelector<HTMLElement>(CONTROL);
    if (!control || !hint) return;
    const before = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    control.setAttribute("aria-describedby", [...before.filter((i) => i !== hintId), hintId].join(" "));
    return () => {
      const ids = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((i) => i && i !== hintId);
      if (ids.length) control.setAttribute("aria-describedby", ids.join(" "));
      else control.removeAttribute("aria-describedby");
    };
  });

  $effect(() => {
    const control = root?.querySelector<HTMLElement>(CONTROL);
    if (!control || !error) return;
    const before = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    const hadInvalid = control.getAttribute("aria-invalid");
    control.setAttribute("aria-invalid", "true");
    control.setAttribute("aria-describedby", [...before.filter((i) => i !== errorId), errorId].join(" "));
    return () => {
      const ids = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter((i) => i && i !== errorId);
      if (ids.length) control.setAttribute("aria-describedby", ids.join(" "));
      else control.removeAttribute("aria-describedby");
      if (hadInvalid === null) control.removeAttribute("aria-invalid");
      else control.setAttribute("aria-invalid", hadInvalid);
    };
  });
  // `required` reaches the control as aria-required: the asterisk is hidden from screen readers,
  // so without it they never hear that the field must be filled.
  $effect(() => {
    const control = root?.querySelector<HTMLElement>(CONTROL);
    if (!control || !required) return;
    const had = control.getAttribute("aria-required");
    control.setAttribute("aria-required", "true");
    return () => {
      if (had === null) control.removeAttribute("aria-required");
      else control.setAttribute("aria-required", had);
    };
  });
</script>

<label bind:this={root} class={cn("ta-field", error && "ta-field--error", className)}>
  <span class="ta-field-label" id={labelId}>
    {label}{#if required}<span class="ta-field-required" aria-hidden="true"> *</span>{/if}
  </span>
  {@render children()}
  {#if hint}
    <span class="ta-field-hint" id={hintId} aria-hidden="true">{hint}</span>
  {/if}
  {#if error}
    <span class="ta-field-error" id={errorId} role="alert">{error}</span>
  {/if}
</label>

<style>
  .ta-field {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    min-width: 0;
  }

  .ta-field-label {
    font-size: var(--ta-text-xs, 0.75rem);
    font-weight: 500;
    color: rgb(var(--ta-text-dim));
  }

  .ta-field-required {
    color: rgb(var(--ta-danger));
  }

  .ta-field-hint {
    font-size: var(--ta-text-xs, 0.75rem);
    color: rgb(var(--ta-text-dim));
  }

  .ta-field-error {
    font-size: var(--ta-text-xs, 0.75rem);
    color: rgb(var(--ta-danger));
  }

  .ta-field--error :global(input),
  .ta-field--error :global(select),
  .ta-field--error :global(textarea) {
    border-color: rgb(var(--ta-danger) / 0.6);
  }
</style>
