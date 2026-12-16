/**
 * A post drafted from a dataset entry ("From Dataset"): the title, a body built from the entry's
 * fields, an excerpt, the tag names and an image, read with the same fallbacks the core's
 * PromoteFromDataset used. Pure, so it is tested without a browser.
 */

export interface Dataset {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  entryCount?: number;
  updatedAt?: string;
}

export interface DatasetEntry {
  id: string;
  datasetId?: string;
  data: Record<string, unknown>;
  status?: string;
  updatedAt?: string;
}

export interface PostFromEntry {
  title: string;
  content: string;
  excerpt: string;
  /** What the entry has in its image field (a media id or a URL). */
  featuredImageId?: string;
  /** Tag NAMES, not ids. */
  tags: string[];
  source: { type: "dataset"; datasetId: string; entryId: string };
}

export function extractTitle(data: Record<string, unknown>, dataset: Dataset): string {
  for (const field of ["title", "name", "headline", "subject", "heading"]) {
    const v = data[field];
    if (v && typeof v === "string") return v.trim();
  }
  for (const [key, value] of Object.entries(data)) {
    if (key.toLowerCase().includes("title") && typeof value === "string") return value.trim();
  }
  return `Post from ${dataset.name}`;
}

export function extractDescription(data: Record<string, unknown>): string {
  for (const field of ["description", "summary", "overview", "excerpt", "content", "body", "text"]) {
    const v = data[field];
    if (v) {
      if (typeof v === "string") return v.trim();
      if (typeof v === "object") return JSON.stringify(v);
    }
  }
  return "";
}

export function generateContent(data: Record<string, unknown>, dataset: Dataset, entry: DatasetEntry): string {
  const title = extractTitle(data, dataset);
  const description = extractDescription(data);

  let content = `# ${title}\n\n`;
  if (description) content += `${description}\n\n`;

  const metadata: string[] = [];
  for (const field of ["category", "genre", "type", "status", "author", "date", "location"]) {
    const v = data[field];
    if (v !== undefined && v !== null) {
      const value = Array.isArray(v) ? v.join(", ") : String(v);
      metadata.push(`**${field.charAt(0).toUpperCase() + field.slice(1)}:** ${value}`);
    }
  }
  if (metadata.length > 0) content += `## Metadata\n\n${metadata.join("\n")}\n\n`;

  const skip = ["title", "name", "description", "summary", "image", "coverImage", "featuredImage", "tags", "category", "genre"];
  const other: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (skip.includes(key) || value === undefined || value === null) continue;
    let shown: string;
    if (typeof value === "object") {
      if (!Array.isArray(value)) continue; // nested objects are left out
      shown = value.join(", ");
    } else {
      shown = String(value);
    }
    const label = key.charAt(0).toUpperCase() + key.slice(1).replace(/([A-Z])/g, " $1");
    other.push(`**${label}:** ${shown}`);
  }
  if (other.length > 0) content += `## Additional Information\n\n${other.join("\n")}\n\n`;

  content += `---\n\n*This content was generated from [${dataset.name}](/datasets/${dataset.id}/entries/${entry.id})*\n`;
  return content;
}

export function generateExcerpt(description: string): string {
  if (!description) return "";
  const plain = description
    .replace(/#+ /g, "")
    .replace(/\*\*/g, "")
    .replace(/\*/g, "")
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
  return plain.length <= 160 ? plain : plain.substring(0, 157) + "...";
}

export function extractTags(data: Record<string, unknown>): string[] {
  const tags: string[] = [];
  for (const field of ["tags", "tag", "categories", "category", "genre", "genres", "keywords", "labels"]) {
    const v = data[field];
    if (!v) continue;
    if (Array.isArray(v)) tags.push(...v.filter((t): t is string => typeof t === "string"));
    else if (typeof v === "string") tags.push(v);
  }
  return [...new Set(tags)].filter(Boolean);
}

export function extractImage(data: Record<string, unknown>): string | undefined {
  for (const field of ["coverImage", "featuredImage", "image", "thumbnail", "photo", "picture", "mainImage"]) {
    const v = data[field];
    if (v && typeof v === "string") return v;
  }
  return undefined;
}

export function transformEntryToPost(entry: DatasetEntry, dataset: Dataset): PostFromEntry {
  const data = entry.data;
  if (!data || typeof data !== "object") throw new Error("Invalid entry data");
  const description = extractDescription(data);
  return {
    title: extractTitle(data, dataset),
    content: generateContent(data, dataset, entry),
    excerpt: generateExcerpt(description),
    featuredImageId: extractImage(data),
    tags: extractTags(data),
    source: { type: "dataset", datasetId: dataset.id, entryId: entry.id },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID.test(v);
