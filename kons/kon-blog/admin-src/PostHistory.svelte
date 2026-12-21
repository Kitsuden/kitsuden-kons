<!--
  The post's history ON THE SERVER: every saved version, whoever saved it and from whatever
  device. It is not the local draft (DraftIndicator), which only knows this browser.

  Restore writes that version's text and SEO fields back to the post and records the result as a
  new version, so a restore can be undone the same way. The status, the date, the address and the
  author do not move. The editor reloads the post afterwards (`onRestored`).
-->
<script lang="ts">
  import { Alert, Badge, Button, Dialog, Spinner } from "tallao";
  import { untrack } from "svelte";

  import { seg, type Api } from "./api";
  import type { RevisionSummary } from "./server-draft";
  import { confirmDialog } from "./ui/confirm.svelte";
  import { message } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";

  const {
    api,
    postId,
    open,
    dirty = false,
    onClose,
    onRestored,
  }: {
    api: Api;
    postId: string;
    open: boolean;
    /** The form holds changes nobody saved: restoring would throw them away. */
    dirty?: boolean;
    onClose: () => void;
    onRestored: () => void;
  } = $props();

  let revisions = $state<RevisionSummary[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let restoring = $state<string | null>(null);

  $effect(() => {
    if (open) untrack(() => void load());
  });

  async function load() {
    loading = true;
    try {
      revisions = (await api.get<{ docs?: RevisionSummary[] }>(`blog/${seg(postId)}/revisions`)).docs ?? [];
      error = null;
    } catch (e) {
      error = message(e) || "Could not load the history";
    } finally {
      loading = false;
    }
  }

  async function restore(revision: RevisionSummary) {
    const ok = await confirmDialog({
      title: "Restore this version?",
      description: dirty
        ? "The post goes back to this version's text and SEO fields, and what you changed without saving is lost. The current version stays in the history."
        : "The post goes back to this version's text and SEO fields. The current version stays in the history.",
      confirmLabel: "Restore",
    });
    if (!ok) return;
    restoring = revision.id;
    try {
      await api.post(`blog/${seg(postId)}/revisions/${seg(revision.id)}/restore`);
      toast.success("Version restored");
      onRestored();
    } catch (e) {
      failed("Could not restore the version", e);
    } finally {
      restoring = null;
    }
  }

  const who = (r: RevisionSummary) => r.writer?.name ?? (r.savedBy ? "An agent or a removed account" : "Before the history existed");
</script>

<Dialog {open} title="History" closeLabel="Close" {onClose}>
  <p class="dim">Every saved version of this post, on the server. The newest 50 are kept.</p>
  {#if error}
    <Alert variant="error">{error}</Alert>
  {:else if loading}
    <div class="center"><Spinner label="Loading the history…" /></div>
  {:else if revisions.length === 0}
    <p class="dim">No saved versions yet. The first one is written when the post is saved.</p>
  {:else}
    <ol class="list">
      {#each revisions as revision, i (revision.id)}
        <li>
          <span class="what">
            <span class="title">{revision.title || "Untitled"}</span>
            <span class="dim">{new Date(revision.createdAt).toLocaleString()} · {who(revision)} · {revision.words} words</span>
          </span>
          {#if i === 0}
            <Badge variant="secondary">Current</Badge>
          {:else}
            <Button variant="soft" size="sm" loading={restoring === revision.id} disabled={restoring !== null} onclick={() => restore(revision)}>
              Restore
            </Button>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
</Dialog>

<style>
  .dim {
    margin: 0 0 0.75rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .center {
    display: flex;
    justify-content: center;
    padding: 2rem 0;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    max-height: 24rem;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.5rem 0;
    border-bottom: 1px solid rgb(var(--ta-border));
  }
  .what {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .what .dim {
    margin: 0;
  }
  .title {
    overflow: hidden;
    font-size: var(--kon-text-sm);
    white-space: nowrap;
    text-overflow: ellipsis;
  }
</style>
