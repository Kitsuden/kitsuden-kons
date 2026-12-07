<!--
  Quick mode: a plain text area with a toolbar and a "/" menu (headings, lists, to-do, quote,
  code, divider, image). Ported from the core's SlashCommandEditor. It writes the same markdown
  string as the Markdown mode, so switching modes loses nothing.

  `/image` and the image button do not write `![alt](url)` for someone to fill in by hand: they
  ask the container for the media library (`onRequestImage`), and the chosen image comes back
  through `insertImage` at the cursor, which is remembered BEFORE the library opens.
-->
<script lang="ts">
  import { Button, Icon, Textarea } from "$lib/components";
  import { untrack } from "svelte";

  import { imagesOf } from "../media";

  const {
    value = "",
    onChange,
    onUploadFiles,
    onRequestImage,
    placeholder = "Type '/' for commands...",
  }: {
    value?: string;
    onChange?: (value: string) => void;
    onUploadFiles?: (files: File[]) => void;
    onRequestImage?: () => void;
    placeholder?: string;
  } = $props();

  let textarea = $state<HTMLTextAreaElement>();
  let localValue = $state(untrack(() => value));
  $effect.pre(() => {
    const next = value;
    if (next !== untrack(() => localValue)) localValue = next;
  });

  let showSlashMenu = $state(false);
  let slashQuery = $state("");
  let menuTop = $state(0);
  let selectedCommandIndex = $state(0);

  interface Command {
    id: string;
    label: string;
    shortcut: string;
    description: string;
  }

  const commands: Command[] = [
    { id: "heading1", label: "Heading 1", shortcut: "# ", description: "Large section heading" },
    { id: "heading2", label: "Heading 2", shortcut: "## ", description: "Medium section heading" },
    { id: "heading3", label: "Heading 3", shortcut: "### ", description: "Small section heading" },
    { id: "bullet", label: "Bullet List", shortcut: "- ", description: "Create a bullet list" },
    { id: "numbered", label: "Numbered List", shortcut: "1. ", description: "Create a numbered list" },
    { id: "todo", label: "To-do List", shortcut: "- [ ] ", description: "Create a to-do list" },
    { id: "quote", label: "Quote", shortcut: "> ", description: "Create a blockquote" },
    { id: "code", label: "Code Block", shortcut: "```\n\n```", description: "Insert a code block" },
    { id: "divider", label: "Divider", shortcut: "---\n", description: "Insert a horizontal divider" },
    { id: "image", label: "Image", shortcut: "![alt](url)", description: "Insert an image" },
  ];

  const filteredCommands = $derived(
    commands.filter(
      (cmd) => cmd.label.toLowerCase().includes(slashQuery.toLowerCase()) || cmd.id.toLowerCase().includes(slashQuery.toLowerCase())
    )
  );

  function set(next: string) {
    localValue = next;
    onChange?.(localValue);
  }

  function handleInput(e: Event) {
    set((e.currentTarget as HTMLTextAreaElement).value);
    checkSlashCommand();
  }

  function checkSlashCommand() {
    if (!textarea) return;
    const before = localValue.slice(0, textarea.selectionStart);
    const lines = before.split("\n");
    const match = lines[lines.length - 1].match(/^\/(.*)$/);
    if (match) {
      slashQuery = match[1];
      showSlashMenu = true;
      selectedCommandIndex = 0;
      const lineHeight = 24;
      menuTop = lines.length * lineHeight - textarea.scrollTop + 8;
    } else {
      showSlashMenu = false;
    }
  }

  /**
   * Where the cursor was when the image was asked for. Opening the modal takes the focus from the
   * text area; relying on `selectionStart` surviving that is fragile.
   */
  let savedPosition = 0;

  /** Notes where the cursor is now (the editor's own Image button opens the library too). */
  export function rememberPosition() {
    savedPosition = textarea?.selectionStart ?? localValue.length;
  }

  function executeCommand(command: Command) {
    if (!textarea) return;
    // `/image` opens the library instead of writing a gap to fill by hand.
    if (command.id === "image" && onRequestImage) {
      // The "/image" typed to open the menu goes away first.
      const until = textarea.selectionStart;
      const from = localValue.lastIndexOf("/", until - 1);
      if (from >= 0) {
        set(localValue.slice(0, from) + localValue.slice(until));
        savedPosition = from;
      } else {
        savedPosition = until;
      }
      showSlashMenu = false;
      onRequestImage();
      return;
    }

    const cursor = textarea.selectionStart;
    const lineStart = localValue.slice(0, cursor).lastIndexOf("\n") + 1;
    const before = localValue.slice(0, lineStart);
    const after = localValue.slice(cursor);
    let next = before.length + command.shortcut.length;
    // A code block: the cursor goes inside it.
    if (command.id === "code") next = before.length + command.shortcut.indexOf("\n") + 1;
    set(before + command.shortcut + after);
    showSlashMenu = false;
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(next, next);
    });
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (!showSlashMenu) {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey) {
        if (e.key === "b") {
          e.preventDefault();
          wrapSelection("**", "**");
        } else if (e.key === "i") {
          e.preventDefault();
          wrapSelection("*", "*");
        } else if (e.key === "k") {
          e.preventDefault();
          wrapSelection("[", "](url)");
        }
      }
      return;
    }
    const n = filteredCommands.length;
    if (e.key === "ArrowDown" && n) {
      e.preventDefault();
      selectedCommandIndex = (selectedCommandIndex + 1) % n;
    } else if (e.key === "ArrowUp" && n) {
      e.preventDefault();
      selectedCommandIndex = (selectedCommandIndex - 1 + n) % n;
    } else if (e.key === "Enter") {
      const command = filteredCommands[selectedCommandIndex];
      if (command) {
        e.preventDefault();
        executeCommand(command);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      showSlashMenu = false;
    }
  }

  function wrapSelection(open: string, close: string) {
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const chosen = localValue.slice(start, end);
    set(localValue.slice(0, start) + open + chosen + close + localValue.slice(end));
    requestAnimationFrame(() => {
      textarea?.focus();
      const pos = start + open.length + chosen.length;
      textarea?.setSelectionRange(pos, pos);
    });
  }

  function insertAtCursor(text: string) {
    if (!textarea) return;
    const start = textarea.selectionStart;
    set(localValue.slice(0, start) + text + localValue.slice(start));
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(start + text.length, start + text.length);
    });
  }

  function requestImage() {
    rememberPosition();
    showSlashMenu = false;
    onRequestImage?.();
  }

  /** Called by the container with the chosen image: written at the remembered cursor. */
  export function insertImage(url: string, alt = "") {
    const markdown = `![${alt}](${url})`;
    const pos = Math.min(savedPosition, localValue.length);
    set(localValue.slice(0, pos) + markdown + localValue.slice(pos));
    savedPosition = pos + markdown.length;
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(pos + markdown.length, pos + markdown.length);
    });
  }

  let dragging = $state(false);

  function onPaste(event: ClipboardEvent) {
    const images = imagesOf(event.clipboardData);
    if (images.length === 0 || !onUploadFiles) return; // text pastes as usual
    event.preventDefault();
    rememberPosition();
    onUploadFiles(images);
  }

  function onDrop(event: DragEvent) {
    dragging = false;
    const images = imagesOf(event.dataTransfer);
    if (images.length === 0 || !onUploadFiles) return;
    event.preventDefault();
    onUploadFiles(images);
  }

  function onDragOver(event: DragEvent) {
    // Without cancelling it the browser OPENS the file and takes the half-written post with it.
    if (!onUploadFiles) return;
    event.preventDefault();
    dragging = true;
  }
</script>

<div class="quick">
  <div class="toolbar" role="toolbar" aria-label="Formatting">
    <Button variant="ghost" size="sm" onclick={() => wrapSelection("**", "**")} ariaLabel="Bold (Ctrl+B)" title="Bold (Ctrl+B)"
      ><strong aria-hidden="true">B</strong></Button
    >
    <Button variant="ghost" size="sm" onclick={() => wrapSelection("*", "*")} ariaLabel="Italic (Ctrl+I)" title="Italic (Ctrl+I)"
      ><em aria-hidden="true">I</em></Button
    >
    <Button variant="ghost" size="icon" onclick={() => wrapSelection("[", "](url)")} ariaLabel="Link (Ctrl+K)" title="Link (Ctrl+K)"
      ><Icon name="link" /></Button
    >
    <span class="sep" aria-hidden="true"></span>
    <Button variant="ghost" size="sm" onclick={() => insertAtCursor("# ")} ariaLabel="Heading 1" title="Heading 1"
      ><span aria-hidden="true">H1</span></Button
    >
    <Button variant="ghost" size="icon" onclick={() => insertAtCursor("- ")} ariaLabel="Bullet List" title="Bullet List"
      ><Icon name="menu" /></Button
    >
    <Button variant="ghost" size="sm" onclick={() => insertAtCursor("> ")} ariaLabel="Quote" title="Quote"
      ><span aria-hidden="true">❝</span></Button
    >
    {#if onRequestImage}
      <Button variant="ghost" size="icon" onclick={requestImage} ariaLabel="Insert image from the library" title="Insert image from the library"
        ><Icon name="image" /></Button
      >
    {/if}
    <Button variant="ghost" size="icon" onclick={() => insertAtCursor("```\n\n```")} ariaLabel="Code Block" title="Code Block"
      ><Icon name="terminal" /></Button
    >
    <span class="hint">Type "/" for commands</span>
  </div>

  <div class="area">
    <Textarea
      bind:ref={textarea}
      value={localValue}
      oninput={handleInput}
      onkeydown={handleKeyDown}
      onpaste={onPaste}
      ondrop={onDrop}
      ondragover={onDragOver}
      ondragleave={() => (dragging = false)}
      onblur={() => setTimeout(() => (showSlashMenu = false), 150)}
      {placeholder}
      mono
      rows={14}
      class={dragging ? "quick-input dragging" : "quick-input"}
      aria-label="Content"
      aria-autocomplete="list"
      aria-expanded={showSlashMenu && filteredCommands.length > 0}
      aria-controls="slash-menu"
      spellcheck="false"
    />

    {#if showSlashMenu && filteredCommands.length > 0}
      <div class="menu" style:top={`${menuTop}px`}>
        <div class="menu-head">Basic Blocks</div>
        <div class="menu-list" id="slash-menu" role="listbox" aria-label="Basic Blocks">
          {#each filteredCommands as cmd, i (cmd.id)}
            <button
              type="button"
              role="option"
              aria-selected={i === selectedCommandIndex}
              class="menu-item"
              class:active={i === selectedCommandIndex}
              onmousedown={(e) => e.preventDefault()}
              onclick={() => executeCommand(cmd)}
              onmouseenter={() => (selectedCommandIndex = i)}
            >
              <span class="menu-label">{cmd.label}</span>
              <span class="menu-desc">{cmd.description}</span>
            </button>
          {/each}
        </div>
        <div class="menu-foot">↑↓ to navigate · Enter to select · Esc to close</div>
      </div>
    {/if}
  </div>
</div>

<style>
  .quick {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem;
    padding: 0.25rem;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    background: rgb(var(--ta-surface));
  }
  .sep {
    width: 1px;
    height: 1.25rem;
    margin: 0 0.25rem;
    background: rgb(var(--ta-border));
  }
  .hint {
    margin-left: auto;
    padding: 0 0.5rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .area {
    position: relative;
  }
  .area :global(.quick-input) {
    width: 100%;
    min-height: 300px;
    resize: vertical;
    line-height: 1.6;
  }
  .area :global(.quick-input.dragging) {
    outline: 2px dashed rgb(var(--ta-accent));
  }
  .menu {
    position: absolute;
    left: 1rem;
    z-index: 20;
    width: 16rem;
    overflow: hidden;
    border: 1px solid rgb(var(--ta-border));
    border-radius: var(--ta-radius-lg);
    background: rgb(var(--ta-float, var(--ta-elevated)));
    color: rgb(var(--ta-text));
    box-shadow: 0 18px 48px -16px rgb(0 0 0 / 0.6);
  }
  .menu-head,
  .menu-foot {
    padding: 0.5rem 0.75rem;
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
  .menu-head {
    border-bottom: 1px solid rgb(var(--ta-border));
  }
  .menu-foot {
    border-top: 1px solid rgb(var(--ta-border));
  }
  .menu-list {
    max-height: 16rem;
    overflow-y: auto;
    padding: 0.25rem 0;
  }
  .menu-item {
    display: flex;
    flex-direction: column;
    width: 100%;
    padding: 0.375rem 0.75rem;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .menu-item.active {
    background: rgb(var(--ta-accent) / 0.12);
  }
  .menu-label {
    font-size: var(--kon-text-sm);
    font-weight: 500;
  }
  .menu-desc {
    font-size: var(--kon-text-xs);
    color: rgb(var(--ta-text-dim));
  }
</style>
