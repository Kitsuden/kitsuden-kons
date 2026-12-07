<!-- The caller's unread workflow notifications: review requested, approved, changes requested, published. -->
<script lang="ts">
  import { Badge, Button, Pagination } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { formatDateTime, noticeLabel } from "../format";
  import type { List, Notice } from "../types";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import Panel from "../ui/Panel.svelte";

  const { api, onOpen, onChanged }: { api: Api; onOpen: (id: string) => void; onChanged: () => void } = $props();

  let notices = $state<Notice[]>([]);
  let page = $state(1);
  let pages = $state(1);
  let busy = $state(false);

  const data = createLoad(async () => {
    const r = await api.get<List<Notice>>("notifications", { unreadOnly: "true", page, limit: 25 });
    notices = r.docs ?? [];
    pages = Math.max(1, r.pagination?.totalPages ?? 1);
  });

  $effect(() => {
    untrack(data.load);
  });

  const unread = $derived(notices.filter((n) => !n.read).length);

  async function markRead(n: Notice) {
    try {
      await api.post(`notifications/${seg(n.id)}/read`);
      notices = notices.map((x) => (x.id === n.id ? { ...x, read: true } : x));
      onChanged();
    } catch (e) {
      failed("Could not mark the notification as read", e);
    }
  }

  async function markAll() {
    busy = true;
    try {
      await api.post("notifications/read-all");
      notices = notices.map((n) => ({ ...n, read: true }));
      toast.success("All marked as read");
      onChanged();
    } catch (e) {
      failed("Could not mark the notifications as read", e);
    } finally {
      busy = false;
    }
  }
</script>

<Panel title="Notification inbox" description="What the approval workflow asks of you, newest first.">
  {#snippet status()}
    {#if data.ready && unread}<Badge variant="accent">{unread} unread</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    {#if unread}<Button variant="secondary" loading={busy} onclick={markAll}>Mark all read</Button>{/if}
  {/snippet}
  <Loadable load={data} empty={notices.length === 0} emptyTitle="No notifications" errorTitle="Could not load the notifications">
    <ul class="notices">
      {#each notices as n (n.id)}
        <li class="notice" class:read={n.read} data-hud-row data-id={n.id}>
          <div class="text">
            <div class="head">
              <h3>{noticeLabel(n.type)}</h3>
              <span class="when">{formatDateTime(n.createdAt)}</span>
            </div>
            <p>{n.message}</p>
          </div>
          <div class="acts">
            <Button variant="ghost" size="sm" data-row-open onclick={() => onOpen(n.documentId)}>View document</Button>
            {#if !n.read}<Button variant="ghost" size="sm" onclick={() => markRead(n)}>Mark read</Button>{/if}
          </div>
        </li>
      {/each}
    </ul>
    {#if pages > 1}
      <Pagination bind:page pageCount={pages} onchange={() => void data.load()} />
    {/if}
  </Loadable>
</Panel>


<style>
  .notices {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .notice {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 0.5rem 1rem;
    padding: 0.625rem 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius);
  }

  .notice.read {
    opacity: 0.7;
  }

  .text {
    flex: 1 1 16rem;
    min-width: 0;
  }

  .head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0 0.75rem;
  }

  h3 {
    margin: 0;
  }

  .when,
  p {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  p {
    margin: 0.125rem 0 0;
    overflow-wrap: anywhere;
  }

  .acts {
    display: flex;
    gap: 0.25rem;
  }
</style>
