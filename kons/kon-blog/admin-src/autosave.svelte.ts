/**
 * The editor's local draft: versions of the form in this browser's localStorage.
 *
 * Closing the tab mid-post lost everything written. This keeps a copy every few seconds and the
 * editor offers it back on reopening. It is NOT a version history of the post (that would live on
 * the server) nor useful from another computer. Ported from the core's `autosaveStore`, with the
 * same storage keys (`kitsuden_autosave_blog_<id|new>`), so drafts written by the core's editor
 * are still offered here.
 */

export type AutosaveStatus = "idle" | "saving" | "saved" | "unsaved";

export interface AutosaveVersion {
  timestamp: number;
  data: Record<string, unknown>;
}

const STORAGE_KEY_PREFIX = "kitsuden_autosave_";
const MAX_VERSIONS = 5;
const AUTOSAVE_INTERVAL_MS = 10000;

export class AutosaveStore {
  status = $state<AutosaveStatus>("idle");
  currentKey = $state<string | null>(null);
  versions = $state<AutosaveVersion[]>([]);
  /** A version the history restored, for the editor to apply (then it clears it). */
  restoredData = $state<Record<string, unknown> | null>(null);

  private intervalId: ReturnType<typeof setInterval> | null = null;
  private lastSavedSnapshot = "";
  private pendingData: Record<string, unknown> = {};

  /** Starts keeping drafts under `key` (`blog_<id>` or `blog_new`). */
  startAutosave(key: string, initialData: Record<string, unknown>) {
    this.stopAutosave();
    this.currentKey = key;
    this.pendingData = JSON.parse(JSON.stringify(initialData));
    this.lastSavedSnapshot = JSON.stringify(initialData);
    this.status = "saved";
    this.versions = this.loadVersions(key);
    this.intervalId = setInterval(() => this.performAutosave(), AUTOSAVE_INTERVAL_MS);
  }

  /** Stops the clock. The drafts stay: leaving the screen must not delete them. */
  stopAutosave() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.currentKey = null;
    this.status = "idle";
    this.versions = [];
    this.restoredData = null;
  }

  updateData(data: Record<string, unknown>) {
    this.pendingData = JSON.parse(JSON.stringify(data));
    const snapshot = JSON.stringify(this.pendingData);
    if (snapshot !== this.lastSavedSnapshot && this.status !== "saving") this.status = "unsaved";
  }

  /** The versions kept under `key`, WITHOUT starting the clock (to decide whether to offer one). */
  savedVersions(key: string): AutosaveVersion[] {
    return this.loadVersions(key);
  }

  restoreVersion(index: number): boolean {
    const version = this.versions[index];
    if (!version) return false;
    this.pendingData = JSON.parse(JSON.stringify(version.data));
    this.lastSavedSnapshot = JSON.stringify(version.data);
    this.status = "saved";
    this.restoredData = JSON.parse(JSON.stringify(version.data));
    return true;
  }

  deleteAllVersions(key?: string) {
    const target = key || this.currentKey;
    if (!target) return;
    try {
      localStorage.removeItem(STORAGE_KEY_PREFIX + target);
    } catch {
      // Safari private mode can fail
    }
    if (target === this.currentKey) {
      this.versions = [];
      this.lastSavedSnapshot = "";
      this.status = "unsaved";
    }
  }

  /** After a real save: the drafts are no longer needed. */
  clearCurrentAutosave() {
    if (this.currentKey) this.deleteAllVersions(this.currentKey);
    this.stopAutosave();
  }

  private loadVersions(key: string): AutosaveVersion[] {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PREFIX + key);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed as AutosaveVersion[];
      }
    } catch {
      // ignore storage errors
    }
    return [];
  }

  private saveVersions(key: string, versions: AutosaveVersion[]) {
    try {
      localStorage.setItem(STORAGE_KEY_PREFIX + key, JSON.stringify(versions));
    } catch {
      // Safari private mode can fail
    }
  }

  private performAutosave() {
    if (!this.currentKey || this.status === "saving") return;
    const snapshot = JSON.stringify(this.pendingData);
    if (snapshot === this.lastSavedSnapshot) return;
    this.status = "saving";
    const version: AutosaveVersion = { timestamp: Date.now(), data: JSON.parse(snapshot) };
    this.versions = [version, ...this.versions].slice(0, MAX_VERSIONS);
    this.saveVersions(this.currentKey, this.versions);
    this.lastSavedSnapshot = snapshot;
    setTimeout(() => {
      if (this.status === "saving") this.status = "saved";
    }, 400);
  }
}

export const autosaveStore = new AutosaveStore();
