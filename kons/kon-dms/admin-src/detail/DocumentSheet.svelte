<!--
  A document in a side sheet: its details, content, versions and files, comments, diagrams, audit
  log and backlinks. Closing it (or opening another document from it) asks first when the details or
  the content hold changes nobody saved.

  The content editor lives here, not in its tab: "New version" in the Versions tab starts from what
  is in the editor too.
-->
<script lang="ts">
  import { Badge, Button, Sheet, Tabs, type TabItem } from "$lib/components";
  import { untrack } from "svelte";

  import { seg, type Api } from "../api";
  import { editable } from "../format";
  import type { DocDetail, Folder, Version } from "../types";
  import { confirmDialog } from "../ui/confirm.svelte";
  import { CLOSE } from "../ui/labels";
  import Loadable from "../ui/Loadable.svelte";
  import { createLoad } from "../ui/load.svelte";
  import { failed, toast } from "../ui/notify";
  import { unsaved } from "../ui/unsaved.svelte";
  import Audit from "./Audit.svelte";
  import Backlinks from "./Backlinks.svelte";
  import Comments from "./Comments.svelte";
  import Content from "./Content.svelte";
  import Details from "./Details.svelte";
  import Diagrams from "./Diagrams.svelte";
  import Versions from "./Versions.svelte";

  let {
    api,
    open = $bindable(false),
    id,
    folders,
    onChanged,
    onOpen,
  }: {
    api: Api;
    open?: boolean;
    id: string | null;
    folders: Folder[];
    onChanged: () => void;
    onOpen: (id: string) => void;
  } = $props();

  let doc = $state<DocDetail | null>(null);
  let tab = $state("details");
  let detailsDirty = $state(false);
  let versionsSeen = $state(0);

  // The editor: what is typed, and what the version it edits holds.
  let content = $state("");
  let format = $state("markdown");
  let saved = $state({ content: "", format: "markdown" });
  let editingId: string | null = null;
  const contentDirty = $derived(content !== saved.content || format !== saved.format);

  /**
   * The version the editor, the diagrams and new comments work on: the newest one that can still
   * change (a draft, or one sent back with changes), else the current one.
   */
  const target = $derived<Version | null>(
    doc ? (doc.versions?.find((v) => editable(v.status)) ?? doc.currentVersion ?? null) : null
  );

  const load = createLoad(async () => {
    if (!id) return;
    doc = await api.get<DocDetail>(`documents/${seg(id)}`, { versions: "true", relations: "true" });
  });

  $effect(() => {
    if (!open || !id) return;
    void id;
    untrack(() => {
      tab = "details";
      doc = null;
      editingId = null;
      versionsSeen = 0;
      void load.load();
    });
  });

  // A new target version (another document, a new draft, a publish) puts its content in the editor.
  $effect(() => {
    const t = target;
    untrack(() => {
      if ((t?.id ?? null) === editingId) return;
      editingId = t?.id ?? null;
      content = t?.content ?? "";
      format = t?.contentFormat === "html" ? "html" : "markdown";
      saved = { content, format };
    });
  });

  const guard = unsaved(() => detailsDirty || contentDirty, { base: () => false });

  const tabs = $derived<TabItem[]>([
    { id: "details", label: "Details" },
    { id: "content", label: "Content" },
    { id: "versions", label: "Versions", count: versionsSeen || doc?.versions?.length || undefined },
    { id: "comments", label: "Comments" },
    { id: "diagrams", label: "Diagrams" },
    { id: "audit", label: "Audit" },
    { id: "backlinks", label: "Backlinks" },
  ]);

  /** Something in the document changed: read it again, and tell the lists. */
  async function refresh() {
    await load.load();
    onChanged();
  }

  async function go(other: string) {
    if (other === id) return;
    if (await guard.canClose()) {
      detailsDirty = false;
      onOpen(other);
    }
  }

  /** A new draft version with what is in the editor. */
  async function createVersion(changeType: string, changelog: string): Promise<boolean> {
    if (!doc) return false;
    try {
      const v = await api.post<Version>(`documents/${seg(doc.id)}/versions`, {
        changeType,
        changelog,
        content,
        contentFormat: format,
      });
      toast.success(`Version ${v.versionNumber} created`);
      await refresh();
      return true;
    } catch (e) {
      failed("Could not create the version", e);
      return false;
    }
  }

  async function archive() {
    if (!doc) return;
    const ok = await confirmDialog({
      title: `Archive "${doc.title}"?`,
      description:
        "An archived document leaves every list and can no longer be opened or read. Its versions, files and history are kept.",
      confirmLabel: "Archive",
      variant: "danger",
    });
    if (!ok) return;
    try {
      await api.del(`documents/${seg(doc.id)}`);
      toast.success(`"${doc.title}" archived`);
      detailsDirty = false;
      open = false;
      onChanged();
    } catch (e) {
      failed("Could not archive the document", e);
    }
  }

  async function clone() {
    if (!doc) return;
    try {
      const copy = await api.post<DocDetail>(`documents/from-template/${seg(doc.id)}`);
      toast.success(`"${copy.title}" created from the template`);
      onChanged();
      await go(copy.id);
    } catch (e) {
      failed("Could not create a document from the template", e);
    }
  }
</script>

<Sheet
  bind:open
  size="2xl"
  title={doc?.title ?? "Document"}
  description={doc?.code}
  closeLabel={CLOSE}
  canClose={guard.canClose}
>
  {#if open && id}
    <Loadable {load} lines={6} errorTitle="Could not open the document">
      {#if doc}
        <div class="head">
          <div class="badges">
            {#if doc.isTemplate}<Badge variant="purple">Template</Badge>{/if}
            {#if doc.requiresReview}<Badge variant="error">Review overdue</Badge>{/if}
          </div>
          <div class="acts">
            {#if doc.isTemplate}<Button variant="secondary" size="sm" onclick={clone}>Clone</Button>{/if}
            {#if doc.currentVersion}
              <Button
                variant="secondary"
                size="sm"
                href={api.href(`versions/${seg(doc.currentVersion.id)}/export/md`)}
                target="_blank"
                rel="noopener"
              >
                Export Markdown
              </Button>
              <Button
                variant="secondary"
                size="sm"
                href={api.href(`versions/${seg(doc.currentVersion.id)}/export/html`)}
                target="_blank"
                rel="noopener"
              >
                Export HTML
              </Button>
            {/if}
            <Button variant="danger-ghost" size="sm" onclick={archive}>Archive</Button>
          </div>
        </div>

        <Tabs items={tabs} bind:value={tab} panels={false} ariaLabel="Document sections" />

        <div class="tabbody">
        {#key doc.id}
          <div class="panel" hidden={tab !== "details"}>
            <Details {api} {doc} {folders} bind:dirty={detailsDirty} onSaved={refresh} />
          </div>
          {#if tab === "content"}
            <Content
              {api}
              {doc}
              version={target}
              bind:content
              bind:format
              dirty={contentDirty}
              onSaved={() => (saved = { content, format })}
              onRevert={() => {
                content = saved.content;
                format = saved.format;
              }}
              {createVersion}
            />
          {:else if tab === "versions"}
            <Versions {api} {doc} onChanged={refresh} onCount={(n) => (versionsSeen = n)} {createVersion} />
          {:else if tab === "comments"}
            <Comments {api} {doc} />
          {:else if tab === "diagrams"}
            <Diagrams {api} version={target} />
          {:else if tab === "audit"}
            <Audit {api} {doc} />
          {:else if tab === "backlinks"}
            <Backlinks {api} {doc} onOpen={go} />
          {/if}
        {/key}
        </div>
      {/if}
    </Loadable>
  {/if}
</Sheet>

<style>
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }

  .badges,
  .acts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .acts {
    margin-left: auto;
  }

  .panel[hidden] {
    display: none;
  }

  .tabbody {
    margin-top: 1rem;
    min-width: 0;
  }
</style>
