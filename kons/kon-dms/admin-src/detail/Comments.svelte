<!-- Comments on the document, with their replies: post, reply, resolve, delete (deleting asks first). -->
<script lang="ts">
  import { Badge, Button, EmptyState, Field, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { formatDateTime } from "../format";
  import type { Comment, DocDetail, List } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";

  const { api, doc }: { api: Api; doc: DocDetail } = $props();

  let comments = $state<Comment[]>([]);
  let text = $state("");
  let replyTo = $state<Comment | null>(null);
  let posting = $state(false);

  const data = createLoad(async () => {
    comments = (await api.get<List<Comment>>(`documents/${seg(doc.id)}/comments`, { limit: 100 })).docs ?? [];
  });

  $effect(() => {
    untrack(data.load);
  });

  async function post() {
    if (!text.trim() || posting) return;
    posting = true;
    try {
      await api.post(`documents/${seg(doc.id)}/comments`, {
        content: text.trim(),
        versionId: doc.currentVersion?.id ?? undefined,
        parentId: replyTo?.id ?? undefined,
      });
      text = "";
      replyTo = null;
      await data.load();
    } catch (e) {
      failed("Could not post the comment", e);
    } finally {
      posting = false;
    }
  }

  async function resolve(c: Comment) {
    try {
      await api.post(`comments/${seg(c.id)}/resolve`);
      await data.load();
    } catch (e) {
      failed("Could not resolve the comment", e);
    }
  }

  async function remove(c: Comment) {
    const ok = await confirmDialog({
      title: "Delete this comment?",
      description: c.replies?.length ? "The comment and its replies are deleted. This cannot be undone." : "This cannot be undone.",
      confirmLabel: "Delete",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await api.del(`comments/${seg(c.id)}`);
      toast.success("Comment deleted");
      await data.load();
    } catch (e) {
      failed("Could not delete the comment", e);
    }
  }
</script>

<div class="comments">
  <form
    class="new"
    aria-label="Add a comment"
    onsubmit={(e) => {
      e.preventDefault();
      void post();
    }}
  >
    {#if replyTo}
      <p class="replying">
        Replying to {replyTo.userId}
        <Button variant="ghost" size="sm" onclick={() => (replyTo = null)}>Cancel reply</Button>
      </p>
    {/if}
    <Field label={replyTo ? "Reply" : "Add a comment"}>
      <Textarea bind:value={text} rows={2} maxlength={20000} />
    </Field>
    <div class="end">
      <Button type="submit" size="sm" loading={posting} disabled={!text.trim()}>Post</Button>
    </div>
  </form>

  <Loadable load={data} lines={3} errorTitle="Could not load the comments">
    {#if comments.length === 0}
      <EmptyState size="sm" level={null} title="No comments yet" />
    {:else}
      <ul class="list">
        {#each comments as c (c.id)}
          <li class="comment" data-hud-row data-id={c.id}>
            <div class="head">
              <span class="who">{c.userId}</span>
              <span class="when">{formatDateTime(c.createdAt)}</span>
            </div>
            <p class="body">{c.content}</p>
            <div class="acts">
              <Button variant="ghost" size="sm" onclick={() => (replyTo = c)}>Reply</Button>
              {#if c.resolvedAt}
                <Badge variant="success" dot>Resolved</Badge>
              {:else}
                <Button variant="ghost" size="sm" onclick={() => resolve(c)}>Resolve</Button>
              {/if}
              <Button variant="danger-ghost" size="sm" onclick={() => remove(c)}>Delete</Button>
            </div>
            {#if c.replies?.length}
              <ul class="replies">
                {#each c.replies as r (r.id)}
                  <li>
                    <div class="head">
                      <span class="who">{r.userId}</span>
                      <span class="when">{formatDateTime(r.createdAt)}</span>
                    </div>
                    <p class="body">{r.content}</p>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </Loadable>
</div>

<style>
  .comments,
  .new,
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .list,
  .replies {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .replying {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-accent));
  }

  .end {
    display: flex;
    justify-content: flex-end;
  }

  .comment {
    padding: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0 0.75rem;
  }

  .who {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }

  .when {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  .body {
    margin: 0.25rem 0 0;
    font-size: var(--kon-text-sm);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .acts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem;
    margin-top: 0.375rem;
  }

  .replies {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin-top: 0.75rem;
    margin-left: 0.5rem;
    padding-left: 0.75rem;
    border-left: 1px solid rgb(var(--ta-border));
  }
</style>
