<!--
  The version history and its approval workflow: a draft is submitted for review, a reviewer approves
  it or asks for changes, an approved version is published. Each version's files open under it.
-->
<script lang="ts">
  import { Badge, Button, Dialog, EmptyState, Field, Input, Select, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { CHANGE_TYPES, formatDateTime, statusVariant, versionStatusLabel } from "../format";
  import type { DocDetail, List, Version } from "../types";
  import { CANCEL, CLOSE } from "../ui/labels";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import { unsaved } from "../ui/unsaved.svelte";
  import VersionFiles from "./VersionFiles.svelte";

  const {
    api,
    doc,
    onChanged,
    onCount,
    createVersion,
  }: {
    api: Api;
    doc: DocDetail;
    onChanged: () => unknown;
    onCount: (n: number) => void;
    createVersion: (changeType: string, changelog: string) => Promise<boolean>;
  } = $props();

  let versions = $state<Version[]>([]);
  let notes = $state<Record<string, string>>({});
  let busy = $state<string | null>(null);
  let filesOf = $state<string | null>(null);

  let creating = $state(false);
  let form = $state({ changeType: "minor", changelog: "" });
  let saving = $state(false);
  const guard = unsaved(() => form, { open: () => creating });

  const data = createLoad(async () => {
    versions = (await api.get<List<Version>>(`documents/${seg(doc.id)}/versions`)).docs ?? [];
    onCount(versions.length);
  });

  $effect(() => {
    untrack(data.load);
  });

  async function act(v: Version, what: "submit" | "approve" | "changes" | "publish") {
    busy = `${v.id}:${what}`;
    try {
      if (what === "submit") {
        await api.post(`versions/${seg(v.id)}/submit`);
        toast.success(`v${v.versionNumber} submitted for review`);
      } else if (what === "publish") {
        await api.post(`versions/${seg(v.id)}/publish`);
        toast.success(`v${v.versionNumber} published`);
      } else {
        const decision = what === "approve" ? "approved" : "changes_requested";
        await api.post(`versions/${seg(v.id)}/review`, { decision, notes: notes[v.id]?.trim() || undefined });
        toast.success(what === "approve" ? `v${v.versionNumber} approved` : `Changes requested on v${v.versionNumber}`);
        notes = { ...notes, [v.id]: "" };
      }
      await data.load();
      await onChanged();
    } catch (e) {
      failed(`Could not ${what === "changes" ? "request changes" : what} v${v.versionNumber}`, e);
    } finally {
      busy = null;
    }
  }

  function openNew() {
    form = { changeType: "minor", changelog: "" };
    creating = true;
  }

  async function saveNew() {
    if (!form.changelog.trim() || saving) return;
    saving = true;
    const ok = await createVersion(form.changeType, form.changelog.trim());
    saving = false;
    if (ok) {
      creating = false;
      await data.load();
    }
  }
</script>

<div class="versions">
  <div class="top">
    <h3>Version history</h3>
    <Button size="sm" onclick={openNew}>New version</Button>
  </div>
  <Loadable load={data} lines={4} errorTitle="Could not load the versions">
    {#if versions.length === 0}
      <EmptyState size="sm" level={null} title="No versions yet" actionLabel="New version" onAction={openNew} />
    {:else}
      <ul class="list">
        {#each versions as v (v.id)}
          <li class="version" data-hud-row data-id={v.id}>
            <div class="head">
              <code class="num">v{v.versionNumber}</code>
              <Badge variant={statusVariant(v.status)}>{versionStatusLabel(v.status)}</Badge>
              <span class="when">{formatDateTime(v.createdAt)}</span>
            </div>
            <p class="log">{v.changelog || "No changelog"}</p>
            <p class="by">By {v.createdById || "unknown"}</p>
            <div class="acts">
              {#if v.status === "draft" || v.status === "changes_requested"}
                <Button variant="secondary" size="sm" loading={busy === `${v.id}:submit`} onclick={() => act(v, "submit")}>
                  Submit for review
                </Button>
              {:else if v.status === "review_pending"}
                <Button size="sm" loading={busy === `${v.id}:approve`} onclick={() => act(v, "approve")}>Approve</Button>
                <Button variant="secondary" size="sm" loading={busy === `${v.id}:changes`} onclick={() => act(v, "changes")}>
                  Request changes
                </Button>
                <Input
                  class="notes"
                  aria-label={`Review notes for v${v.versionNumber}`}
                  placeholder="Review notes"
                  value={notes[v.id] ?? ""}
                  oninput={(e: Event) => (notes = { ...notes, [v.id]: (e.currentTarget as HTMLInputElement).value })}
                />
              {:else if v.status === "approved"}
                <Button size="sm" loading={busy === `${v.id}:publish`} onclick={() => act(v, "publish")}>Publish</Button>
              {/if}
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={filesOf === v.id}
                onclick={() => (filesOf = filesOf === v.id ? null : v.id)}
              >
                Files ({v.fileCount ?? 0})
              </Button>
            </div>
            {#if filesOf === v.id}
              <VersionFiles {api} version={v} onUploaded={() => void data.load()} />
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </Loadable>
</div>

<Dialog bind:open={creating} canClose={guard.canClose} title="New version" closeLabel={CLOSE} size="md">
  <p class="hint">The new draft starts from what is in the Content tab's editor.</p>
  <form
    class="form"
    aria-label="New version"
    onsubmit={(e) => {
      e.preventDefault();
      void saveNew();
    }}
  >
    <Field label="Change type">
      <Select bind:value={form.changeType} options={CHANGE_TYPES} />
    </Field>
    <Field label="Changelog" required>
      <Textarea bind:value={form.changelog} rows={3} maxlength={5000} placeholder="Describe what changed" />
    </Field>
  </form>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (creating = false)}>{CANCEL}</Button>
    <Button loading={saving} disabled={!form.changelog.trim()} onclick={saveNew}>Create version</Button>
  {/snippet}
</Dialog>

<style>
  .versions,
  .list,
  .form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  h3 {
    margin: 0;
  }

  .list {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .version {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    padding: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .head,
  .acts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .acts {
    margin-top: 0.375rem;
  }

  .acts :global(.notes) {
    flex: 1 1 10rem;
    width: auto;
  }

  .when {
    margin-left: auto;
  }

  .when,
  .log,
  .by,
  .hint {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  .log,
  .by,
  .hint {
    margin: 0;
    overflow-wrap: anywhere;
  }
</style>
