<!--
  The kon's "Office" screen: the agents in a pixel-art room, live (office.svelte.ts reads them).

  The room (room.ts lays it out, sprites.ts draws it) is a tallao Stage: it scales to the panel in
  whole steps so the pixels stay sharp, and it zooms and pans. Under a wall with the work board,
  a window and the live screen, every agent sits at its desk in pods of four; the lounge is at
  the bottom. What a desk says is never colour alone: the monitor shows a glyph of its own shape,
  a bubble says it in words, and each desk is a button named "Atlas: Working. Open the desk".

  Below the room, "Lately" lists the runs and proposals as they happen (ids and statuses only).
  Oversight only: nothing here runs, approves or stops an agent. Arranging a desk is all it stores.
-->
<script lang="ts">
  import { Badge, Button, EmptyState, PixelSprite, Skeleton, SpeechBubble, Stage } from "tallao";
  import { scaleIn } from "tallao/motion";

  import type { Api } from "./api";
  import DeskSheet from "./DeskSheet.svelte";
  import { defaultLook, toneOf, type DeskState } from "./floor";
  import type { Lang, Words } from "./labels";
  import LiveLamp from "./LiveLamp.svelte";
  import { Office } from "./office.svelte";
  import { activity, isNight, roomLayout, CELL_H, CELL_W, POD_H, POD_W, SCENE_W, WALL_H, type ActivityItem } from "./room";
  import { CHAIR, COOLER, COUNTER, DESK, LOCKERS, PLANT, SOFA, character, hands, monitor, raisedArm, type Sprite } from "./sprites";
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

  const layout = $derived(roomLayout(Math.max(-1, ...office.plan.map((p) => p.seat))));
  const lines = $derived(activity(office.members, office.events));
  const night = $derived(isNight(new Date(office.now)));
  const latest = $derived(lines.find((l) => l.live) ?? null);

  const BUBBLE: Partial<Record<DeskState, "warning" | "danger" | "success">> = {
    waiting: "warning",
    failed: "danger",
    blocked: "danger",
    done: "success",
  };

  function bubbleText(state: DeskState, pending: number): string {
    if (state === "waiting") return w.bubble.waiting(pending);
    if (state === "failed") return w.bubble.failed;
    if (state === "blocked") return w.bubble.blocked;
    return w.bubble.done;
  }

  function lineText(i: ActivityItem): string {
    if (i.kind === "proposal.decided") return w.decidedLine(i.name, i.status ?? "");
    let text = w.activity[i.kind](i.name);
    if ((i.kind === "run.finished" || i.kind === "run.failed") && i.durationMs != null) text += ` ${w.took(w.duration(i.durationMs))}`;
    if (i.kon) text += ` ${w.inKon(i.kon)}`;
    return text;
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

  /** Board notes: one per piece, up to three. */
  const notes = (n: number) => Array.from({ length: Math.min(n, 3) }, (_, i) => i);
</script>

{#snippet sprite(s: Sprite, x: number, y: number)}
  <div class="at" style:left="{x}px" style:top="{y}px">
    <PixelSprite frames={s.frames} palette={s.palette} fps={3} />
  </div>
{/snippet}

<Panel title={w.roomTitle} description={w.roomDescription}>
  {#snippet status()}<LiveLamp live={office.live} {w} />{/snippet}
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => void office.reload()} loading={office.data.retrying}>{w.refresh}</Button>
  {/snippet}

  {#if office.data.loading}
    <Skeleton class="room-skeleton" />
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

    <div class="frame">
    <Stage width={layout.width} height={layout.height} pixelated zoomable tools="bottom" label={w.roomLabel}>
      <!-- The wall: the work board, the window, the live screen. -->
      <div class="wall" style:height="{WALL_H}px"></div>
      <div class="baseboard" style:top="{WALL_H - 3}px"></div>

      <div class="board" style:left="12px" style:top="6px">
        <p class="board-title">{w.boardTitle}</p>
        <!-- With kon-agile: its queued and running work. Without it there is no work to count, so
             the board says how many agents are working (never a 0 under "Running" beside them). -->
        <div class="board-cols" style:grid-template-columns="repeat({office.agileOn ? 3 : 2}, 1fr)">
          {#each office.agileOn ? [{ label: w.boardQueued, n: office.counts.queued, tone: "q" }, { label: w.boardRunning, n: office.counts.running, tone: "r" }, { label: w.boardApprovals, n: office.counts.pending, tone: "a" }] : [{ label: w.boardWorking, n: office.counts.working, tone: "r" }, { label: w.boardApprovals, n: office.counts.pending, tone: "a" }] as col (col.tone)}
            <div class="board-col">
              <span class="board-label">{col.label}</span>
              <span class="board-n">{col.n}</span>
              <span class="board-notes" aria-hidden="true">
                {#each notes(col.n) as i (i)}<i class="note note--{col.tone}"></i>{/each}
              </span>
            </div>
          {/each}
        </div>
      </div>

      <div class={["window", { night }]} style:left="118px" style:top="6px" aria-hidden="true">
        <i class="tower" style="left: 4px; width: 14px; height: 18px"></i>
        <i class="tower" style="left: 20px; width: 10px; height: 25px"></i>
        <i class="tower" style="left: 33px; width: 16px; height: 14px"></i>
        <i class="tower" style="left: 52px; width: 9px; height: 22px"></i>
        <i class="tower" style="left: 64px; width: 15px; height: 17px"></i>
        <i class="mullion" style="left: 41px"></i>
        <i class="sill"></i>
      </div>

      <div class="screen" style:left="{SCENE_W - 12 - 96}px" style:top="8px">
        <span class={["screen-live", { on: office.live === "live" }]}>{office.live === "live" ? w.live : w.polling}</span>
        <span class="screen-agents">{w.screenAgents(office.plan.length)}</span>
        <span class="bars" aria-hidden="true">
          <i style:height="{Math.min(14, 2 + office.counts.working * 3)}px" class="bar bar--work"></i>
          <i style:height="{Math.min(14, 2 + office.counts.waiting * 3)}px" class="bar bar--wait"></i>
          <i style:height="{Math.min(14, 2 + office.counts.trouble * 3)}px" class="bar bar--bad"></i>
        </span>
      </div>

      <!-- The floor and a rug under each pod of four desks. -->
      <div class="floor" style:top="{WALL_H}px" style:height="{layout.height - WALL_H}px"></div>
      {#each layout.pods as pod (pod.index)}
        <div class="rug rug--{pod.index % 3}" style:left="{pod.x}px" style:top="{pod.y}px" style:width="{POD_W}px" style:height="{POD_H}px"></div>
      {/each}

      <!-- The desks. -->
      {#each office.plan as p (p.member.agentId)}
        {const m = $derived(p.member)}
        {const pos = $derived(layout.seats.get(p.seat))}
        {const state = $derived(office.stateOf(m.agentId))}
        {const look = $derived(p.look ?? defaultLook(m.agentId))}
        {const tone = $derived(toneOf(m.agentId))}
        {#if pos}
          <div class="cell cell--{state}" style:left="{pos.x}px" style:top="{pos.y}px" style:width="{CELL_W}px" style:height="{CELL_H}px" data-agent={m.agentId} data-state={state}>
            {@render sprite(CHAIR, 8, 3)}
            {#if state !== "offline"}
              {@render sprite(character(look, tone, m.agentId), 9, 1)}
              {#if state === "waiting"}{@render sprite(raisedArm(tone, m.agentId), 6, 0)}{/if}
            {/if}
            {@render sprite(DESK, 2, 14)}
            {@render sprite(monitor(state), 22, 5)}
            {#if state !== "offline" && state !== "waiting"}{@render sprite(hands(state, m.agentId), 9, 13)}{/if}

            <span class={["tag", { "tag--off": state === "offline" }]} style:left="{CELL_W / 2}px" style:top="{CELL_H - 6}px" aria-hidden="true">{m.name}</span>
            {#if BUBBLE[state]}
              <span class="say" style:left="15px" style:top="1px" aria-hidden="true">
                <span class="say-in" in:scaleIn>
                  <SpeechBubble pixel size="sm" tone={BUBBLE[state]} bob={state === "waiting"}>
                    {#snippet icon()}
                      <svg viewBox="0 0 8 8" aria-hidden="true">
                        {#if state === "waiting"}<path d="M2.5 2.5a1.5 1.5 0 1 1 2 1.4V5M4.5 6.5v.5" />
                        {:else if state === "done"}<path d="M1.5 4.5 3.2 6 6.5 2" />
                        {:else if state === "blocked"}<path d="M2.5 3.5V2.6a1.5 1.5 0 0 1 3 0v.9M1.8 3.5h4.4v3.2H1.8z" />
                        {:else}<path d="M4 1.5v3.2M4 6.2v.4" />{/if}
                      </svg>
                    {/snippet}
                    {bubbleText(state, m.pending.size)}
                  </SpeechBubble>
                </span>
              </span>
            {/if}
            <button type="button" class="seat" aria-label={w.seatLabel(m.name, w.states[state])} onclick={() => (openId = m.agentId)}></button>
          </div>
        {/if}
      {/each}

      <!-- The lounge. -->
      <div class="lounge" style:top="{layout.loungeY}px"></div>
      {@render sprite(LOCKERS, 14, layout.loungeY + 8)}
      {@render sprite(COUNTER, 44, layout.loungeY + 19)}
      {@render sprite(COOLER, 70, layout.loungeY + 17)}
      {@render sprite(PLANT, 128, layout.loungeY + 20)}
      {@render sprite(SOFA, 140, layout.loungeY + 21)}
      {@render sprite(PLANT, 174, layout.loungeY + 20)}
      {@render sprite(PLANT, 214, layout.loungeY + 20)}

      {#snippet overlay()}
        {#if latest}
          <p class="ticker" aria-hidden="true">
            <span class="ticker-dot"></span>{lineText(latest)} · {w.ago(office.now - latest.at)}
          </p>
        {/if}
      {/snippet}
    </Stage>
    </div>

    <section class="activity" aria-labelledby="office-activity">
      <h3 id="office-activity">{w.activityTitle}</h3>
      {#if lines.length === 0}
        <p class="hint">{w.activityEmpty}</p>
      {:else}
        <ul>
          {#each lines as line (line.key)}
            <li>
              <span class="when">{w.ago(office.now - line.at)}</span>
              <span class="what">{lineText(line)}</span>
              {#if line.live}<Badge variant="info" size="sm">{w.liveTag}</Badge>{/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>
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
  :global(.room-skeleton) {
    height: 22rem;
    border-radius: var(--ta-radius-lg, 0.75rem);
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

  /* The room keeps one palette, an illustration's: the frame around it is the panel's. */
  .frame {
    padding: 0.375rem;
    border-radius: var(--ta-radius-lg, 0.75rem);
    background: #17151d;
  }
  .at,
  .wall,
  .baseboard,
  .board,
  .window,
  .screen,
  .floor,
  .rug,
  .cell,
  .lounge {
    position: absolute;
  }
  .wall {
    left: 0;
    right: 0;
    top: 0;
    background: linear-gradient(#3f4356 0 6px, #4b4f63 6px);
  }
  .baseboard {
    left: 0;
    right: 0;
    height: 3px;
    background: #2e3140;
  }
  .floor {
    left: 0;
    right: 0;
    background:
      repeating-linear-gradient(#00000000 0 7px, #b07a48 7px 8px),
      repeating-linear-gradient(90deg, #00000000 0 31px, #b9834f 31px 32px),
      #c9915c;
  }
  .rug {
    border: 2px solid #00000030;
    background: var(--rug);
  }
  .rug--0 { --rug: #49657f; }
  .rug--1 { --rug: #4f6e57; }
  .rug--2 { --rug: #6b5676; }
  .lounge {
    left: 0;
    right: 0;
    height: 44px;
    border-top: 2px solid #8f5f39;
    background:
      linear-gradient(90deg, #00000000 0 120px, #2f5d62 120px 200px, #00000000 200px),
      #c58c58;
  }

  /* Wall pieces, in the scene's own pixels: their words are small on purpose, the same facts
     are in the summary above and in each desk's button. */
  .board {
    width: 96px;
    height: 36px;
    padding: 2px 3px;
    box-sizing: border-box;
    border: 2px solid #2b2833;
    background: #eef0f3;
    color: #2b2833;
    font: 600 5px/1 var(--ta-font-mono, ui-monospace, monospace);
    text-transform: uppercase;
  }
  .board-title {
    margin: 0 0 2px;
    padding-bottom: 1px;
    border-bottom: 1px solid #2b2833;
    font-size: 5px;
  }
  .board-cols {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 2px;
  }
  .board-col {
    display: grid;
    gap: 1px;
    min-width: 0;
  }
  .board-label {
    overflow: hidden;
    color: #55526a;
    font-size: 4px;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .board-n {
    font-size: 7px;
    font-variant-numeric: tabular-nums;
  }
  .board-notes {
    display: flex;
    gap: 1px;
    height: 4px;
  }
  .note {
    width: 4px;
    height: 4px;
  }
  .note--q { background: #f2c14e; }
  .note--r { background: #5ec8e5; }
  .note--a { background: #f28b6b; }

  .window {
    width: 84px;
    height: 34px;
    overflow: hidden;
    border: 2px solid #2b2833;
    background: linear-gradient(#8fd0ee, #c7ecf8);
  }
  .window.night {
    background: linear-gradient(#1b2340, #34406b);
  }
  .tower {
    position: absolute;
    bottom: 0;
    background:
      repeating-linear-gradient(#00000000 0 2px, #9ab6c8 2px 3px) 1px 2px / calc(100% - 2px) 100% no-repeat,
      #6f8aa0;
  }
  .night .tower {
    background:
      repeating-linear-gradient(90deg, #f6d36b 0 1px, #00000000 1px 3px) 1px 2px / calc(100% - 2px) calc(100% - 3px) no-repeat,
      #2a3150;
  }
  .mullion {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: #2b2833;
  }
  .sill {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    background: #2b2833;
  }

  .screen {
    display: grid;
    grid-template-columns: 1fr auto;
    align-content: center;
    gap: 2px 4px;
    width: 96px;
    height: 30px;
    padding: 3px 5px;
    box-sizing: border-box;
    border: 2px solid #2b2833;
    background: #141821;
    color: #c9d4e6;
    font: 600 5px/1 var(--ta-font-mono, ui-monospace, monospace);
    text-transform: uppercase;
  }
  .screen-live {
    color: #8d96a8;
  }
  .screen-live.on {
    color: #5fe3a1;
  }
  .screen-agents {
    grid-column: 1;
  }
  .bars {
    grid-column: 2;
    grid-row: 1 / span 2;
    display: flex;
    align-items: end;
    gap: 2px;
    height: 16px;
  }
  .bar {
    width: 4px;
  }
  .bar--work { background: #5ee0ff; }
  .bar--wait { background: #ffc94a; }
  .bar--bad { background: #ff6b6b; }

  /* A desk. Its name and bubble undo the scene's scale, so they keep the page's text size. */
  .cell {
    isolation: isolate;
  }
  .tag {
    position: absolute;
    z-index: 2;
    max-width: calc(36px * var(--ta-stage-scale, 1));
    overflow: hidden;
    padding: 0 0.25rem;
    border-radius: 0.1875rem;
    background: #1d1b24d9;
    color: #f3f1f7;
    font: 600 0.75rem/1.35 var(--ta-font-sans, system-ui, sans-serif);
    white-space: nowrap;
    text-overflow: ellipsis;
    transform: translate(-50%, 0) scale(calc(1 / var(--ta-stage-scale, 1)));
    transform-origin: 50% 0;
    pointer-events: none;
  }
  .tag--off {
    color: #a7a3b3;
  }
  .say {
    position: absolute;
    z-index: 3;
    transform: translate(-50%, -100%) scale(calc(1 / var(--ta-stage-scale, 1)));
    transform-origin: 50% 100%;
    pointer-events: none;
  }
  .say-in {
    display: inline-block;
    transform-origin: 50% 100%;
  }
  .say :global(.ta-bubble-icon svg) {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.3;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .cell--offline .at:not(:first-child) {
    filter: grayscale(0.6) brightness(0.8);
  }
  .seat {
    position: absolute;
    inset: -1px;
    z-index: 4;
    border: 0;
    padding: 0;
    background: transparent;
    cursor: pointer;
  }
  .seat:hover {
    background: #ffffff1f;
  }
  .seat:focus-visible {
    outline: 1px solid rgb(var(--ta-accent));
    outline-offset: 0;
    background: #ffffff1f;
  }

  .ticker {
    position: absolute;
    left: 0.5rem;
    bottom: 0.5rem;
    display: flex;
    align-items: center;
    gap: 0.375rem;
    max-width: calc(100% - 10rem);
    margin: 0;
    padding: 0.25rem 0.625rem;
    overflow: hidden;
    border-radius: 0.375rem;
    background: #141218e0;
    color: #e9e6f0;
    font-size: 0.8125rem;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .ticker-dot {
    flex: none;
    width: 0.4375rem;
    height: 0.4375rem;
    border-radius: 50%;
    background: #5fe3a1;
  }

  .activity {
    margin-top: 1rem;
  }
  .activity h3 {
    margin: 0 0 0.5rem;
    font-size: 0.9375rem;
    font-weight: 600;
  }
  .activity ul {
    display: grid;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .activity li {
    display: flex;
    align-items: baseline;
    gap: 0.625rem;
    font-size: 0.875rem;
  }
  .when {
    flex: none;
    min-width: 5.5rem;
    color: rgb(var(--ta-text-dim));
    font-variant-numeric: tabular-nums;
  }
  .what {
    min-width: 0;
  }
</style>
