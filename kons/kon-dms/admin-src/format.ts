/**
 * Labels and formats of the view. The values are the kon's own (dms.schema.ts, dms.access.ts): a
 * document moves through `in_review`, a version through `review_pending`, and visibility is one of
 * public, internal, restricted or private.
 */
import type { Folder } from "./types";

type BadgeVariant = "default" | "success" | "warning" | "error" | "info" | "purple";

export const DOC_TYPES = [
  { value: "manual", label: "Manual" },
  { value: "policy", label: "Policy" },
  { value: "procedure", label: "Procedure" },
  { value: "template", label: "Template" },
  { value: "guide", label: "Guide" },
  { value: "training", label: "Training" },
  { value: "report", label: "Report" },
  { value: "other", label: "Other" },
];

export const DOC_STATUSES = [
  { value: "draft", label: "Draft" },
  { value: "in_review", label: "In review" },
  { value: "approved", label: "Approved" },
  { value: "published", label: "Published" },
  { value: "archived", label: "Archived" },
  { value: "deprecated", label: "Deprecated" },
];

const VERSION_STATUSES = [
  { value: "draft", label: "Draft" },
  { value: "review_pending", label: "In review" },
  { value: "changes_requested", label: "Changes requested" },
  { value: "approved", label: "Approved" },
  { value: "published", label: "Published" },
  { value: "rejected", label: "Rejected" },
];

export const VISIBILITIES = [
  { value: "public", label: "Public" },
  { value: "internal", label: "Internal" },
  { value: "restricted", label: "Restricted" },
  { value: "private", label: "Private" },
];

export const CHANGE_TYPES = [
  { value: "major", label: "Major" },
  { value: "minor", label: "Minor" },
  { value: "patch", label: "Patch" },
];

export const CONTENT_FORMATS = [
  { value: "markdown", label: "Markdown" },
  { value: "html", label: "HTML" },
];

const NOTICE_TYPES: Record<string, string> = {
  review_requested: "Review requested",
  approved: "Approved",
  changes_requested: "Changes requested",
  published: "Published",
};

const labelOf = (list: { value: string; label: string }[], value: string | null | undefined) =>
  list.find((x) => x.value === value)?.label ?? value ?? "—";

export const typeLabel = (v: string | null | undefined) => labelOf(DOC_TYPES, v);
export const statusLabel = (v: string | null | undefined) => labelOf(DOC_STATUSES, v);
export const versionStatusLabel = (v: string | null | undefined) => labelOf(VERSION_STATUSES, v);
export const noticeLabel = (v: string) => NOTICE_TYPES[v] ?? v;

export function statusVariant(status: string | null | undefined): BadgeVariant {
  switch (status) {
    case "published":
      return "info";
    case "approved":
      return "success";
    case "in_review":
    case "review_pending":
    case "changes_requested":
      return "warning";
    case "archived":
      return "purple";
    case "deprecated":
    case "rejected":
      return "error";
    default:
      return "default";
  }
}

/** Versions whose content, files and diagrams can still change. */
export const editable = (status: string | null | undefined) => status === "draft" || status === "changes_requested";

export function formatDate(date?: string | null): string {
  if (!date) return "—";
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(date?: string | null): string {
  if (!date) return "—";
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** A timestamp as the value of `<input type="date">`. */
export const dayOf = (date?: string | null) => (date ? String(date).slice(0, 10) : "");

export function formatBytes(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "a, b , c" → ["a", "b", "c"]. */
export const splitList = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Every folder of the tree in order, with its depth (for a Select or a parent picker). */
export function flatten(tree: Folder[], depth = 0): { folder: Folder; depth: number }[] {
  return tree.flatMap((f) => [{ folder: f, depth }, ...flatten(f.children ?? [], depth + 1)]);
}

/** Folder options of a Select, children indented under their parent. */
export const folderOptions = (tree: Folder[]) =>
  flatten(tree).map(({ folder, depth }) => ({ value: folder.id, label: `${"  ".repeat(depth)}${folder.name}` }));

/**
 * A folder's icon when it is a symbol (an emoji someone chose); the kon's default is the word
 * "Folder", which is not drawn.
 */
export const folderIcon = (icon: string | null | undefined) => (icon && !/^[A-Za-z]+$/.test(icon) ? icon : "");
