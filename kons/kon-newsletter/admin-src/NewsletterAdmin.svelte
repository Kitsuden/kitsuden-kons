<svelte:options
  customElement={{
    tag: "newsletter-admin",
    shadow: "open",
    props: { context: { type: "Object" }, params: { type: "Object" } },
  }}
/>

<!--
  <newsletter-admin>: the newsletter's administration. It was the panel's own NewsletterView; the
  kon ships it now, so it works with nothing from the panel but the `context` it mounts it with.

  Four tabs: Campaigns (create, edit, preview, schedule, send, statistics), Members, Suppressions
  and Segments (how many a filter reaches, without sending).

  DECISIONS (as in the panel's view)

  · The editor is subject + preheader + HTML with a live preview in an iframe with `srcdoc` and an
    empty `sandbox` (no scripts, no same origin): the HTML is content, not code, and it is never
    painted into this view's own DOM. The REAL email, with List-Unsubscribe and the footer, is
    served by the kon at /campaigns/:id/preview?format=html, which "View" opens in a new tab.

  · There is no PATCH for a campaign: saving an edit creates a new campaign (campaigns are
    immutable), keeping the newsletter and the segment of the one edited.

  · "Send" first resolves the segment (/prepare) and asks with the REAL number of recipients. A
    button that sends 50,000 emails without saying how many is a trap.

  · The statistics come from the per-delivery breakdown (nl_deliveries), not only the aggregate
    counter: if they disagree, the truth is in the rows.

  Calls go to the kon's routes (`<apiBase>/newsletter`) with the browser's cookies, never a token.
-->
<script lang="ts">
  import {
    Alert,
    Badge,
    Button,
    Card,
    CardContent,
    DataTable,
    Dialog,
    EmptyState,
    Field,
    Input,
    Skeleton,
    Stat,
    Tabs,
    Textarea,
    type DataColumn,
  } from "$lib/components";
  import { untrack } from "svelte";

  import { createApi, seg } from "./api";
  import type { Campaign, CampaignStats, Member, Newsletter, SegmentPreview, Suppression } from "./types";
  import { confirmDialog } from "./ui/confirm.svelte";
  import FormGrid from "./ui/FormGrid.svelte";
  import type { Shortcut } from "./ui/keys";
  import { CANCEL, CLOSE } from "./ui/labels";
  import { createLoad, message } from "./ui/load.svelte";
  import { failed, toast } from "./ui/notify";
  import Panel from "./ui/Panel.svelte";
  import { unsaved } from "./ui/unsaved.svelte";
  import View from "./ui/View.svelte";

  interface ViewContext {
    apiBase?: string;
    theme?: "light" | "dark";
    locale?: string;
  }

  let { context, params }: { context?: ViewContext; params?: unknown } = $props();

  const base = $derived(context?.apiBase || "/api");
  const konBase = $derived(`${base}/newsletter`);
  const api = createApi(() => konBase);

  type Tab = "campaigns" | "members" | "suppressions" | "segments";
  let tab = $state<Tab>("campaigns");
  const tabs = [
    { id: "campaigns", label: "Campaigns" },
    { id: "members", label: "Members" },
    { id: "suppressions", label: "Suppressions" },
    { id: "segments", label: "Segments" },
  ];

  let newsletters = $state<Newsletter[]>([]);
  let campaigns = $state<Campaign[]>([]);
  let members = $state<Member[]>([]);
  let moreMembers = $state(false);
  let suppressions = $state<Suppression[]>([]);
  let moreSuppressions = $state(false);

  const data = createLoad(async () => {
    const [n, c, m, s] = await Promise.all([
      api.get<{ newsletters: Newsletter[] }>("newsletters"),
      api.get<{ campaigns: Campaign[] }>("campaigns"),
      api.get<{ members: Member[]; hasMore?: boolean }>("members"),
      api.get<{ suppressions: Suppression[]; hasMore?: boolean }>("suppressions"),
    ]);
    newsletters = n.newsletters;
    campaigns = c.campaigns;
    members = m.members;
    moreMembers = !!m.hasMore;
    suppressions = s.suppressions;
    moreSuppressions = !!s.hasMore;
  });

  // The host may set `context` before or after connecting, and again when the theme changes: load
  // once per API base.
  let loadedBase: string | null = null;
  $effect(() => {
    const b = base;
    if (b === loadedBase) return;
    loadedBase = b;
    untrack(data.load);
  });

  // While a campaign is being sent, its progress is read again every 5 seconds.
  const anySending = $derived(campaigns.some((c) => c.status === "sending"));

  const STATUS_VARIANT: Record<string, "success" | "accent" | "default" | "error"> = {
    sent: "success",
    sending: "accent",
    scheduled: "accent",
    draft: "default",
    failed: "error",
    canceled: "default",
    subscribed: "success",
    pending: "default",
    unsubscribed: "error",
    cleaned: "error",
  };

  const fmtDate = (v: string | null) => (v ? new Date(v).toLocaleString() : "—");
  const pct = (part: number, total: number) => (total > 0 ? `${((part / total) * 100).toFixed(1)}%` : "—");
  const plural = (n: number, more: boolean, one: string, many: string) =>
    `${n}${more ? "+" : ""} ${n === 1 && !more ? one : many}`;

  const summary = $derived(
    `${newsletters[0]?.name ?? "No newsletter"} · ${plural(members.length, moreMembers, "member", "members")} · ${plural(
      suppressions.length,
      moreSuppressions,
      "suppressed",
      "suppressed"
    )}`
  );

  // ── Campaigns ──────────────────────────────────────────────────────────────

  const campaignColumns: DataColumn<Campaign>[] = [
    { key: "subject", header: "Subject", hideable: false },
    { key: "status", header: "Status" },
    { key: "scheduledAt", header: "Scheduled", value: (c) => fmtDate(c.scheduledAt) },
    { key: "sent", header: "Sent", value: (c) => `${c.stats?.sent ?? 0}/${c.stats?.recipients ?? 0}` },
    { key: "opens", header: "Opens", value: (c) => pct(c.stats?.opened ?? 0, c.stats?.sent ?? 0) },
  ];

  const editable = (c: Campaign) => c.status === "draft" || c.status === "scheduled";
  const previewUrl = (c: Campaign) => `${konBase}/campaigns/${seg(c.id)}/preview?format=html`;

  // ── Editor ─────────────────────────────────────────────────────────────────

  let editorOpen = $state(false);
  let editing = $state<Campaign | null>(null);
  let draft = $state({ subject: "", preview: "", html: "", scheduledAt: "" });
  let saving = $state(false);

  /** An ISO date as the value of a `datetime-local` input, in the browser's time zone. */
  function toLocalInput(iso: string | null): string {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function startNew() {
    editing = null;
    draft = {
      subject: "",
      preview: "",
      html: "<h1>Hello 👋</h1>\n<p>Write your newsletter here…</p>",
      scheduledAt: "",
    };
    editorOpen = true;
  }

  function startEdit(c: Campaign) {
    editing = c;
    draft = {
      subject: c.subject,
      preview: c.previewText ?? "",
      html: c.html,
      scheduledAt: toLocalInput(c.scheduledAt),
    };
    editorOpen = true;
  }

  // Escape, the X or a click outside ask before throwing away what was written.
  const guard = unsaved(() => draft, { open: () => editorOpen });

  async function save() {
    if (saving) return;
    if (!draft.subject.trim() || !draft.html.trim()) {
      toast.error("Subject or content is missing");
      return;
    }
    saving = true;
    try {
      const payload: Record<string, unknown> = {
        newsletterId: editing?.newsletterId ?? newsletters[0]?.id,
        segmentId: editing?.segmentId ?? undefined,
        subject: draft.subject,
        previewText: draft.preview || undefined,
        html: draft.html,
        scheduledAt: draft.scheduledAt ? new Date(draft.scheduledAt).toISOString() : undefined,
      };
      if (editing) {
        // No PATCH: a new campaign is created. Editing a sent one makes no sense, and editing a
        // pending one keeps its history.
        await api.post("campaigns", payload);
        toast.success("Saved as a new campaign", { description: "Campaigns are immutable." });
      } else {
        const created = await api.post<{ campaign: Campaign }>("campaigns", payload);
        // With a date it is prepared now: the scheduler only looks at campaigns in `scheduled`.
        if (draft.scheduledAt) {
          await api.post(`campaigns/${seg(created.campaign.id)}/prepare`);
          toast.success("Campaign scheduled");
        } else {
          toast.success("Draft saved");
        }
      }
      editorOpen = false;
      await data.load();
    } catch (e) {
      failed("Could not save the campaign", e);
    } finally {
      saving = false;
    }
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  let asking = $state<string | null>(null);

  /** Resolve the segment and SHOW the number, ask, and only then send. */
  async function askSend(c: Campaign) {
    if (asking) return;
    asking = c.id;
    try {
      let recipients: number;
      try {
        recipients = (await api.post<{ recipients: number }>(`campaigns/${seg(c.id)}/prepare`)).recipients;
      } catch {
        // Already prepared: the number is in its stats.
        const stats = await api.get<CampaignStats>(`campaigns/${seg(c.id)}/stats`).catch(() => null);
        recipients = stats?.stats?.recipients ?? 0;
      }
      const ok = await confirmDialog({
        title: "Confirm send",
        description: `"${c.subject}" will be sent to ${recipients} ${recipients === 1 ? "recipient" : "recipients"}. This cannot be undone. Every email includes its unsubscribe link.`,
        confirmLabel: `Send to ${recipients}`,
        cancelLabel: CANCEL,
        variant: "primary",
      });
      if (ok) {
        try {
          await api.post(`campaigns/${seg(c.id)}/send`);
          toast.success("Sending started", { description: "Progress appears in the stats." });
        } catch (e) {
          failed("Could not send the campaign", e);
        }
      }
      // Preparing moved it to `scheduled` even when the send was cancelled.
      await data.load();
    } finally {
      asking = null;
    }
  }

  // ── Statistics ─────────────────────────────────────────────────────────────

  let statsOpen = $state(false);
  let statsFor = $state<Campaign | null>(null);
  let statsData = $state<CampaignStats | null>(null);
  let statsError = $state<string | null>(null);

  async function openStats(c: Campaign) {
    statsFor = c;
    statsData = null;
    statsError = null;
    statsOpen = true;
    try {
      const got = await api.get<CampaignStats>(`campaigns/${seg(c.id)}/stats`);
      if (statsFor?.id === c.id) statsData = got;
    } catch (e) {
      if (statsFor?.id === c.id) statsError = message(e);
    }
  }

  // ── Members ────────────────────────────────────────────────────────────────

  const memberColumns: DataColumn<Member>[] = [
    { key: "email", header: "Email", hideable: false },
    { key: "name", header: "Name", value: (m) => m.name ?? "—" },
    { key: "status", header: "Status" },
    { key: "locale", header: "Language" },
    { key: "consentAt", header: "Consent", value: (m) => fmtDate(m.consentAt) },
  ];

  // ── Suppressions ───────────────────────────────────────────────────────────

  const suppressionColumns: DataColumn<Suppression>[] = [
    { key: "email", header: "Email", hideable: false },
    { key: "reason", header: "Reason" },
    { key: "source", header: "Source" },
    { key: "createdAt", header: "Date", value: (s) => fmtDate(s.createdAt) },
  ];

  let suppressEmail = $state("");
  let suppressing = $state(false);

  async function addSuppression() {
    const email = suppressEmail.trim();
    if (!email || suppressing) return;
    suppressing = true;
    try {
      await api.post("suppressions", { email, detail: "added from the admin" });
      toast.success(`${email} suppressed`);
      suppressEmail = "";
      await data.load();
    } catch (e) {
      failed("Could not suppress the address", e);
    } finally {
      suppressing = false;
    }
  }

  async function removeSuppression(email: string) {
    const ok = await confirmDialog({
      title: `Remove ${email} from the suppression list?`,
      description: "It will be able to receive emails again.",
      confirmLabel: "Remove",
      cancelLabel: CANCEL,
      variant: "danger",
    });
    if (!ok) return;
    try {
      await api.del(`suppressions/${seg(email)}`);
      toast.success(`${email} can receive emails again`);
    } catch (e) {
      failed("Could not remove the suppression", e);
    }
    await data.load();
  }

  // ── Segments: reach preview ────────────────────────────────────────────────

  let segmentFilter = $state('{\n  "status": ["subscribed"]\n}');
  let segmentResult = $state<SegmentPreview | null>(null);
  let segmentError = $state<string | null>(null);
  let previewing = $state(false);

  async function previewSegment() {
    segmentError = null;
    segmentResult = null;
    let filter: unknown;
    try {
      filter = JSON.parse(segmentFilter);
    } catch {
      segmentError = "The filter is not valid JSON";
      return;
    }
    previewing = true;
    try {
      segmentResult = await api.post<SegmentPreview>("segments/preview", { filter });
    } catch (e) {
      segmentError = message(e);
    } finally {
      previewing = false;
    }
  }

  const keys: Shortcut[] = [{ key: "n", label: "New campaign", run: startNew }];
</script>

<View loads={[data]} autoRefresh={anySending ? 5 : 0} shortcuts={keys}>
  <Panel title="Newsletter" description={data.ready ? summary : undefined}>
    {#snippet actions()}
      <Button onclick={startNew}>New campaign</Button>
    {/snippet}

    <Tabs items={tabs} bind:value={tab} ariaLabel="Newsletter sections">
      {#snippet children(active)}
        <div class="tab">
          {#if active === "campaigns"}
            <DataTable
              caption="Campaigns"
              rows={campaigns}
              columns={campaignColumns}
              rowKey="id"
              rowLabel={(c) => c.subject}
              loading={data.loading}
              error={data.error}
              onRetry={data.load}
            >
              {#snippet cell(c, col)}
                {#if col.key === "subject"}
                  <span class="strong">{c.subject}</span>
                {:else if col.key === "status"}
                  <Badge variant={STATUS_VARIANT[c.status] ?? "default"}>{c.status}</Badge>
                {:else}
                  {col.value?.(c)}
                {/if}
              {/snippet}
              {#snippet rowActions(c)}
                <div class="row-actions">
                  <Button variant="ghost" size="sm" data-row-open onclick={() => openStats(c)}>Stats</Button>
                  {#if editable(c)}
                    <Button variant="ghost" size="sm" onclick={() => startEdit(c)}>Edit</Button>
                    <Button
                      variant="soft"
                      size="sm"
                      loading={asking === c.id}
                      disabled={asking !== null}
                      onclick={() => askSend(c)}>Send</Button
                    >
                  {/if}
                  <Button variant="ghost" size="sm" href={previewUrl(c)} target="_blank" rel="noreferrer">View</Button>
                </div>
              {/snippet}
              {#snippet empty()}
                <EmptyState
                  size="sm"
                  level={null}
                  title="No campaigns yet"
                  description="Create the first one with New campaign."
                  actionLabel="New campaign"
                  onAction={startNew}
                />
              {/snippet}
            </DataTable>
          {:else if active === "members"}
            <DataTable
              caption="Members"
              rows={members}
              columns={memberColumns}
              rowKey="id"
              rowLabel={(m) => m.email}
              loading={data.loading}
              error={data.error}
              onRetry={data.load}
            >
              {#snippet cell(m, col)}
                {#if col.key === "status"}
                  <Badge variant={STATUS_VARIANT[m.status] ?? "default"}>{m.status}</Badge>
                {:else}
                  {col.value ? col.value(m) : m[col.key as keyof Member]}
                {/if}
              {/snippet}
              {#snippet empty()}
                <EmptyState
                  size="sm"
                  level={null}
                  title="No members"
                  description="The public form is at /api/newsletter/portal."
                />
              {/snippet}
            </DataTable>
          {:else if active === "suppressions"}
            <FormGrid label="Suppress an address" onsubmit={addSuppression}>
              <Field label="Address to suppress" hint="It will receive no email at all, from any newsletter.">
                <Input type="email" bind:value={suppressEmail} maxlength={320} autocomplete="off" />
              </Field>
              {#snippet actions()}
                <Button
                  type="submit"
                  variant="secondary"
                  loading={suppressing}
                  disabled={!suppressEmail.trim() || suppressing}>Suppress address</Button
                >
              {/snippet}
            </FormGrid>
            <DataTable
              caption="Suppressed addresses"
              rows={suppressions}
              columns={suppressionColumns}
              rowKey="id"
              rowLabel={(s) => s.email}
              loading={data.loading}
              error={data.error}
              onRetry={data.load}
            >
              {#snippet rowActions(s)}
                <Button variant="ghost" size="sm" onclick={() => removeSuppression(s.email)}>Remove</Button>
              {/snippet}
              {#snippet empty()}
                <EmptyState size="sm" level={null} title="Suppression list empty" description="A good sign." />
              {/snippet}
            </DataTable>
          {:else}
            <div class="segments">
              <FormGrid label="Segment reach" onsubmit={previewSegment}>
                <Field
                  label="Declarative filter"
                  hint="Status, locales, tiers, attributes… How many it reaches, without sending anything."
                  class="wide"
                >
                  <Textarea mono rows={8} bind:value={segmentFilter} />
                </Field>
                {#snippet actions()}
                  <Button type="submit" loading={previewing} disabled={previewing}>Calculate reach</Button>
                {/snippet}
              </FormGrid>
              <Card>
                <CardContent>
                  {#if segmentError}
                    <Alert variant="error">{segmentError}</Alert>
                  {:else if segmentResult}
                    <p class="reach">{segmentResult.total}</p>
                    <p class="dim">recipients reached</p>
                    {#each segmentResult.sample as email (email)}
                      <p class="sample">{email}</p>
                    {/each}
                  {:else}
                    <p class="dim">The result will appear here.</p>
                  {/if}
                </CardContent>
              </Card>
            </div>
          {/if}
        </div>
      {/snippet}
    </Tabs>
  </Panel>

  <!-- Editor -->
  <Dialog
    bind:open={editorOpen}
    canClose={guard.canClose}
    size="2xl"
    title={editing ? "Edit campaign (creates a new one)" : "New campaign"}
    closeLabel={CLOSE}
  >
    <FormGrid label={editing ? "Edit campaign" : "New campaign"} onsubmit={save}>
      <Field label="Subject" required class="wide">
        <Input bind:value={draft.subject} maxlength={500} />
      </Field>
      <Field label="Preheader" hint="What shows in the inbox after the subject (optional)." class="wide">
        <Input bind:value={draft.preview} maxlength={300} />
      </Field>
      <div class="wide editor">
        <Field label="Newsletter HTML" required>
          <Textarea mono rows={14} bind:value={draft.html} />
        </Field>
        <div class="preview">
          <span class="dim">Preview</span>
          <!-- An empty sandbox: no scripts, no same origin. The HTML is content, not code. -->
          <iframe sandbox="" title="Preview" srcdoc={draft.html}></iframe>
        </div>
      </div>
      <Field label="Schedule for" hint="Empty: it stays a draft and sending is manual.">
        <Input type="datetime-local" bind:value={draft.scheduledAt} />
      </Field>
    </FormGrid>
    {#snippet footer()}
      <Button variant="ghost" onclick={() => (editorOpen = false)}>{CANCEL}</Button>
      <Button loading={saving} disabled={saving} onclick={save}>
        {saving ? "Saving…" : draft.scheduledAt ? "Save and schedule" : "Save draft"}
      </Button>
    {/snippet}
  </Dialog>

  <!-- Statistics -->
  <Dialog
    bind:open={statsOpen}
    size="lg"
    title={statsFor ? `Statistics: ${statsFor.subject}` : "Statistics"}
    closeLabel={CLOSE}
    onClose={() => {
      statsFor = null;
      statsData = null;
      statsError = null;
    }}
  >
    {#if statsError}
      <Alert variant="error">{statsError}</Alert>
    {:else if statsData}
      <div class="stats">
        <Stat label="Recipients" value={statsData.stats?.recipients ?? 0} />
        <Stat label="Sent" value={statsData.stats?.sent ?? 0} />
        <Stat label="Failed" value={statsData.stats?.failed ?? 0} />
        <Stat label="Delivered" value={statsData.stats?.delivered ?? 0} />
        <Stat label="Bounced" value={statsData.stats?.bounced ?? 0} />
        <Stat label="Complaints" value={statsData.stats?.complained ?? 0} />
      </div>
      <h3>Breakdown by delivery (the source of truth)</h3>
      <dl class="breakdown">
        {#each statsData.breakdown as row (row.status)}
          <div><dt>{row.status}</dt><dd>{row.count}</dd></div>
        {:else}
          <div><dt>No deliveries yet</dt><dd>0</dd></div>
        {/each}
      </dl>
    {:else}
      <div aria-busy="true"><Skeleton lines={4} /></div>
    {/if}
  </Dialog>
</View>

<style>
  :host {
    display: block;
  }

  .tab {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
    padding-top: 1rem;
  }

  .strong {
    font-weight: 500;
  }

  /* One line: the actions column is narrow and stacked buttons made each row four lines tall. */
  .row-actions {
    display: flex;
    flex-wrap: nowrap;
    white-space: nowrap;
    align-items: center;
    justify-content: flex-end;
    gap: 0.25rem;
  }

  .dim {
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }

  .segments {
    display: grid;
    gap: 1rem;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
    align-items: start;
  }

  .reach {
    margin: 0;
    font-size: var(--kon-text-xl);
    font-weight: 500;
  }

  .sample {
    margin: 0.25rem 0 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
    word-break: break-all;
  }

  .editor {
    display: grid;
    gap: 1rem;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr));
  }

  .preview {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    min-width: 0;
  }

  .preview iframe {
    width: 100%;
    min-height: 18rem;
    flex: 1;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    /* An email is drawn on white, whatever the panel's theme. */
    background: #fff;
  }

  .stats {
    display: grid;
    gap: 0.75rem;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
  }

  h3 {
    margin: 1rem 0 0.25rem;
  }

  .breakdown {
    margin: 0;
  }

  .breakdown div {
    display: flex;
    justify-content: space-between;
    padding: 0.25rem 0;
    border-bottom: 1px solid rgb(var(--ta-border) / 0.4);
    font-size: var(--kon-text-sm);
  }

  .breakdown dd {
    margin: 0;
  }
</style>
