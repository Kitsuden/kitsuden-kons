<svelte:options
  customElement={{
    tag: "broadcast-scoreboard",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <broadcast-scoreboard>: the operator panel of one set (`params.matchId`). Score of each side,
  the screens on air and the side swap; every change goes to the server, which answers with the
  set as it is now. The theme comes from the admin's `--kitsuden-*` variables through ThemeScope
  (ui/View.svelte), which also holds the Toaster the results go to.
-->
<script lang="ts">
  import { Badge, Button, EmptyState, Icon, Toggle } from "tallao";

  import { untrack } from "svelte";

  import { apiBaseOf, createApi, seg } from "./api";
  import type { Match, ScreenKey, Side, ViewContext } from "./types";
  import { createLoad } from "./ui/load.svelte";
  import Loadable from "./ui/Loadable.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import type { Shortcut } from "./ui/keys";
  import View from "./ui/View.svelte";

  let { context, params }: { context?: ViewContext; params?: { matchId?: string } } = $props();

  const api = createApi(() => `${apiBaseOf(context)}/broadcast`);

  let match = $state<Match | null>(null);
  let busy = $state(false);
  /** Bumped when a change fails: the toggles are drawn again from what the server keeps. */
  let rev = $state(0);

  const matchId = $derived(params?.matchId ?? null);

  const data = createLoad(async () => {
    const id = matchId;
    if (!id) {
      match = null;
      return;
    }
    match = (await api.get<{ data: Match }>(`/matches/${seg(id)}`)).data;
  });

  // Once per API base and set: the host sets `context` again when the theme changes.
  let loadedKey: string | null = null;
  $effect(() => {
    const key = `${apiBaseOf(context)}|${matchId ?? ""}`;
    if (key === loadedKey) return;
    loadedKey = key;
    untrack(() => void data.load());
  });

  /** One change of the set; the server answers with the set as it is now. */
  async function post(action: string, body: unknown, what: string, done: (m: Match) => string) {
    if (!matchId || busy) return;
    busy = true;
    try {
      const { data: next } = await api.post<{ data: Match }>(`/matches/${seg(matchId)}/${action}`, body);
      match = next;
      toast.success(done(next));
    } catch (e) {
      failed(what, e);
      rev++;
    } finally {
      busy = false;
    }
  }

  const screens: { key: ScreenKey; label: string }[] = [
    { key: "versus", label: "Versus" },
    { key: "ko", label: "K.O." },
    { key: "casters", label: "Casters" },
  ];

  const scoreline = (m: Match) => `${m.sideA.name} ${m.sideA.score} — ${m.sideB.score} ${m.sideB.name}`;

  const score = (key: "a" | "b", delta: number) =>
    post("score", { side: key, delta }, "Could not change the score", scoreline);

  const toggle = (s: { key: ScreenKey; label: string }) =>
    post(
      "screens",
      { [s.key]: !(match?.screens?.[s.key] ?? false) },
      `Could not change the ${s.label} screen`,
      (m) => `${s.label} is ${m.screens?.[s.key] ? "on air" : "off air"}`
    );

  const swap = () => post("swap", undefined, "Could not swap the sides", () => "Sides swapped");

  const onAir = $derived(screens.filter((s) => match?.screens?.[s.key]).map((s) => s.label));

  // The operator keeps the hands on the keyboard during a set.
  const keys: Shortcut[] = [
    { key: "1", label: "Point for side A", run: () => match && void score("a", 1) },
    { key: "2", label: "Point for side B", run: () => match && void score("b", 1) },
    { key: "q", label: "Take a point from side A", run: () => match && void score("a", -1) },
    { key: "w", label: "Take a point from side B", run: () => match && void score("b", -1) },
    { key: "s", label: "Swap sides", run: () => match && void swap() },
  ];
</script>

{#snippet side(key: "a" | "b", s: Side | undefined)}
  {const name = $derived(s?.name || `Side ${key.toUpperCase()}`)}
  <section class="side" aria-labelledby={`side-${key}`}>
    <div class="who">
      <span class="sponsor">{s?.sponsor ?? ""}</span>
      <h3 class="name" id={`side-${key}`}>{name}</h3>
    </div>
    <div class="points">
      <Button
        variant="outline"
        size="icon"
        ariaLabel={`${name}: remove a point`}
        title={`${name}: remove a point`}
        disabled={busy}
        onclick={() => score(key, -1)}><Icon name="minus" /></Button
      >
      {#key s?.score ?? 0}<span class="figure">{s?.score ?? 0}</span>{/key}
      <Button
        variant="outline"
        size="icon"
        ariaLabel={`${name}: add a point`}
        title={`${name}: add a point`}
        disabled={busy}
        onclick={() => score(key, 1)}><Icon name="plus" /></Button
      >
    </div>
    <span class="label">Score</span>
    {#if s?.losers || s?.chars?.length}
      <ul class="chars" aria-label={`About ${name}`}>
        {#if s?.losers}<li><Badge variant="warning" dot>Losers side</Badge></li>{/if}
        {#each s?.chars ?? [] as c, i (i)}
          <li><Badge>{c}</Badge></li>
        {/each}
      </ul>
    {/if}
  </section>
{/snippet}

<View loads={[data]} live={onAir.length ? `On air · ${onAir.join(", ")}` : false} shortcuts={matchId ? keys : []}>
  {#if !matchId}
    <Panel title="Score">
      <EmptyState
        size="sm"
        level={3}
        title="No set to operate"
        description="This scoreboard operates one set, and none was given to it. Open it from the set you are broadcasting."
      />
    </Panel>
  {:else}
    <Panel title="Score" description="1 and 2 add a point to each side, Q and W take one away, S swaps them.">
      {#snippet status()}
        {#if match}
          <Badge>{[match.round, `First to ${match.firstTo ?? ""}`].filter(Boolean).join(" · ")}</Badge>
        {/if}
      {/snippet}
      {#snippet actions()}
        <Button variant="outline" disabled={busy || !match} onclick={swap}>Swap sides</Button>
      {/snippet}
      <Loadable load={data} errorTitle="The set did not load" lines={5}>
        {#if match}
          <div class="sides">
            {@render side("a", match.sideA)}
            <span class="versus" aria-hidden="true">VS</span>
            {@render side("b", match.sideB)}
          </div>
        {/if}
      </Loadable>
    </Panel>

    {#if match}
      <Panel title="Screens" description="Full-screen graphics the overlay shows on top of the game.">
        {#snippet status()}
          <Badge variant={onAir.length ? "success" : "default"} dot>
            {onAir.length ? `On air: ${onAir.join(", ")}` : "Nothing on air"}
          </Badge>
        {/snippet}
        <div class="screens" role="group" aria-label="Screens on air">
          {#key rev}
          {#each screens as s (s.key)}
            {const on = $derived(Boolean(match.screens?.[s.key]))}
            <Toggle pressed={on} ariaLabel={`${s.label} on air`} disabled={busy} onchange={() => toggle(s)}>
              {s.label}: {on ? "on air" : "off air"}
            </Toggle>
          {/each}
          {/key}
        </div>
      </Panel>
    {/if}
  {/if}
</View>

<style>
  :host {
    display: block;
  }

  .sides {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 1.25rem;
  }

  .versus {
    font-size: var(--kon-text-sm);
    font-weight: 600;
    color: rgb(var(--ta-text-dim));
  }

  @media (max-width: 640px) {
    .sides {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .side {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.625rem;
    min-width: 0;
    padding: 1.25rem 1rem 1rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    background:
      radial-gradient(120% 80% at 50% 0%, rgb(var(--ta-accent) / 0.12), transparent 70%),
      rgb(var(--ta-bg) / 0.5);
    box-shadow: inset 0 1px 0 rgb(var(--ta-text) / 0.06);
    text-align: center;
  }

  .who {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
    min-width: 0;
  }

  .sponsor {
    min-height: 1.2em;
    font-size: var(--kon-text-xs);
    font-weight: 600;
    color: rgb(var(--ta-text-dim));
  }

  .name {
    margin: 0;
    font-size: var(--kon-text-lg);
    font-weight: 700;
    overflow-wrap: anywhere;
  }

  .chars {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.25rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .points {
    display: flex;
    align-items: center;
    gap: 1rem;
  }

  .label {
    margin-top: -0.375rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }

  .figure {
    min-width: 5rem;
    font-family: var(--ta-font-mono);
    font-size: 3.75rem;
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    animation: score-tick 320ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  @keyframes score-tick {
    from {
      transform: translateY(-0.25em) scale(1.12);
      color: rgb(var(--ta-accent));
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .figure {
      animation: none;
    }
  }

  .screens {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
</style>
