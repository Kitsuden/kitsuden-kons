<!--
  The answers people rated, newest first: the question, the answer, the rating and the comment. The bad
  ones are what to teach next. GET /bots/:id/feedback (admins).
-->
<script lang="ts">
  import { Badge, Button, ToggleGroup } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import type { Bot, Feedback } from "../types";
  import { createLoad } from "../ui/load.svelte";
  import Loadable from "../ui/Loadable.svelte";
  import Panel from "../ui/Panel.svelte";

  const {
    api,
    bot,
    onRead,
  }: { api: Api; bot: Bot; onRead: (conversationId: string, label: string) => void } = $props();

  let rating = $state("down");
  let items = $state<Feedback[]>([]);
  const data = createLoad(async () => {
    items = (await api.get<{ data: Feedback[] }>(`bots/${seg(bot.id)}/feedback`, { rating: rating === "down" ? "down" : undefined })).data ?? [];
  });
  $effect(() => {
    void rating;
    untrack(data.load);
  });

  const when = (iso: string | null) => (iso ? String(iso).replace("T", " ").slice(0, 16) : "");
  const clip = (s: string | null, n = 220) => (!s ? "" : s.length > n ? `${s.slice(0, n)}…` : s);
</script>

<Panel title="Rated answers" description="What people thought of the answers. A bad one usually means something to teach it.">
  {#snippet status()}
    {#if data.ready}<Badge variant={rating === "down" && items.length ? "warning" : "default"}>{items.length}</Badge>{/if}
  {/snippet}
  {#snippet actions()}
    <ToggleGroup
      label="Which ratings"
      bind:value={rating}
      options={[
        { value: "down", label: "Bad" },
        { value: "all", label: "All" },
      ]}
    />
  {/snippet}
  <Loadable
    load={data}
    empty={items.length === 0}
    emptyTitle={rating === "down" ? "No bad ratings" : "No ratings yet"}
    emptyDescription={rating === "down" ? "Nobody rated an answer down." : "People rate answers in the chat with a thumb up or down."}
    errorTitle="The ratings did not load"
  >
    <ul class="list">
      {#each items as f (f.messageId)}
        <li data-hud-row data-id={f.conversationId}>
          <div class="head">
            <Badge variant={f.rating === 1 ? "success" : "error"} dot>{f.rating === 1 ? "Good" : "Bad"}</Badge>
            <time datetime={f.at ?? undefined}>{when(f.at)}</time>
            <span class="grow"></span>
            <Button size="sm" variant="ghost" data-row-open onclick={() => onRead(f.conversationId, `Rated ${when(f.at)}`)}>Read the conversation</Button>
          </div>
          {#if f.question}<p class="q"><span class="tag">Asked</span>{clip(f.question)}</p>{/if}
          <p class="a"><span class="tag">{bot.name}</span>{clip(f.answer)}</p>
          {#if f.comment}<blockquote>{f.comment}</blockquote>{/if}
        </li>
      {/each}
    </ul>
  </Loadable>
</Panel>


<style>
  .list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    padding: 0.75rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-md, 0.5rem);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  time {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .grow {
    flex: 1;
  }
  p {
    margin: 0;
    font-size: var(--kon-text-sm);
    overflow-wrap: anywhere;
  }
  .tag {
    display: inline-block;
    min-width: 4.5rem;
    margin-right: 0.5rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  blockquote {
    margin: 0;
    padding-left: 0.75rem;
    border-left: 2px solid rgb(var(--ta-warning));
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text));
  }
</style>
