<!--
  Oversight: the queue right now and how the team did in the last 30 days. Nobody answers from here
  (that is the inbox); this is what a supervisor or an admin watches: what is waiting with nobody on it,
  what breached its SLA, who is online, and the first response time per team.

  The live queue reads GET /conversations/counts every 30 s while the tab is visible; the summary is
  GET /reports/summary (supervisors and admins; for anyone else it says so instead of failing).
-->
<script lang="ts">
  import { Alert, Badge, BarList, Stat, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "tallao";
  import { untrack } from "svelte";

  import { ApiError, type Api } from "../api";
  import type { Member } from "../types";
  import { createLoad } from "../ui/load.svelte";
  import Loadable from "../ui/Loadable.svelte";
  import Panel from "../ui/Panel.svelte";

  const { api, members }: { api: Api; members: Member[] } = $props();

  interface Counts {
    unassigned?: number;
    queued?: number;
    bot?: number;
    snoozed?: number;
    slaBreached?: number;
  }
  interface Summary {
    firstResponse: { teamId: string | null; team: string | null; conversations: number; avgSeconds: number | null; medianSeconds: number | null }[];
    resolvedPerAgent: { userId: string; name: string | null; resolved: number }[];
    sla: { teamId: string | null; team: string | null; conversations: number; breached: number; breachRate: number }[];
  }

  let counts = $state<Counts>({});
  let denied = $state<string | null>(null);
  const queue = createLoad(async () => {
    try {
      counts = (await api.get<{ data?: Counts }>("conversations/counts")).data ?? {};
      denied = null;
    } catch (e) {
      // Not on the koe team: a fact about this person, not a server failure.
      if (e instanceof ApiError && e.status === 403) denied = e.message;
      else throw e;
    }
  });

  let summary = $state<Summary | null>(null);
  let summaryDenied = $state(false);
  const report = createLoad(async () => {
    try {
      summary = (await api.get<{ data?: Summary }>("reports/summary")).data ?? null;
      summaryDenied = false;
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) summaryDenied = true;
      else throw e;
    }
  });

  $effect(() => {
    untrack(() => {
      void queue.load();
      void report.load();
    });
    const timer = setInterval(() => {
      if (document.hidden || queue.refreshing) return;
      void queue.load();
    }, 30_000);
    return () => clearInterval(timer);
  });

  const n = (v: number | undefined) => v ?? 0;
  const online = $derived(
    members.filter((m) => m.available && m.lastSeenAt && Date.now() - new Date(m.lastSeenAt).getTime() < 2 * 60_000).length
  );
  const waiting = $derived(n(counts.unassigned) + n(counts.queued));

  function duration(s: number | null): string {
    if (s === null) return "—";
    if (s < 60) return `${Math.round(s)} s`;
    if (s < 3600) return `${Math.round(s / 60)} min`;
    return `${(s / 3600).toFixed(1)} h`;
  }
  const pct = (r: number) => `${(r * 100).toFixed(r > 0 && r < 0.1 ? 1 : 0)} %`;
</script>

<div class="ops">
  <Panel title="Live queue" description="What is waiting right now. It refreshes every 30 seconds.">
    {#snippet status()}
      {#if queue.ready && !denied}
        {#if n(counts.slaBreached) > 0}
          <Badge variant="error" dot>{counts.slaBreached} over SLA</Badge>
        {:else if waiting > 0}
          <Badge variant="warning" dot>{waiting} waiting</Badge>
        {:else}
          <Badge variant="success" dot>Queue clear</Badge>
        {/if}
      {/if}
    {/snippet}
    {#if denied}
      <Alert variant="info" title="You are not on the koe team">{denied}</Alert>
    {:else}
      <Loadable load={queue} errorTitle="The queue did not load" lines={2}>
        <div class="tiles">
          <Stat label="Unassigned" value={n(counts.unassigned)} rolling variant={n(counts.unassigned) ? "warning" : "default"} />
          <Stat label="In the queue" value={n(counts.queued)} rolling variant={n(counts.queued) ? "warning" : "default"} />
          <Stat label="Over SLA" value={n(counts.slaBreached)} rolling variant={n(counts.slaBreached) ? "error" : "default"} />
          <Stat label="With the bot" value={n(counts.bot)} rolling />
          <Stat label="Snoozed" value={n(counts.snoozed)} rolling />
          <Stat label="People online" value={`${online} / ${members.length}`} variant={members.length && !online ? "warning" : "default"} />
        </div>
      </Loadable>
    {/if}
  </Panel>

  <Panel title="Last 30 days" description="First response time and SLA per team, and who resolved the most.">
    {#if summaryDenied}
      <Alert variant="info" title="Supervisors and admins only">The summary is for koe supervisors and admins.</Alert>
    {:else}
      <Loadable load={report} errorTitle="The summary did not load" empty={!!summary && !summary.firstResponse.length && !summary.resolvedPerAgent.length} emptyTitle="No conversations in the last 30 days">
        {#if summary}
          <div class="split">
            <Table density="compact">
              <TableHeader>
                <TableRow>
                  <TableHead>Team</TableHead>
                  <TableHead class="num">Conversations</TableHead>
                  <TableHead class="num">First response (median)</TableHead>
                  <TableHead class="num">Average</TableHead>
                  <TableHead class="num">Over SLA</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {#each summary.firstResponse as t (t.teamId ?? "_none")}
                  {const sla = $derived(summary.sla.find((s) => s.teamId === t.teamId))}
                  <TableRow>
                    <TableCell>{t.team ?? "No team"}</TableCell>
                    <TableCell class="num">{t.conversations}</TableCell>
                    <TableCell class="num"><strong>{duration(t.medianSeconds)}</strong></TableCell>
                    <TableCell class="num">{duration(t.avgSeconds)}</TableCell>
                    <TableCell class="num">
                      {#if sla}<span class={{ bad: sla.breachRate > 0.1 }}>{pct(sla.breachRate)}</span>{:else}—{/if}
                    </TableCell>
                  </TableRow>
                {/each}
              </TableBody>
            </Table>
            <BarList
              title="Resolved per person"
              ranked
              limit={8}
              data={summary.resolvedPerAgent.map((r) => ({ label: r.name ?? "Someone who left", value: r.resolved }))}
              emptyText="Nobody resolved a conversation yet"
            />
          </div>
        {/if}
      </Loadable>
    {/if}
  </Panel>
</div>

<style>
  .ops {
    display: contents;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(9.5rem, 1fr));
    gap: 0.75rem;
  }
  .split {
    display: grid;
    grid-template-columns: minmax(0, 3fr) minmax(14rem, 2fr);
    gap: 1.25rem;
    align-items: start;
  }
  .split :global(.num) {
    text-align: right;
  }
  .bad {
    color: rgb(var(--ta-danger));
    font-weight: 600;
  }
  @media (max-width: 900px) {
    .split {
      grid-template-columns: 1fr;
    }
  }
</style>
