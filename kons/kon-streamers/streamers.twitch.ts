/**
 * kon-streamers — is the site's own channel live?
 *
 * The one place this kon calls a streaming platform. Everything else about live status is pushed
 * in by a sync job (`sync-live`); this answers a different question, the one behind a site's
 * "we are live" banner: the channel saved in General settings → Social (`twitch`), asked to
 * Twitch at the moment.
 *
 * It lived in the core (`GET /api/settings/social-live`). A core that is a backend for any app has
 * no business holding a Twitch client, so the core now only hands over the links the panel stores
 * (`ctx.site.social()`) and this kon asks the network.
 *
 * Credentials: `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` in the API's environment, an app
 * registered at dev.twitch.tv. They are server secrets; they never go in the settings.
 */

/** What the banner shows. */
export interface SiteLive {
  login: string;
  url: string;
  title: string;
  game: string;
  viewers: number;
  thumbnail: string;
}

/**
 * `configured: false` = no channel saved, no credentials, or a host that does not hand over the
 * site's links: there is nothing to show and nothing is wrong. `live: null` = not live, or Twitch
 * did not answer: the page must not go down because of a third party. The answer is public: it
 * never says which server setting is missing (that goes to the log).
 */
export interface SiteLiveAnswer {
  configured: boolean;
  live: SiteLive | null;
}

/** The live stream of one login, or `null`. Injected in tests; the default asks Twitch's Helix API. */
export type TwitchLiveClient = (login: string) => Promise<Omit<SiteLive, "login" | "url"> | null>;

const TIMEOUT_MS = 8000;

/** App tokens per client id (a token belongs to the app that asked for it). */
const tokens = new Map<string, { value: string; until: number }>();
/** The token request in flight per client id: callers that find no token share it. */
const tokensPending = new Map<string, Promise<string>>();

/** Twitch's app tokens last about 60 days; without `expires_in` one is kept an hour, not forever. */
const DEFAULT_TOKEN_SECONDS = 3600;

/** Seconds a token is kept: what Twitch said, a minute early, or the default. */
function tokenSeconds(expiresIn: unknown): number {
  const seconds = Number(expiresIn);
  return Number.isFinite(seconds) && seconds > 120 ? seconds - 60 : DEFAULT_TOKEN_SECONDS;
}

export function twitchLiveClient(
  env: Record<string, string | undefined> = process.env
): TwitchLiveClient | null {
  const id = env.TWITCH_CLIENT_ID?.trim();
  const secret = env.TWITCH_CLIENT_SECRET?.trim();
  if (!id || !secret) return null;

  const newToken = async (): Promise<string> => {
    // In the body, never in the URL: a query string ends up in proxy and access logs.
    const res = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id: id,
        client_secret: secret,
        grant_type: "client_credentials",
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Twitch refused the app credentials (${res.status})`);
    const t = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof t.access_token !== "string" || !t.access_token) {
      throw new Error("Twitch answered without a token");
    }
    tokens.set(id, { value: t.access_token, until: Date.now() + tokenSeconds(t.expires_in) * 1000 });
    return t.access_token;
  };

  const currentToken = (): Promise<string> => {
    const token = tokens.get(id);
    if (token && token.until > Date.now()) return Promise.resolve(token.value);
    let pending = tokensPending.get(id);
    if (!pending) {
      pending = newToken().finally(() => tokensPending.delete(id));
      tokensPending.set(id, pending);
    }
    return pending;
  };

  return async (login) => {
    const bearer = await currentToken();
    const res = await fetch(
      `https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login)}`,
      {
        headers: { "client-id": id, authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    );
    // A rejected token is not kept: the next call asks for a new one.
    if (res.status === 401) tokens.delete(id);
    if (!res.ok) throw new Error(`Twitch answered ${res.status}`);

    const body = (await res.json()) as {
      data?: Array<{
        title?: string;
        game_name?: string;
        viewer_count?: number;
        thumbnail_url?: string;
      }>;
    };
    const stream = body.data?.[0];
    if (!stream) return null;
    return {
      title: stream.title ?? "",
      game: stream.game_name ?? "",
      viewers: Number(stream.viewer_count ?? 0),
      thumbnail: (stream.thumbnail_url ?? "").replace("{width}", "440").replace("{height}", "248"),
    };
  };
}

/**
 * A Twitch login is 4-25 letters, digits or underscores. Anything else saved in the panel (a whole
 * URL, a typo with spaces) is not sent to Twitch.
 */
export function twitchLogin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const login = value.trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{2,25}$/.test(login) ? login : null;
}

const CACHE_MS = 60_000;

export interface SiteLiveSources {
  /** The site's social links (`ctx.site.social`), or nothing on a host that has none. */
  social?: () => Promise<Record<string, unknown>>;
  /** `null` = no credentials. Default: `twitchLiveClient()`. */
  client?: TwitchLiveClient | null;
  now?: () => number;
  /** Where a Twitch failure is reported. */
  warn?: (message: string) => void;
}

/**
 * One answer per minute for everybody: Helix allows 800 requests a minute, and a front page with
 * traffic should not need even one a minute. Visitors who arrive while the answer is being read
 * wait for that same read instead of each asking Twitch. The cache is per reader (one per kon
 * instance), so tests do not share it.
 */
export function siteLiveReader(sources: SiteLiveSources = {}): () => Promise<SiteLiveAnswer> {
  const now = sources.now ?? Date.now;
  let cached: { value: SiteLiveAnswer; expires: number } | null = null;
  let pending: Promise<SiteLiveAnswer> | null = null;

  return () => {
    if (cached && cached.expires > now()) return Promise.resolve(cached.value);
    pending ??= read(sources)
      .then((value) => {
        cached = { value, expires: now() + CACHE_MS };
        return value;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

async function read(sources: SiteLiveSources): Promise<SiteLiveAnswer> {
  if (!sources.social) return { configured: false, live: null };

  let login: string | null;
  try {
    login = twitchLogin((await sources.social()).twitch);
  } catch {
    return { configured: false, live: null };
  }
  if (!login) return { configured: false, live: null };

  const client = sources.client === undefined ? twitchLiveClient() : sources.client;
  if (!client) {
    (sources.warn ?? console.warn)(
      "[streamers] site-live: a Twitch channel is saved but TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET are not set"
    );
    return { configured: false, live: null };
  }

  try {
    const stream = await client(login);
    return {
      configured: true,
      live: stream ? { login, url: `https://www.twitch.tv/${login}`, ...stream } : null,
    };
  } catch (error) {
    (sources.warn ?? console.warn)(`[streamers] site-live: ${(error as Error).message}`);
    return { configured: true, live: null };
  }
}
