<!--
  The kon's "Desks" screen: one card per agent, live, the same agents as the room
  (office.svelte.ts reads them and keeps them live). A card opens the agent's desk.
  Oversight only: nothing here runs, approves or stops an agent. Arranging a desk is all it stores.
-->
<script lang="ts">
  import { AgentDesk, Badge, Button, EmptyState, Skeleton } from "tallao";

  import type { Api } from "./api";
  import DeskSheet from "./DeskSheet.svelte";
  import { defaultLook, toneOf, type Member } from "./floor";
  import type { Lang, Words } from "./labels";
  import LiveLamp from "./LiveLamp.svelte";
  import { Office } from "./office.svelte";
  import { failed } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";

  const {
    api,
    core,
    officeBase,
    lang,
    w,
  }: { api: Api; core: (path: string) => Promise<unknown | null>; officeBase: string; lang: Lang; w: Words } = $props();

  // Root remounts this with {#key base}: the office never outlives its base.
  // svelte-ignore state_referenced_locally
  const office = new Office({ api, core, officeBase });
  $effect(() => office.start());

  let openId = $state<string | null>(null);
  const opened = $derived(openId ? (office.members.get(openId) ?? null) : null);

  function noteOf(m: Member): string | undefined {
    if (m.pending.size > 0) return w.waitingNote(m.pending.size);
    if (m.queued > 0) return w.queuedNote(m.queued);
    return undefined;
  }

  async function saveDesk(agentId: string, body: { seat: number | null; look: string | null }) {
    try {
      await office.saveDesk(agentId, body);
      return true;
    } catch (e) {
      failed(w.saveFailed, e);
      return false;
    }
  }

  async function resetDesk(agentId: string) {
    try {
      await office.resetDesk(agentId);
      return true;
    } catch (e) {
      failed(w.resetFailed, e);
      return false;
    }
  }
</script>

<Panel title={w.floorTitle} description={w.floorDescription}>
  {#snippet status()}<LiveLamp live={office.live} {w} />{/snippet}
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => void office.reload()} loading={office.data.retrying}>{w.refresh}</Button>
  {/snippet}

  {#if office.data.loading}
    <ul class="floor" aria-hidden="true">
      {#each [0, 1, 2, 3] as i (i)}<li class="spot"><Skeleton class="spot-skeleton" /></li>{/each}
    </ul>
  {:else if office.data.error}
    <EmptyState variant="error" title={w.errorTitle} description={office.data.error} actionLabel={w.refresh} onAction={() => void office.reload()} level={3} />
  {:else if office.plan.length === 0}
    <EmptyState title={w.emptyTitle} description={w.emptyDescription} level={3} />
  {:else}
    <p class="summary">
      {w.counts(office.counts.waiting, office.counts.working, office.counts.trouble)}
      {#if office.counts.waiting > 0}<Badge variant="warning" size="sm">{w.pendingTitle}</Badge>{/if}
    </p>
    {#if !office.isAdmin}<p class="hint">{w.editorNote}</p>{/if}
    <ul class="floor">
      {#each office.plan as p (p.member.agentId)}
        {const m = $derived(p.member)}
        {const state = $derived(office.stateOf(m.agentId))}
        <li class="spot">
          <AgentDesk
            name={m.name}
            {state}
            look={p.look ?? defaultLook(m.agentId)}
            tone={toneOf(m.agentId)}
            bubble={m.pending.size > 0 ? String(m.pending.size) : undefined}
            note={noteOf(m)}
            data-agent={m.agentId}
          />
          <button type="button" class="spot-open" aria-label={w.openDesk(m.name)} onclick={() => (openId = m.agentId)}></button>
        </li>
      {/each}
    </ul>
  {/if}
</Panel>

{#if opened}
  <DeskSheet
    member={opened}
    deskState={office.stateOf(opened.agentId)}
    desk={office.desks.find((d) => d.agentId === opened.agentId) ?? null}
    seats={Math.max(office.plan.length + 4, 8)}
    isAdmin={office.isAdmin}
    agileOn={office.agileOn}
    {lang}
    {w}
    onSave={(body) => saveDesk(opened.agentId, body)}
    onReset={() => resetDesk(opened.agentId)}
    onClose={() => (openId = null)}
  />
{/if}

<style>
  .floor {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10.5rem, 1fr));
    gap: 0.75rem;
  }
  .spot {
    position: relative;
    border-radius: var(--ta-radius-lg, 0.75rem);
    min-width: 0;
  }
  .spot :global(.spot-skeleton) {
    height: 12rem;
    border-radius: inherit;
  }
  /* The whole desk opens it: a button laid over the figure (a figure cannot sit in a button). */
  .spot-open {
    position: absolute;
    inset: 0;
    width: 100%;
    border: 0;
    border-radius: inherit;
    background: transparent;
    cursor: pointer;
  }
  .spot-open:hover {
    background: rgb(var(--ta-text) / 0.04);
  }
  .spot-open:focus-visible {
    outline: 2px solid rgb(var(--ta-accent));
    outline-offset: 2px;
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin: 0 0 0.75rem;
    color: rgb(var(--ta-text-dim));
    font-size: 0.875rem;
    font-variant-numeric: tabular-nums;
  }
  .hint {
    margin: -0.25rem 0 0.75rem;
    color: rgb(var(--ta-text-dim));
    font-size: 0.8125rem;
  }
</style>
