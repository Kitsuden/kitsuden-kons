/**
 * Calls to the kon's REST routes with the browser's cookies, like the rest of the admin: the
 * context the host injects never carries a token, so every rule of the kon applies to the view.
 */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/** The API base the host gives, `/api` when it gives none. */
export const apiBaseOf = (context?: { apiBase?: string }) => context?.apiBase || "/api";

/** A path segment from an id. */
export const seg = (v: string) => encodeURIComponent(v);

export function createApi(base: () => string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    // A form goes as multipart: the browser writes its content type and boundary.
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    const res = await fetch(base() + path, {
      method,
      credentials: "include",
      headers: body === undefined || form ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body),
    });
    return answer<T>(res);
  }

  async function answer<T>(res: Response): Promise<T> {
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      // The server's reason is shown as is: a draft rejection says WHY (champion already used,
      // burned by Fearless), and that is what the operator needs.
      const d = data as { error?: { message?: string } | string; message?: string } | null;
      const message =
        (typeof d?.error === "string" ? d.error : d?.error?.message) || d?.message || `HTTP ${res.status}`;
      throw new ApiError(message, res.status);
    }
    return data as T;
  }

  return {
    get: <T>(path: string) => call<T>("GET", path),
    post: <T>(path: string, body?: unknown) => call<T>("POST", path, body),
    put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
    patch: <T>(path: string, body: unknown) => call<T>("PATCH", path, body),
    del: <T>(path: string) => call<T>("DELETE", path),
    /** A multipart upload (`FormData`), PUT by default. */
    upload: <T>(path: string, form: FormData, method: "PUT" | "POST" = "PUT") => call<T>(method, path, form),
    /** A file the API serves (a picture to preview), or null when there is none (404). */
    blob: async (path: string): Promise<Blob | null> => {
      const res = await fetch(base() + path, { credentials: "include" });
      if (res.status === 404) return null;
      if (!res.ok) return answer<never>(res);
      return res.blob();
    },
    /** The full URL of a route: for links (the member page) rather than calls. */
    url: (path: string) => base() + path,
  };
}

export type Api = ReturnType<typeof createApi>;

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
