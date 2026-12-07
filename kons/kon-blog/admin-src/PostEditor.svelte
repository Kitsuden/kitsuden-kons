<!--
  The post editor: a new post (`postId` null) or the one with that id. Ported from the core's
  BlogPostEditor, which the admin opened at /content/edit; here it opens inside the view.

  Tabs: Content (title, slug, the body in two writing modes, featured image, excerpt, and the
  sidebar: publishing, categories, games, tags, SEO summary), Blocks, SEO (meta and Open Graph,
  robots, previews, checklist) and Settings (schedule, author, community groups, delete).

  What it guards, as the core's did:
  · Concurrent editing: the post's `updatedAt` travels as `expectedUpdatedAt`; a 409 means someone
    else saved first and NOTHING was written. It is shown with the current version's time, and the
    text and the local draft stay.
  · The local draft (./autosave.svelte.ts): it starts after the post loads; leaving STOPS it (the
    draft stays); only a real save clears it; a draft is offered back only if it is newer than what
    the server has; restoring a version from the history moves the form.
  · Images in the text: the same library serves the cover and the text, so every way of opening it
    says which one it is for first; the cursor is remembered before it opens; the alt text comes
    from the library (the file name otherwise).
  · The body it saves fits the API's schema: see ./post-body.ts.
-->
<script lang="ts">
  import {
    Alert,
    Badge,
    Button,
    Card,
    CardContent,
    CardHeader,
    CardTitle,
    Checkbox,
    Dialog,
    Field,
    Input,
    Progress,
    Select,
    Spinner,
    Tabs,
    Textarea,
    Toggle,
    ToggleGroup,
    type TabItem,
  } from "$lib/components";
  import { onDestroy, onMount, untrack } from "svelte";

  import { ApiError, seg, type Api } from "./api";
  import { autosaveStore } from "./autosave.svelte";
  import ContentPreview from "./ContentPreview.svelte";
  import { isUuid, type PostFromEntry } from "./dataset";
  import DraftIndicator from "./DraftIndicator.svelte";
  import MarkdownEditor from "./editor/MarkdownEditor.svelte";
  import QuickEditor from "./editor/QuickEditor.svelte";
  import { mediaUrl, uploadResult, type ChosenMedia, type UploadResponse } from "./media";
  import MediaPicker from "./MediaPicker.svelte";
  import {
    buildPostBody,
    conflictOf,
    emptyForm,
    formFromPost,
    generateSlug,
    validFacebookLink,
    validWhatsappLink,
    withGroupsInText,
    type Conflict,
    type PostForm,
    type Tag,
  } from "./post-body";
  import PromoteFromDataset from "./PromoteFromDataset.svelte";
  import { calculateSeoScore, seoChecklist, seoVerdict } from "./seo";
  import { confirmDialog } from "./ui/confirm.svelte";
  import { message } from "./ui/load.svelte";
  import { toast } from "./ui/notify";
  import { unsaved } from "./ui/unsaved.svelte";

  const {
    api,
    apiBase,
    postId = null,
    onDone,
    onBack,
  }: {
    api: Api;
    apiBase: string;
    postId?: string | null;
    /** Saved or deleted: back to the list, which reads it again. */
    onDone: () => void;
    /** Leave without saving (asked first when something changed). */
    onBack: () => void;
  } = $props();

  interface Category {
    id: string;
    name: string;
    slug: string;
    parentId?: string | null;
    postCount?: number;
  }
  interface Author {
    id: string;
    name: string;
    email: string;
  }

  // ─── State ────────────────────────────────────────────────────────────────
  let loading = $state(true);
  let saving = $state(false);
  let error = $state<string | null>(null);
  /** The post could not be read: saving would write an empty form over it, so it is not offered. */
  let loadFailed = $state(false);
  let conflict = $state<Conflict | null>(null);

  type TabId = "content" | "blocks" | "seo" | "settings";
  let activeTab = $state<TabId>("content");
  /** Two ways of writing the SAME field (`content`): switching loses nothing. */
  let contentMode = $state<"markdown" | "fast">("markdown");
  let showPreview = $state(false);

  let form = $state<PostForm>(emptyForm());
  /** The post's `updatedAt` as it was opened: the version a save expects. */
  let loadedVersion = $state<string | null>(null);
  /** The post's answer carried `gameIds` (see post-body.ts). */
  let gameIdsLoaded = false;
  /** Every tag of the opened post was found in the tag list (see post-body.ts). */
  let tagsLoaded = false;
  let gameKonOn = $state(false);

  let availableTags = $state<Tag[]>([]);
  let availableCategories = $state<Category[]>([]);
  let availableGames = $state<Array<{ id: string; title: string }>>([]);
  let availableAuthors = $state<Author[]>([]);

  // Images
  let showMediaModal = $state(false);
  /** What the library was opened for: the cover, or the text. */
  let imageTarget = $state<"cover" | "content">("cover");
  let editorMarkdown = $state<MarkdownEditor>();
  let quickEditor = $state<QuickEditor>();
  let uploadingImage = $state(false);
  let uploadError = $state<string | null>(null);

  // Dialogs
  let showTagModal = $state(false);
  let showDatasetModal = $state(false);
  let showCategoryModal = $state(false);
  let newTagName = $state("");
  let newCategory = $state({ name: "", parentId: "" });
  /** Tag names a dataset entry brought that are not in the tag list (they cannot be sent as ids). */
  let missingTags = $state<string[]>([]);

  /** A local draft newer than the server's, waiting for Recover or Discard. */
  let pendingDraft = $state<{ when: number; data: Record<string, unknown> } | null>(null);

  const LANGUAGES = [
    { value: "es", label: "Spanish" },
    { value: "en", label: "English" },
    { value: "pt", label: "Portuguese" },
  ];
  const STATUS_OPTIONS = [
    { value: "draft", label: "📝 Draft" },
    { value: "scheduled", label: "📅 Scheduled" },
    { value: "published", label: "🚀 Published" },
    { value: "archived", label: "📦 Archived" },
  ];

  // ─── Derived ──────────────────────────────────────────────────────────────
  const seoScore = $derived(calculateSeoScore(form));
  const checklist = $derived(seoChecklist(form));
  const metaTitlePreview = $derived(form.seoOverrides.metaTitle || form.title);
  const metaDescPreview = $derived(form.seoOverrides.metaDescription || form.excerpt);
  const scoreVariant = $derived(seoScore >= 80 ? "success" : seoScore >= 50 ? "warning" : "error");

  const EDITOR_TABS: TabItem[] = (["content", "blocks", "seo", "settings"] as const).map((id) => ({
    id,
    label: { content: "Content", blocks: "Blocks", seo: "SEO", settings: "Settings" }[id],
    controls: `post-panel-${id}`,
    tabId: `post-tab-${id}`,
  }));

  // ─── Local draft ──────────────────────────────────────────────────────────
  /** A new post and an existing one do not share a drawer. */
  const draftKey = untrack(() => `blog_${postId ?? "new"}`);

  /** Everything the editor can change and nothing derived (a score would dirty the draft by itself). */
  function snapshot(): Record<string, unknown> {
    return $state.snapshot(form) as unknown as Record<string, unknown>;
  }

  function applySnapshot(d: Record<string, unknown>) {
    const next = emptyForm();
    const text = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
    next.title = text(d.title);
    next.slug = text(d.slug);
    next.content = text(d.content);
    next.blocks = Array.isArray(d.blocks) ? d.blocks : [];
    next.excerpt = text(d.excerpt);
    next.status = (["draft", "published", "scheduled", "archived"].includes(String(d.status)) ? d.status : "draft") as PostForm["status"];
    next.layout = d.layout === "tips" ? "tips" : "article";
    next.publishedAt = text(d.publishedAt);
    next.authorId = text(d.authorId);
    next.featuredImageId = text(d.featuredImageId);
    next.featuredImageUrl = text(d.featuredImageUrl);
    next.tags = Array.isArray(d.tags) ? (d.tags as Tag[]) : [];
    next.categoryIds = Array.isArray(d.categoryIds) ? (d.categoryIds as string[]) : [];
    next.gameIds = Array.isArray(d.gameIds) ? (d.gameIds as string[]) : [];
    // Drafts written by the core's editor did not keep these three: the open post's stay.
    next.commentsEnabled = typeof d.commentsEnabled === "boolean" ? d.commentsEnabled : form.commentsEnabled;
    next.locale = text(d.locale, form.locale);
    next.translationGroupId = text(d.translationGroupId, form.translationGroupId);
    next.seoOverrides = d.seoOverrides ? withGroupsInText(form.seoOverrides, d.seoOverrides as Record<string, unknown>) : form.seoOverrides;
    form = next;
  }

  // Every change feeds the draft store. The write is untracked: the store is reactive, and an
  // effect that writes what it reads feeds back on itself.
  $effect(() => {
    const dataValue = snapshot();
    if (!autosaveStore.currentKey) return;
    untrack(() => autosaveStore.updateData(dataValue));
  });

  // "Restore" in the version history only leaves the data in the store: this moves the form.
  $effect(() => {
    const recovered = autosaveStore.restoredData;
    if (!recovered) return;
    untrack(() => {
      applySnapshot(recovered);
      autosaveStore.restoredData = null;
    });
  });

  // Leaving STOPS the clock; the draft survives, which is what it is for.
  onDestroy(() => autosaveStore.stopAutosave());

  function recoverDraft() {
    if (!pendingDraft) return;
    applySnapshot(pendingDraft.data);
    pendingDraft = null;
  }

  function discardDraft() {
    autosaveStore.deleteAllVersions(draftKey);
    pendingDraft = null;
    autosaveStore.startAutosave(draftKey, snapshot());
  }

  /** What the form held when it opened: Back asks before throwing changes away. */
  let baseline = $state<Record<string, unknown> | null>(null);
  const guard = unsaved(() => snapshot(), { base: () => baseline ?? snapshot() });

  async function back() {
    if (await guard.canClose()) onBack();
  }

  // ─── Load ─────────────────────────────────────────────────────────────────
  onMount(async () => {
    try {
      const session = await api.get<{ user?: { id?: string; name?: string | null; email?: string; role?: string } | null }>("auth/get-session").catch(() => null);
      const user = session?.user ?? null;
      gameKonOn = await hasGameKon(user?.role);
      availableAuthors = user?.id ? [{ id: user.id, name: user.name || user.email || "Current User", email: user.email ?? "" }] : [];
      await Promise.all([loadTags(), loadCategories(), loadGames()]);
      if (postId) await loadPost(postId);

      // The draft starts AFTER the post loads: started before, loading the post would count as
      // unsaved changes. A draft is offered only if it is newer than what the server has.
      const saved = autosaveStore.savedVersions(draftKey);
      const last = saved[0];
      const savedOnServer = loadedVersion ? new Date(loadedVersion).getTime() : 0;
      if (last && last.timestamp > savedOnServer) {
        pendingDraft = { when: last.timestamp, data: last.data };
      } else if (last) {
        autosaveStore.deleteAllVersions(draftKey);
      }
      if (!loadFailed) autosaveStore.startAutosave(draftKey, snapshot());
      baseline = snapshot();
    } catch (e) {
      error = message(e) || "Failed to initialize editor";
    } finally {
      loading = false;
    }
  });

  async function loadPost(id: string) {
    try {
      const post = await api.get<Record<string, unknown>>(`blog/${seg(id)}`);
      const loaded = formFromPost(post, availableTags);
      form = loaded.form;
      gameIdsLoaded = loaded.gameIdsLoaded;
      tagsLoaded = loaded.tagsLoaded;
      loadedVersion = loaded.version;
      keepPostAuthor(post);
    } catch (e) {
      loadFailed = true;
      error = message(e) || "Failed to load post";
    }
  }

  /**
   * Tags and games are kon-games'. With it off, asking for them only gave two 404s: an admin
   * reads the active kons; anyone else (who cannot read them) tries anyway.
   */
  async function hasGameKon(role: string | undefined): Promise<boolean> {
    if (role !== "admin") return true;
    try {
      const modules = await api.get<{ docs?: Array<{ key: string; enabled: boolean }> }>("modules");
      return (modules.docs ?? []).some((m) => m.enabled && m.key.replace(/^kon-/, "") === "games");
    } catch {
      return true; // unknown: tried, as for an editor
    }
  }

  async function loadTags() {
    if (!gameKonOn) return;
    try {
      availableTags = (await api.get<{ docs?: Tag[] }>("games/tags")).docs ?? [];
    } catch {
      // A catalog failure cannot stop the post from being edited.
    }
  }

  async function loadGames() {
    if (!gameKonOn) return;
    try {
      const r = await api.get<{ docs?: Array<{ id: string; title: string }> }>("games", { limit: 100 });
      availableGames = (r.docs ?? []).map((g) => ({ id: g.id, title: g.title }));
    } catch {
      availableGames = [];
    }
  }

  async function loadCategories() {
    try {
      availableCategories = (await api.get<{ docs?: Category[] }>("blog/categories")).docs ?? [];
    } catch {
      // as above
    }
  }

  /** The post's own author stays among the options (there is no account listing). */
  function keepPostAuthor(post: Record<string, unknown>) {
    const author = post.author as { id?: string; displayName?: string | null; name?: string | null } | null | undefined;
    const id = (post.authorId as string | null | undefined) || author?.id;
    if (!id || availableAuthors.some((a) => a.id === id)) return;
    availableAuthors = [...availableAuthors, { id, name: author?.displayName || author?.name || id, email: "" }];
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function handleTitleChange() {
    if (!form.slug && form.title) form.slug = generateSlug(form.title);
  }

  function toggle(list: string[], id: string) {
    return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  }

  function toggleTag(tag: Tag) {
    form.tags = form.tags.some((t) => t.id === tag.id) ? form.tags.filter((t) => t.id !== tag.id) : [...form.tags, tag];
  }

  /** Depth of a category in its tree (capped, in case a ring slipped in). */
  function depthOf(cat: Category): number {
    let n = 0;
    let current: Category | undefined = cat;
    while (current?.parentId && n < 10) {
      const parent: string = current.parentId;
      current = availableCategories.find((x) => x.id === parent);
      n++;
    }
    return n;
  }

  async function createCategory() {
    if (!newCategory.name.trim()) return;
    try {
      const created = await api.post<Category>("blog/categories", {
        name: newCategory.name.trim(),
        slug: generateSlug(newCategory.name),
        parentId: newCategory.parentId || null,
      });
      availableCategories = [...availableCategories, created];
      form.categoryIds = [...form.categoryIds, created.id];
      newCategory = { name: "", parentId: "" };
      showCategoryModal = false;
    } catch (e) {
      error = message(e) || "Could not create the category";
    }
  }

  async function createNewTag() {
    if (!newTagName.trim()) return;
    try {
      const tag = await api.post<Tag>("games/tags", { name: newTagName.trim(), slug: generateSlug(newTagName) });
      availableTags = [...availableTags, tag];
      form.tags = [...form.tags, tag];
      missingTags = missingTags.filter((n) => n.toLowerCase() !== tag.name.toLowerCase());
      newTagName = "";
    } catch (e) {
      error = message(e) || "Failed to create tag";
    }
  }

  // ─── Images ───────────────────────────────────────────────────────────────
  const activeEditor = () => (contentMode === "markdown" ? editorMarkdown : quickEditor);

  /** The library, for an image IN THE TEXT. The cursor is noted before the modal takes focus. */
  function requestImageForContent() {
    activeEditor()?.rememberPosition();
    imageTarget = "content";
    uploadError = null;
    showMediaModal = true;
  }

  /** The library, for the COVER. */
  function requestCoverImage() {
    imageTarget = "cover";
    uploadError = null;
    showMediaModal = true;
  }

  /** An image chosen in the library: where it goes is `imageTarget`. */
  function chooseImage(media: ChosenMedia) {
    if (imageTarget === "cover") {
      form.featuredImageId = media.id;
      form.featuredImageUrl = media.url;
      showMediaModal = false;
      return;
    }
    // The alt text the file has in the library; its name when it has none.
    const alt = media.alt || media.filename.replace(/\.[^.]+$/, "");
    activeEditor()?.insertImage(media.url, alt);
    showMediaModal = false;
  }

  /** Images pasted or dropped onto the text: uploaded and inserted, without the library. */
  async function uploadFilesToContent(files: File[]) {
    if (files.length === 0) return;
    imageTarget = "content";
    uploadError = null;
    uploadingImage = true;
    try {
      const body = new FormData();
      for (const f of files) body.append("files", f);
      const { uploaded, errors } = uploadResult(await api.post<UploadResponse>("media/upload", body));
      if (errors.length > 0) uploadError = errors.join(" · ");
      if (uploaded[0]) chooseImage(uploaded[0]);
    } catch (e) {
      uploadError = message(e) || "Could not upload";
    } finally {
      uploadingImage = false;
    }
  }

  // ─── Dataset ──────────────────────────────────────────────────────────────
  function handleDatasetSelect(data: PostFromEntry) {
    form.title = data.title;
    form.slug = generateSlug(data.title);
    form.content = data.content;
    form.excerpt = data.excerpt;
    // The API takes a media id; an entry's image field may be a URL, which would be a 400.
    form.featuredImageId = data.featuredImageId && isUuid(data.featuredImageId) ? data.featuredImageId : "";
    form.featuredImageUrl = "";
    // The entry brings tag NAMES; the API takes ids: the ones in the tag list are chosen, the rest
    // are named so they can be created (the core sent made-up ids, which the API rejects).
    const byName = (name: string) =>
      availableTags.find((t) => t.name.toLowerCase() === name.toLowerCase() || t.slug === generateSlug(name));
    form.tags = data.tags.map(byName).filter((t): t is Tag => !!t);
    missingTags = data.tags.filter((n) => !byName(n));
    if (!form.seoOverrides.metaTitle) form.seoOverrides.metaTitle = data.title;
    if (!form.seoOverrides.metaDescription) form.seoOverrides.metaDescription = data.excerpt.substring(0, 160);
  }

  // ─── Save and delete ──────────────────────────────────────────────────────
  async function handleSave() {
    if (!form.title.trim()) {
      error = "Title is required";
      return;
    }
    saving = true;
    error = null;
    conflict = null;
    try {
      const body = buildPostBody(form, { postId, loadedVersion, gameKonOn, gameIdsLoaded, tagsLoaded });
      if (postId) await api.patch(`blog/${seg(postId)}`, body);
      else await api.post("blog", body);
      // Saved on the server: the local draft is no longer needed.
      autosaveStore.clearCurrentAutosave();
      toast.success("Post saved");
      onDone();
    } catch (e) {
      // A 409 with the current version: someone else saved first and nothing was written. The
      // local draft is NOT touched: it is what keeps what was just written.
      const found = e instanceof ApiError ? conflictOf(e.status, e.body, e.message) : null;
      if (found) conflict = found;
      else error = message(e) || "Failed to save post";
    } finally {
      saving = false;
    }
  }

  async function handleDelete() {
    if (!postId) return;
    const ok = await confirmDialog({
      title: "Are you sure you want to delete this post?",
      description: "Once deleted, this post cannot be recovered.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    try {
      await api.del(`blog/${seg(postId)}`);
      toast.success("Post deleted");
      onDone();
    } catch (e) {
      error = message(e) || "Failed to delete post";
    }
  }

  const when = (v: string | number) => new Date(v).toLocaleString();
</script>

<div class="editor">
  <header class="head">
    <div class="heading">
      <Button variant="ghost" size="sm" onclick={back}>← All posts</Button>
      <h2>{postId ? "Edit Post" : "New post"}</h2>
      <p class="verdict">
        {seoVerdict(seoScore)} · <Badge variant={scoreVariant}>{seoScore}% score</Badge>
      </p>
    </div>
    <div class="actions">
      <DraftIndicator />
      {#if !postId}
        <Button variant="ghost" size="sm" onclick={() => (showDatasetModal = true)}>From Dataset</Button>
      {/if}
      <Button variant="ghost" size="sm" onclick={() => (showPreview = !showPreview)} aria-pressed={showPreview}>
        {showPreview ? "Hide Preview" : "Preview"}
      </Button>
      {#if postId}
        <Button variant="danger-ghost" size="sm" onclick={handleDelete} disabled={loading}>Delete</Button>
      {/if}
      <Button size="sm" onclick={handleSave} loading={saving} disabled={saving || loading || loadFailed}>
        {saving ? "Saving…" : "Save Post"}
      </Button>
    </div>
  </header>

  {#if pendingDraft}
    <Alert variant="warning">
      <div class="draft">
        <span>You have unsaved changes from <strong>{when(pendingDraft.when)}</strong> in this browser. Recover them?</span>
        <span class="draft-actions">
          <Button size="sm" onclick={recoverDraft}>Recover</Button>
          <Button variant="ghost" size="sm" onclick={discardDraft}>Discard</Button>
        </span>
      </div>
    </Alert>
  {/if}

  {#if conflict}
    <Alert variant="error" title="The post has changed since you opened it" onDismiss={() => (conflict = null)} dismissLabel="Close">
      {conflict.message}
      {#if conflict.when}(last saved: {when(conflict.when)}){/if}
    </Alert>
  {/if}

  {#if error}
    <Alert variant="error" onDismiss={() => (error = null)} dismissLabel="Close">{error}</Alert>
  {/if}

  <Tabs items={EDITOR_TABS} bind:value={() => activeTab, (v) => (activeTab = v as TabId)} panels={false} ariaLabel="Post sections">
    {#snippet tab(item)}
      {item.label}
      {#if item.id === "blocks" && form.blocks.length > 0}
        <Badge variant="secondary">{form.blocks.length}</Badge>
      {:else if item.id === "seo"}
        <Badge variant={seoScore >= 80 ? "success" : "accent-2"}>{seoScore}</Badge>
      {/if}
    {/snippet}
  </Tabs>

  {#if loading}
    <div class="loading"><Spinner size="lg" label="Loading editor..." /></div>
  {:else}
    <div class="body" class:split={showPreview}>
      <div class="panels">
        {#if activeTab === "content"}
          <div id="post-panel-content" role="tabpanel" aria-labelledby="post-tab-content" tabindex="-1" class="content-grid">
            <div class="main">
              <Field label="Post Title" hint={`${form.title.length} characters · Optimal: 30-60 chars`}>
                <Input bind:value={form.title} oninput={handleTitleChange} placeholder="Enter an engaging title..." class="title-input" />
              </Field>

              <Field label="URL Slug">
                <span class="slug">
                  <span class="slug-prefix" aria-hidden="true">/blog/</span>
                  <Input bind:value={form.slug} placeholder="your-post-slug" class="slug-input" />
                </span>
              </Field>

              <!-- Content Editor: the body comes FIRST; the image and the excerpt are metadata. -->
              <section class="field-block" data-field="content" aria-label="Content">
                <div class="field-head">
                  <h3>Content</h3>
                  <div class="field-tools">
                    <Button variant="outline" size="sm" onclick={requestImageForContent} title="Insert an image from the library into the text">Image</Button>
                    <ToggleGroup
                      options={[
                        { value: "markdown", label: "Markdown" },
                        { value: "fast", label: "Quick" },
                      ]}
                      bind:value={() => contentMode, (v) => (contentMode = v as typeof contentMode)}
                      required
                      size="sm"
                      ariaLabel="Writing mode"
                    />
                  </div>
                </div>

                {#if contentMode === "markdown"}
                  <MarkdownEditor
                    bind:this={editorMarkdown}
                    value={form.content}
                    onChange={(v) => (form.content = v)}
                    onUploadFiles={uploadFilesToContent}
                  />
                {:else}
                  <QuickEditor
                    bind:this={quickEditor}
                    value={form.content}
                    onChange={(v) => (form.content = v)}
                    onRequestImage={requestImageForContent}
                    onUploadFiles={uploadFilesToContent}
                    placeholder="Start writing... Type '/' for commands"
                  />
                {/if}

                {#if !showMediaModal && (uploadingImage || uploadError)}
                  <p class="upload" role="status">
                    {#if uploadingImage}<Spinner size="sm" label="Uploading image…" /> Uploading image…{:else}{uploadError}{/if}
                  </p>
                {/if}
              </section>

              <!-- Featured Image -->
              <section class="field-block" data-field="featured-image" aria-label="Featured Image">
                <h3>Featured Image</h3>
                {#if form.featuredImageUrl || form.featuredImageId}
                  <div class="cover">
                    {#if form.featuredImageUrl}<img src={mediaUrl(form.featuredImageUrl, apiBase)} alt="Featured" />{:else}<code>{form.featuredImageId}</code>{/if}
                    <Button
                      variant="secondary"
                      size="sm"
                      class="cover-remove"
                      onclick={() => {
                        form.featuredImageId = "";
                        form.featuredImageUrl = "";
                      }}
                      ariaLabel="Remove featured image">Remove</Button
                    >
                  </div>
                {:else}
                  <Button variant="outline" class="cover-pick" onclick={requestCoverImage}>
                    Click to select featured image <span class="dim">Recommended: 1200x630px</span>
                  </Button>
                {/if}
              </section>

              <!-- Excerpt -->
              <Field label="Excerpt / Summary" hint={`${form.excerpt.length} characters · Optimal: 120-160 chars`}>
                <Textarea bind:value={form.excerpt} rows={3} placeholder="Brief summary of your post (appears in previews and search results)..." />
              </Field>
            </div>

            <aside class="side">
              <Card>
                <CardHeader><CardTitle level={3}>Publishing</CardTitle></CardHeader>
                <CardContent>
                  <div class="stack">
                    <Field label="Status"><Select bind:value={form.status} options={STATUS_OPTIONS} /></Field>
                    {@render commentsSwitch()}
                    <Field label="Language" hint="The website shows one version per article: the viewer's language, and if it does not exist, the English one.">
                      <Select bind:value={form.locale} options={LANGUAGES} />
                    </Field>
                    <Field label="Translation of (group)" hint="Paste the group of the original article here. If empty, this article has no translations.">
                      <Input bind:value={form.translationGroupId} placeholder="Empty = standalone article" class="mono" />
                    </Field>
                    {#if postId}
                      <Button variant="secondary" size="sm" onclick={() => (form.translationGroupId = form.translationGroupId || postId || "")}>
                        Use this article as the original
                      </Button>
                    {/if}
                    <Field
                      label="Template"
                      hint={form.layout === "tips" ? "Each H2 heading in the content is numbered and appears in the side index." : "The classic single-column article."}
                    >
                      <Select
                        bind:value={form.layout}
                        options={[
                          { value: "article", label: "Article" },
                          { value: "tips", label: "Tips (numbered list with index)" },
                        ]}
                      />
                    </Field>
                    {#if form.status === "scheduled"}
                      <Field label="Publish Date"><Input type="datetime-local" bind:value={form.publishedAt} /></Field>
                    {/if}
                    {@render authorSelect(false)}
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle level={3}>Categories</CardTitle></CardHeader>
                <CardContent>
                  {#if availableCategories.length === 0}
                    <p class="dim">There are no categories yet.</p>
                  {:else}
                    <div class="checks" role="group" aria-label="Categories">
                      {#each availableCategories as cat (cat.id)}
                        <div style:padding-left={`${depthOf(cat)}rem`}>
                          <Checkbox checked={form.categoryIds.includes(cat.id)} onchange={() => (form.categoryIds = toggle(form.categoryIds, cat.id))}>
                            {cat.name}{#if cat.postCount}<span class="dim"> ({cat.postCount})</span>{/if}
                          </Checkbox>
                        </div>
                      {/each}
                    </div>
                  {/if}
                  <Button variant="ghost" size="sm" onclick={() => (showCategoryModal = true)}>New category</Button>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle level={3}>Games</CardTitle></CardHeader>
                <CardContent>
                  {#if availableGames.length === 0}
                    <p class="dim">There are no games to choose from yet.</p>
                  {:else}
                    <div class="checks" role="group" aria-label="Games">
                      {#each availableGames as game (game.id)}
                        <Checkbox checked={form.gameIds.includes(game.id)} onchange={() => (form.gameIds = toggle(form.gameIds, game.id))}>{game.title}</Checkbox>
                      {/each}
                    </div>
                    <p class="dim">On the home page, the card shows the cover of the first one in a heart that opens that game's screen.</p>
                  {/if}
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle level={3}>Tags</CardTitle></CardHeader>
                <CardContent>
                  <div class="tags">
                    {#each form.tags as tag (tag.id)}
                      <Badge variant="accent">
                        {tag.name}
                        <button type="button" class="tag-x" onclick={() => toggleTag(tag)} aria-label={`Remove tag ${tag.name}`}>×</button>
                      </Badge>
                    {:else}
                      <span class="dim">No tags selected</span>
                    {/each}
                  </div>
                  {#if missingTags.length}
                    <p class="dim">Not in the tag list yet: {missingTags.join(", ")}. Create them with Add Tags.</p>
                  {/if}
                  <Button variant="ghost" size="sm" onclick={() => (showTagModal = true)}>Add Tags</Button>
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle level={3}>SEO Summary</CardTitle></CardHeader>
                <CardContent>
                  <Progress value={seoScore} label="Score" showValue variant={scoreVariant} />
                  <Button variant="soft" size="sm" onclick={() => (activeTab = "seo")}>Improve SEO →</Button>
                </CardContent>
              </Card>
            </aside>
          </div>
        {/if}

        {#if activeTab === "blocks"}
          <div id="post-panel-blocks" role="tabpanel" aria-labelledby="post-tab-blocks" tabindex="-1" class="pad">
            {#if form.blocks.length === 0}
              <p class="dim">This post has no blocks.</p>
            {:else}
              <ol class="blocks">
                {#each form.blocks as block, i (i)}
                  <li><code>{(block as { type?: string })?.type ?? "block"}</code></li>
                {/each}
              </ol>
            {/if}
            <p class="dim">Blocks are saved with the post exactly as they are. Editing them is not part of this view yet.</p>
          </div>
        {/if}

        {#if activeTab === "seo"}
          <div id="post-panel-seo" role="tabpanel" aria-labelledby="post-tab-seo" tabindex="-1" class="seo-grid">
            <div class="stack">
              <div>
                <h3>SEO Settings</h3>
                <p class="dim">Optimize your post for search engines</p>
              </div>
              <Field
                label="Meta Title"
                hint={`${(form.seoOverrides.metaTitle || form.title).length}/60 · Leave empty to use post title`}
                error={(form.seoOverrides.metaTitle || form.title).length > 60 ? "Over 60 characters" : undefined}
              >
                <Input bind:value={form.seoOverrides.metaTitle} placeholder={form.title} />
              </Field>
              <Field
                label="Meta Description"
                hint={`${(form.seoOverrides.metaDescription || form.excerpt).length}/160`}
                error={(form.seoOverrides.metaDescription || form.excerpt).length > 160 ? "Over 160 characters" : undefined}
              >
                <Textarea bind:value={form.seoOverrides.metaDescription} rows={3} placeholder={form.excerpt} />
              </Field>
              <Field label="Canonical URL">
                <Input type="url" bind:value={form.seoOverrides.canonicalUrl} placeholder={`https://yoursite.com/blog/${form.slug}`} />
              </Field>
              <Card>
                <CardHeader><CardTitle level={3}>Robots Meta</CardTitle></CardHeader>
                <CardContent>
                  <div class="stack">
                    <Checkbox bind:checked={form.seoOverrides.robotsIndex}>Allow search engines to index this page</Checkbox>
                    <Checkbox bind:checked={form.seoOverrides.robotsFollow}>Allow search engines to follow links</Checkbox>
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader><CardTitle level={3}>Social Sharing (Open Graph)</CardTitle></CardHeader>
                <CardContent>
                  <div class="stack">
                    <Field label="OG Title"><Input bind:value={form.seoOverrides.ogTitle} placeholder={form.seoOverrides.metaTitle || form.title} /></Field>
                    <Field label="OG Description">
                      <Textarea bind:value={form.seoOverrides.ogDescription} rows={2} placeholder={form.seoOverrides.metaDescription || form.excerpt} />
                    </Field>
                  </div>
                </CardContent>
              </Card>
            </div>

            <div class="stack">
              <div>
                <h3>Previews</h3>
                <p class="dim">See how your post will appear</p>
              </div>
              <section aria-label="Google Search">
                <h4>Google Search</h4>
                <div class="serp">
                  <p class="serp-title">{metaTitlePreview || "Post Title"}</p>
                  <p class="serp-url">yoursite.com › blog › {form.slug || "post-slug"}</p>
                  <p class="serp-desc">{metaDescPreview || "Add a meta description to improve your search result appearance and click-through rate."}</p>
                </div>
              </section>
              <section aria-label="Social Share">
                <h4>Social Share</h4>
                <div class="social">
                  {#if form.featuredImageUrl}<img src={mediaUrl(form.featuredImageUrl, apiBase)} alt="" />{:else}<div class="social-blank"></div>{/if}
                  <div class="social-text">
                    <p class="social-title">{form.seoOverrides.ogTitle || form.seoOverrides.metaTitle || form.title || "Post Title"}</p>
                    <p class="dim">{form.seoOverrides.ogDescription || form.seoOverrides.metaDescription || form.excerpt || "No description provided."}</p>
                    <p class="dim upper">yoursite.com</p>
                  </div>
                </div>
              </section>
              <Card>
                <CardHeader><CardTitle level={3}>SEO Checklist</CardTitle></CardHeader>
                <CardContent>
                  <ul class="checklist">
                    {#each checklist as check (check.label)}
                      <li class:pass={check.pass}><span aria-hidden="true">{check.pass ? "✓" : "○"}</span> {check.label}<span class="sr">{check.pass ? " (done)" : " (to do)"}</span></li>
                    {/each}
                  </ul>
                </CardContent>
              </Card>
            </div>
          </div>
        {/if}

        {#if activeTab === "settings"}
          <div id="post-panel-settings" role="tabpanel" aria-labelledby="post-tab-settings" tabindex="-1" class="pad stack narrow">
            <div>
              <h3>Post Settings</h3>
              <p class="dim">Advanced configuration options</p>
            </div>
            <Card>
              <CardHeader><CardTitle level={3}>Publishing Schedule</CardTitle></CardHeader>
              <CardContent>
                <div class="stack">
                  <Field label="Status"><Select bind:value={form.status} options={STATUS_OPTIONS} /></Field>
                  {@render commentsSwitch()}
                  {#if form.status === "scheduled"}
                    <Field label="Publish At"><Input type="datetime-local" bind:value={form.publishedAt} /></Field>
                  {/if}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle level={3}>Author</CardTitle></CardHeader>
              <CardContent>{@render authorSelect(true)}</CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle level={3}>Community groups</CardTitle></CardHeader>
              <CardContent>
                <div class="stack">
                  <Field
                    label="Facebook group"
                    error={form.seoOverrides.facebookGroupUrl.trim() && !validFacebookLink(form.seoOverrides.facebookGroupUrl)
                      ? "It must be a facebook.com link; otherwise it will not be shown."
                      : undefined}
                  >
                    <Input type="url" bind:value={form.seoOverrides.facebookGroupUrl} placeholder="https://www.facebook.com/groups/…" />
                  </Field>
                  <Field
                    label="WhatsApp group"
                    error={form.seoOverrides.whatsappGroupUrl.trim() && !validWhatsappLink(form.seoOverrides.whatsappGroupUrl)
                      ? "It must be a chat.whatsapp.com invitation; otherwise it will not be shown."
                      : undefined}
                  >
                    <Input type="url" bind:value={form.seoOverrides.whatsappGroupUrl} placeholder="https://chat.whatsapp.com/…" />
                  </Field>
                  <p class="dim">
                    Empty = the site's general group. On WhatsApp, people who join see everyone else's numbers: enable «Approve new participants» in the group.
                  </p>
                </div>
              </CardContent>
            </Card>
            {#if postId}
              <Card>
                <CardHeader><CardTitle level={3}>Danger Zone</CardTitle></CardHeader>
                <CardContent>
                  <p class="dim">Once deleted, this post cannot be recovered.</p>
                  <Button variant="danger-ghost" onclick={handleDelete}>Delete Post</Button>
                </CardContent>
              </Card>
            {/if}
          </div>
        {/if}
      </div>

      {#if showPreview}
        <ContentPreview
          title={form.title}
          content={form.content}
          excerpt={form.excerpt}
          featuredImageUrl={form.featuredImageUrl ? mediaUrl(form.featuredImageUrl, apiBase) : ""}
          status={form.status}
          blocks={form.blocks}
        />
      {/if}
    </div>
  {/if}
</div>

{#snippet commentsSwitch()}
  <div>
    <Checkbox bind:checked={form.commentsEnabled}>Allow comments</Checkbox>
    <p class="dim">
      {form.commentsEnabled
        ? "Readers can comment and vote on this article."
        : "Thread closed. What has already been written is not deleted; no more is accepted."}
    </p>
  </div>
{/snippet}

{#snippet authorSelect(withEmail: boolean)}
  <Field label="Author">
    <Select
      bind:value={form.authorId}
      placeholder="Select author..."
      options={availableAuthors.map((a) => ({ value: a.id, label: withEmail && a.email ? `${a.name} (${a.email})` : a.name }))}
    />
  </Field>
{/snippet}

<MediaPicker
  {api}
  {apiBase}
  open={showMediaModal}
  title={imageTarget === "cover" ? "Cover image" : "Insert image in the text"}
  selectedId={imageTarget === "cover" ? form.featuredImageId : null}
  onSelect={chooseImage}
  onClose={() => (showMediaModal = false)}
/>

<Dialog open={showTagModal} title="Manage Tags" closeLabel="Close" onClose={() => (showTagModal = false)}>
  <div class="stack">
    <form
      class="row"
      onsubmit={(e) => {
        e.preventDefault();
        void createNewTag();
      }}
    >
      <Input bind:value={newTagName} placeholder="New tag name..." aria-label="New tag name" />
      <Button type="submit" size="sm" disabled={!newTagName.trim()}>Create</Button>
    </form>
    <p class="dim">Click to toggle tags</p>
    <div class="tags">
      {#each availableTags as tag (tag.id)}
        <Toggle size="sm" pressed={form.tags.some((t) => t.id === tag.id)} onchange={() => toggleTag(tag)}>{tag.name}</Toggle>
      {/each}
    </div>
  </div>
</Dialog>

<PromoteFromDataset {api} open={showDatasetModal} onClose={() => (showDatasetModal = false)} onSelect={handleDatasetSelect} />

<Dialog open={showCategoryModal} title="New category" closeLabel="Close" onClose={() => (showCategoryModal = false)}>
  <div class="stack">
    <Field label="Name" hint={newCategory.name.trim() ? `URL: ${generateSlug(newCategory.name)}` : undefined}>
      <Input bind:value={newCategory.name} placeholder="Guides" />
    </Field>
    <Field label="Inside">
      <Select
        bind:value={newCategory.parentId}
        placeholder="— No parent category —"
        options={availableCategories.map((c) => ({ value: c.id, label: `${"— ".repeat(depthOf(c))}${c.name}` }))}
      />
    </Field>
  </div>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => (showCategoryModal = false)}>Cancel</Button>
    <Button onclick={createCategory} disabled={!newCategory.name.trim()}>Create</Button>
  {/snippet}
</Dialog>

<style>
  .editor {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem 1rem;
  }
  .heading {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.25rem;
  }
  h2 {
    margin: 0;
    font-size: var(--kon-text-xl);
    font-weight: 500;
  }
  h3,
  h4 {
    margin: 0;
  }
  h4 {
    margin-bottom: 0.5rem;
    font-size: var(--kon-text-xs);
    font-weight: 500;
    color: rgb(var(--ta-text-dim));
  }
  .verdict {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    margin: 0;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .draft {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 1rem;
  }
  .draft-actions {
    display: flex;
    gap: 0.5rem;
  }
  .loading {
    display: flex;
    justify-content: center;
    padding: 4rem 0;
  }
  .body {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1rem;
  }
  .body.split {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .panels {
    min-width: 0;
  }
  .content-grid {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(16rem, 1fr);
    gap: 1.5rem;
  }
  .main,
  .side,
  .stack {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
  }
  .narrow {
    max-width: 42rem;
  }
  .pad {
    padding: 0.5rem 0;
  }
  .main :global(.title-input) {
    font-size: var(--kon-text-lg);
  }
  .slug {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .slug-prefix,
  .main :global(.slug-input),
  .side :global(.mono) {
    font-family: var(--ta-font-mono);
  }
  .main :global(.slug-input) {
    flex: 1;
    min-width: 0;
  }
  .field-block {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .field-block h3 {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }
  .field-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .field-tools {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .upload {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .cover {
    position: relative;
    overflow: hidden;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
  }
  .cover img {
    display: block;
    width: 100%;
    height: 12rem;
    object-fit: cover;
  }
  .cover :global(.cover-remove) {
    position: absolute;
    top: 0.5rem;
    right: 0.5rem;
  }
  .main :global(.cover-pick) {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    width: 100%;
    padding: 2rem;
    border-style: dashed;
  }
  .dim {
    margin: 0;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .upper {
    text-transform: uppercase;
  }
  .checks {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    max-height: 14rem;
    margin-bottom: 0.5rem;
    overflow-y: auto;
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }
  .tag-x {
    margin-left: 0.25rem;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .row {
    display: flex;
    gap: 0.5rem;
  }
  .blocks {
    margin: 0 0 1rem;
  }
  .seo-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 2rem;
  }
  .serp {
    padding: 1rem;
    border-radius: var(--ta-radius-lg);
    background: #fff;
    font-family: arial, sans-serif;
  }
  .serp p {
    margin: 0;
  }
  .serp-title {
    overflow: hidden;
    color: #1a0dab;
    font-size: 1.125rem;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .serp-url {
    color: #006621;
    font-size: 0.75rem;
  }
  .serp-desc {
    color: #545454;
    font-size: 0.75rem;
  }
  .social {
    max-width: 28rem;
    overflow: hidden;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
  }
  .social img,
  .social-blank {
    display: block;
    width: 100%;
    height: 12rem;
    object-fit: cover;
    background: rgb(var(--ta-text) / 0.06);
  }
  .social-text {
    padding: 0.75rem;
  }
  .social-title {
    margin: 0 0 0.25rem;
    font-weight: 500;
  }
  .checklist {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--kon-text-sm);
    color: rgb(var(--ta-text-dim));
  }
  .checklist li.pass {
    color: rgb(var(--ta-text));
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (max-width: 960px) {
    .content-grid,
    .seo-grid,
    .body.split {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
