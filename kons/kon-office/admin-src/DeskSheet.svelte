<!--
  One agent's desk, opened from the floor: what it is doing, what waits for approval (a link to the
  inbox, where a human decides), its last runs (admins), its queued kon-agile work, and where it
  sits. Arranging moves the desk; nothing here acts on the agent.
-->
<script lang="ts">
  import { AgentDesk, Button, Field, Select, Sheet, StatusLight, type StatusLightStatus } from "$lib/components";
  import { untrack } from "svelte";

  import { defaultLook, LOOKS, MAX_SEAT_SHOWN, toneOf, type Desk, type DeskState, type Member } from "./floor";
  import type { Lang, Words } from "./labels";
  import { toast } from "./ui/notify";

  const {
    member,
    deskState,
    desk,
    seats,
    isAdmin,
    agileOn,
    lang,
    w,
    onSave,
    onReset,
    onClose,
  }: {
    member: Member;
    deskState: DeskState;
    desk: Desk | null;
    /** How many desk numbers to offer. */
    seats: number;
    isAdmin: boolean;
    agileOn: boolean;
    lang: Lang;
    w: Words;
    onSave: (body: { seat: number | null; look: string | null }) => Promise<boolean>;
    onReset: () => Promise<boolean>;
    onClose: () => void;
  } = $props();

  let open = $state(true);
  let seat = $state(untrack(() => (desk?.seat ?? null) === null ? "" : String(desk!.seat)));
  let look = $state(untrack(() => desk?.look ?? ""));
  let busy = $state(false);

  const seatOptions = $derived([
    { value: "", label: w.seatAuto },
    ...Array.from({ length: Math.min(seats, MAX_SEAT_SHOWN + 1) }, (_, i) => ({ value: String(i), label: String(i + 1) })),
  ]);
  const lookOptions = $derived([{ value: "", label: w.lookAuto }, ...LOOKS.map((l) => ({ value: l, label: w.looks[l] }))]);

  const time = $derived(new Intl.DateTimeFormat(lang, { dateStyle: "short", timeStyle: "short" }));
  const lampOf = (status: string): StatusLightStatus =>
    status === "success" ? "ok" : status === "running" ? "live" : status === "error" || status === "cancelled" ? "down" : "unknown";

  async function save() {
    busy = true;
    const ok = await onSave({ seat: seat === "" ? null : Number(seat), look: look === "" ? null : look });
    busy = false;
    if (ok) toast.success(w.saved);
  }

  async function reset() {
    busy = true;
    const ok = await onReset();
    busy = false;
    if (ok) {
      seat = "";
      look = "";
      toast.success(w.resetDone);
    }
  }
</script>

<Sheet bind:open title={member.name} description={w.details} size="md" onClose={onClose}>
  <div class="sheet">
    <section>
      <h3>{w.state}</h3>
      <AgentDesk
        name={member.name}
        state={deskState}
        look={(look || desk?.look || defaultLook(member.agentId)) as never}
        tone={toneOf(member.agentId)}
        bubble={member.pending.size > 0 ? String(member.pending.size) : undefined}
        size="sm"
      />
    </section>

    {#if member.pending.size > 0}
      <section>
        <h3>{w.pendingTitle}</h3>
        <p>{w.waitingNote(member.pending.size)}</p>
        <Button href="/approvals" variant="outline" size="sm">{w.openInbox}</Button>
      </section>
    {/if}

    {#if agileOn}
      <section>
        <h3>{w.agileTitle}</h3>
        <p class="figures">{w.agileLine(member.queued, member.running)}</p>
      </section>
    {/if}

    <section>
      <h3>{w.lastRuns}</h3>
      {#if !isAdmin}
        <p class="dim">{w.runsAdminOnly}</p>
      {:else if member.runs.length === 0}
        <p class="dim">{w.noRuns}</p>
      {:else}
        <ol class="runs">
          {#each member.runs as run (run.id)}
            <li>
              <StatusLight status={lampOf(run.status)} size="sm">{w.runStatus[run.status] ?? run.status}</StatusLight>
              <span class="figures">{run.totalDurationMs != null ? w.duration(run.totalDurationMs) : ""}</span>
              <time datetime={run.createdAt} class="dim">{time.format(new Date(run.createdAt))}</time>
            </li>
          {/each}
        </ol>
      {/if}
    </section>

    <section>
      <h3>{w.arrange}</h3>
      <div class="fields">
        <Field label={w.seat}><Select bind:value={seat} options={seatOptions} /></Field>
        <Field label={w.look}><Select bind:value={look} options={lookOptions} /></Field>
      </div>
    </section>
  </div>

  {#snippet footer()}
    <Button variant="ghost" onclick={reset} disabled={busy || !desk}>{w.reset}</Button>
    <Button onclick={save} loading={busy}>{w.save}</Button>
  {/snippet}
</Sheet>

<style>
  .sheet {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }
  h3 {
    margin: 0 0 0.5rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: rgb(var(--ta-text-dim));
  }
  p {
    margin: 0 0 0.5rem;
  }
  .dim {
    color: rgb(var(--ta-text-dim));
    font-size: 0.875rem;
  }
  .figures {
    font-variant-numeric: tabular-nums;
  }
  .runs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }
  .runs li {
    display: grid;
    grid-template-columns: 1fr auto auto;
    gap: 0.75rem;
    align-items: center;
    font-size: 0.875rem;
  }
  .fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
    gap: 0.75rem;
  }
</style>
