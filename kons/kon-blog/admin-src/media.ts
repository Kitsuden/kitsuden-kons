/**
 * The media library from the editor: what an upload returns, the images of a paste or a drop, and
 * the address an image is shown from. Calls go to the core's media API (`<apiBase>/media`).
 */

export interface ChosenMedia {
  id: string;
  url: string;
  filename: string;
  alt?: string;
}

export interface UploadResponse {
  files?: Array<{ id?: string; filename: string; url?: string; success: boolean; error?: string }>;
}

/**
 * What was stored, and the failures with file name and reason. A partial failure (207: some files
 * in, some not) is a normal result; a file the server stored without an id or a URL counts as a
 * failure instead of slipping through as a gap.
 */
export function uploadResult(response: UploadResponse | null): { uploaded: ChosenMedia[]; errors: string[] } {
  const uploaded: ChosenMedia[] = [];
  const errors: string[] = [];
  for (const file of response?.files ?? []) {
    if (!file.success) {
      errors.push(`${file.filename}: ${file.error ?? "failed"}`);
      continue;
    }
    if (!file.id || !file.url) {
      errors.push(`${file.filename}: the server did not return the stored image`);
      continue;
    }
    uploaded.push({ id: file.id, url: file.url, filename: file.filename });
  }
  return { uploaded, errors };
}

/**
 * Only the images of a clipboard or a drag: `DataTransfer` mixes text, HTML and files, and copying
 * an image from a website also brings its `<img>` as HTML.
 */
export function imagesOf(data: DataTransfer | null): File[] {
  if (!data) return [];
  return Array.from(data.files).filter((f) => f.type.startsWith("image/"));
}

/**
 * The address to show an image from. With local storage the API returns paths like
 * `/media/uploads/x.png`, which the API serves: when the API lives on another origin than the
 * panel (`apiBase` is absolute), the path is resolved against it. Absolute URLs are left alone.
 */
export function mediaUrl(url: string, apiBase: string): string {
  if (!url.startsWith("/") || url.startsWith("//")) return url;
  const origin = /^https?:\/\/[^/]+/i.exec(apiBase)?.[0];
  return origin ? origin + url : url;
}
