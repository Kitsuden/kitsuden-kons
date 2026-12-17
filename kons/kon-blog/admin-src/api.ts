/**
 * Calls to the API with the browser's cookies, like the rest of the admin: the view never holds a
 * token, so every rule of the API (staff-only writes, the blog policy) applies to it too.
 *
 * The blog's routes are the kon's (`<apiBase>/blog`). The editor also reads what other parts of
 * the installation serve, exactly as the core's editor did: the media library (`/media`), the
 * datasets (`/data-sets`), the games and their tags (kon-games, `/games`), the session
 * (`/auth/get-session`) and the active kons (`/modules`).
 *
 * A failed call throws an `ApiError` with the HTTP status and the body intact: a 409 on save
 * ("someone else saved first") carries its own explanation and the current version mark, and
 * reducing it to a string would turn that into a bare "error".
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

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> | null
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function createApi(base: () => string) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    const res = await fetch(`${base()}/${path}`, {
      method,
      credentials: "include",
      headers: body === undefined || form ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : form ? (body as FormData) : JSON.stringify(body),
    });
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const d = (data && typeof data === "object" ? data : null) as Record<string, unknown> | null;
      const error = d?.error;
      const message =
        (error && typeof error === "object" ? (error as { message?: string }).message : undefined) ||
        (typeof error === "string" ? error : "") ||
        (typeof d?.detail === "string" ? d.detail : "") ||
        (typeof d?.message === "string" ? d.message : "") ||
        `HTTP ${res.status}`;
      throw new ApiError(message, res.status, d);
    }
    return data as T;
  }

  return {
    get: <T>(path: string, query?: Query) => call<T>("GET", path + qs(query)),
    post: <T>(path: string, body: unknown = {}) => call<T>("POST", path, body),
    patch: <T>(path: string, body: unknown) => call<T>("PATCH", path, body),
    put: <T>(path: string, body: unknown) => call<T>("PUT", path, body),
    del: <T>(path: string) => call<T>("DELETE", path),
  };
}

export type Api = ReturnType<typeof createApi>;

/** A path segment from an id. */
export const seg = (v: string) => encodeURIComponent(v);
