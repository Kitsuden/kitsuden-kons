/**
 * Calls to the kon's REST routes with the browser's cookies, like the rest of the admin: the view
 * never holds a token, so every rule of the kon (who reads, edits, reviews or publishes a
 * document; the admin-only file routes) applies to it too.
 */

type Query = Record<string, string | number | boolean | null | undefined>;

/** `?a=1&b=2` without the empty values. */
export function qs(query: Query = {}): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

/** The body of an answer, or the API's message as the error of a failed one. */
async function read<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const d = data as { error?: { message?: string } | string; message?: string } | null;
    const error = typeof d?.error === "object" ? d.error : undefined;
    throw new Error(error?.message || d?.message || (typeof d?.error === "string" ? d.error : "") || `HTTP ${res.status}`);
  }
  return data as T;
}

export function createApi(base: () => string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base()}/${path}`, {
      method,
      credentials: "include",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return read<T>(res);
  }

  /**
   * One file as `multipart/form-data` (the kon reads the field `file`). No content-type header:
   * the browser writes it with the form's boundary.
   */
  async function upload<T>(path: string, file: File): Promise<T> {
    const form = new FormData();
    form.append("file", file, file.name);
    const res = await fetch(`${base()}/${path}`, { method: "POST", credentials: "include", body: form });
    return read<T>(res);
  }

  return {
    get: <T>(path: string, query?: Query) => call<T>("GET", path + qs(query)),
    post: <T>(path: string, body: unknown = {}) => call<T>("POST", path, body),
    put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
    patch: <T>(path: string, body: unknown) => call<T>("PATCH", path, body),
    del: <T>(path: string) => call<T>("DELETE", path),
    upload,
    /** The address of a route the browser opens itself (a download, an export). */
    href: (path: string) => `${base()}/${path}`,
  };
}

export type Api = ReturnType<typeof createApi>;

/** A path segment from an id. */
export const seg = (v: string) => encodeURIComponent(v);
