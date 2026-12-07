<!--
  The diagrams of the version being edited. A rendered SVG is drawn as an image (an image runs no
  script and reaches nothing of the admin), never put into the page as markup; without one, the
  start of its source is shown as text.
-->
<script lang="ts">
  import { Button, Dialog, EmptyState, Field, Input, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { editable } from "../format";
  import type { Diagram, List, Version } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import { CANCEL, CLOSE } from "../ui/labels";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import { unsaved } from "../ui/unsaved.svelte";

  const { api, version }: { api: Api; version: Version | null } = $props();

  let diagrams = $state<Diagram[]>([]);
  let adding = $state(false);
  let saving = $state(false);
  let form = $state({ name: "", source: "" });
  const guard = unsaved(() => form, { open: () => adding });

  const data = createLoad(async () => {
    diagrams = version ? ((await api.get<List<Diagram>>(`versions/${seg(version.id)}/diagrams`)).docs ?? []) : [];
  });

  $effect(() => {
    untrack(data.load);
  });

  const canAdd = $derived(!!version && editable(version.status));
  const svgSrc = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  function openNew() {
    form = { name: "", source: "" };
    adding = true;
  }

  async function save() {
    if (!version || !form.name.trim() || saving) return;
    saving = true;
    try {
      await api.post(`versions/${seg(version.id)}/diagrams`, {
        name: form.name.trim(),
        sourceXml: form.source || undefined,
      });
      toast.success(`Diagram "${form.name.trim()}" added`);
      adding = false;
      await data.load();
    } catch (e) {
      failed("Could not add the diagram", e);
    } finally {
      saving = false;
    }
  }

  async function remove(d: Diagram) {
    const ok = await confirmDialog({
      title: `Delete the diagram "${d.name}"?`,
      description: "Content that embeds it shows nothing in its place. This cannot be undone.",
      confirmLabel: "Delete",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await api.del(`diagrams/${seg(d.id)}`);
      toast.success("Diagram deleted");
      await data.load();
    } catch (e) {
      failed("Could not delete the diagram", e);
    }
  }
</script>

<div class="diagrams">
  <div class="top">
    <h3>Diagrams{version ? ` of v${version.versionNumber}` : ""}</h3>
    <Button size="sm" disabled={!canAdd} onclick={openNew}>Add diagram</Button>
  </div>
  {#if !version}
    <EmptyState size="sm" level={null} title="No version yet" description="Diagrams belong to a version." />
  {:else}
    <Loadable load={data} lines={3} errorTitle="Could not load the diagrams">
      {#if diagrams.length === 0}
        <EmptyState size="sm" level={null} title="No diagrams for this version" />
      {:else}
        <ul class="list">
          {#each diagrams as d (d.id)}
            <li class="diagram" data-hud-row data-id={d.id}>
              <div class="head">
                <h4>{d.name}</h4>
                <code>[[diagram:{d.id}]]</code>
                <Button variant="danger-ghost" size="sm" ariaLabel={`Delete the diagram ${d.name}`} onclick={() => remove(d)}>
                  Delete
                </Button>
              </div>
              {#if d.renderedSvg}
                <img class="svg" src={svgSrc(d.renderedSvg)} alt={d.name} />
              {:else if d.sourceXml}
                <pre>{d.sourceXml.slice(0, 500)}{d.sourceXml.length > 500 ? "…" : ""}</pre>
              {:else}
                <p class="note">No preview available</p>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </Loadable>
  {/if}
</div>

<Dialog bind:open={adding} canClose={guard.canClose} title="Add diagram" closeLabel={CLOSE} size="md">
  <form
    class="form"
    aria-label="Add diagram"
    onsubmit={(e) => {
      e.preventDefault();
      void save();
    }}
  >
    <Field label="Name" required>
      <Input bind:value={form.name} maxlength={255} placeholder="Diagram name" />
    </Field>
    <Field label="Source (draw.io XML or JSON)">
      <Textarea bind:value={form.source} rows={6} mono placeholder="Paste the diagram's source" />
    </Field>
  </form>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (adding = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!form.name.trim()} onclick={save}>Add diagram</Button>
  {/snippet}
</Dialog>

<style>
  .diagrams,
  .list,
  .form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .top,
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .top {
    justify-content: space-between;
  }

  h3,
  h4 {
    margin: 0;
  }

  h4 {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }

  .head code {
    flex: 1 1 auto;
    color: rgb(var(--ta-text-dim));
    overflow-wrap: anywhere;
  }

  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .diagram {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .svg {
    max-width: 100%;
    padding: 0.5rem;
    border-radius: var(--ta-radius-sm);
    background: #fff;
  }

  pre {
    margin: 0;
    max-height: 10rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--ta-font-mono);
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  .note {
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
