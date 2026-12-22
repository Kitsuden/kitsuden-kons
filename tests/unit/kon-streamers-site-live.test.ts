/**
 * kon-streamers: `GET /api/streamers/site-live`
 * ============================================================================
 *
 * Whether the site's own Twitch channel is live. It was `GET /api/settings/social-live` in the
 * core; the core now only hands over the links the panel stores (`ctx.site.social()`) and this
 * kon asks Twitch. The body is the same one the sites already read.
 *
 * Twitch is a stand-in here: nothing in this file leaves the machine.
 */
import type { MiddlewareHandler } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerStreamersPolicy } from "../../kons/kon-streamers/streamers.policy";
import { createStreamersRouter } from "../../kons/kon-streamers/streamers.routes";
import {
  siteLiveReader,
  twitchLiveClient,
  twitchLogin,
  type TwitchLiveClient,
} from "../../kons/kon-streamers/streamers.twitch";

const STREAM = { title: "Ranked", game: "Some Game", viewers: 42, thumbnail: "https://t/x.jpg" };

describe("the login saved in the panel", () => {
  it("accepts a channel login, trimmed, lower-cased, with or without @", () => {
    expect(twitchLogin("  MyChannel_1 ")).toBe("mychannel_1");
    expect(twitchLogin("@mychannel")).toBe("mychannel");
  });

  it("refuses anything that is not a login, so it is never sent to Twitch", () => {
    for (const value of [
      "",
      "  ",
      "https://www.twitch.tv/mychannel",
      "my channel",
      "a&user_login=other",
      "x".repeat(26),
      undefined,
      null,
      7,
      { twitch: "x" },
    ]) {
      expect(twitchLogin(value)).toBeNull();
    }
  });
});

describe("the reader", () => {
  it("live channel: the body the sites already read", async () => {
    const read = siteLiveReader({
      social: async () => ({ twitch: "MyChannel" }),
      client: async () => STREAM,
    });
    expect(await read()).toEqual({
      configured: true,
      live: { login: "mychannel", url: "https://www.twitch.tv/mychannel", ...STREAM },
    });
  });

  it("offline channel: configured, and nobody live", async () => {
    const read = siteLiveReader({ social: async () => ({ twitch: "mychannel" }), client: async () => null });
    expect(await read()).toEqual({ configured: true, live: null });
  });

  it("no channel saved, or a host without the site's links: not configured, and Twitch is not asked", async () => {
    const client = vi.fn<TwitchLiveClient>(async () => STREAM);
    expect(await siteLiveReader({ social: async () => ({}), client })()).toEqual({
      configured: false,
      live: null,
    });
    expect(await siteLiveReader({ social: async () => ({ twitch: "not a login" }), client })()).toEqual({
      configured: false,
      live: null,
    });
    expect(await siteLiveReader({ client })()).toEqual({ configured: false, live: null });
    expect(client).not.toHaveBeenCalled();
  });

  it("no credentials: not configured; the log, not the public answer, says which are missing", async () => {
    const warn = vi.fn();
    const read = siteLiveReader({ social: async () => ({ twitch: "mychannel" }), client: null, warn });
    expect(await read()).toEqual({ configured: false, live: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("TWITCH_CLIENT_ID"));
  });

  it("Twitch fails: the page does not go down, it reads as «not live»", async () => {
    const warn = vi.fn();
    const read = siteLiveReader({
      social: async () => ({ twitch: "mychannel" }),
      client: async () => {
        throw new Error("Twitch answered 503");
      },
      warn,
    });
    expect(await read()).toEqual({ configured: true, live: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Twitch answered 503"));
  });

  it("the settings cannot be read: not configured, not an error", async () => {
    const read = siteLiveReader({
      social: async () => {
        throw new Error("no database");
      },
      client: async () => STREAM,
    });
    expect(await read()).toEqual({ configured: false, live: null });
  });

  it("one question to Twitch per minute, however many visitors ask", async () => {
    let clock = 1_000_000;
    const client = vi.fn<TwitchLiveClient>(async () => STREAM);
    const read = siteLiveReader({
      social: async () => ({ twitch: "mychannel" }),
      client,
      now: () => clock,
    });

    await read();
    await read();
    clock += 59_000;
    await read();
    expect(client).toHaveBeenCalledTimes(1);

    clock += 2_000;
    await read();
    expect(client).toHaveBeenCalledTimes(2);
  });

  it("visitors who arrive together while the cache is empty share one question to Twitch", async () => {
    let answer!: (value: typeof STREAM) => void;
    const client = vi.fn<TwitchLiveClient>(() => new Promise((resolve) => (answer = resolve)));
    const read = siteLiveReader({ social: async () => ({ twitch: "mychannel" }), client });

    const visits = Promise.all([read(), read(), read()]);
    await vi.waitFor(() => expect(client).toHaveBeenCalled());
    answer(STREAM);
    const answers = await visits;
    expect(client).toHaveBeenCalledTimes(1);
    expect(new Set(answers.map((a) => a.live?.viewers))).toEqual(new Set([42]));
  });
});

describe("the Twitch client", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is not built without both credentials", () => {
    expect(twitchLiveClient({})).toBeNull();
    expect(twitchLiveClient({ TWITCH_CLIENT_ID: "id" })).toBeNull();
    expect(twitchLiveClient({ TWITCH_CLIENT_ID: " ", TWITCH_CLIENT_SECRET: "s" })).toBeNull();
  });

  it("sends the secret in the body, never in the address, and asks for one login", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("oauth2/token")) {
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      return Response.json({
        data: [
          {
            title: "Ranked",
            game_name: "Some Game",
            viewer_count: 42,
            thumbnail_url: "https://t/x-{width}x{height}.jpg",
          },
        ],
      });
    });

    const client = twitchLiveClient({ TWITCH_CLIENT_ID: "the-id", TWITCH_CLIENT_SECRET: "the-secret" })!;
    expect(await client("mychannel")).toEqual({
      title: "Ranked",
      game: "Some Game",
      viewers: 42,
      thumbnail: "https://t/x-440x248.jpg",
    });

    const [token, streams] = calls;
    expect(token.url).toBe("https://id.twitch.tv/oauth2/token");
    expect(token.url).not.toContain("the-secret");
    expect(String(token.init.body)).toContain("client_secret=the-secret");
    expect(streams.url).toBe("https://api.twitch.tv/helix/streams?user_login=mychannel");
    expect(streams.init.headers).toMatchObject({ "client-id": "the-id", authorization: "Bearer tok" });
  });

  it("asks for one token however many calls start together, and keeps it when Twitch gives no expiry", async () => {
    let tokens = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("oauth2/token")) {
        tokens++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        // No `expires_in`: it used to make the expiry NaN, and the token was asked for again on
        // every call.
        return Response.json({ access_token: "tok2" });
      }
      return Response.json({ data: [] });
    });
    // Its own credentials so no token from another test is reused.
    const client = twitchLiveClient({ TWITCH_CLIENT_ID: "id-2", TWITCH_CLIENT_SECRET: "s-2" })!;
    await Promise.all([client("a_channel"), client("b_channel"), client("c_channel")]);
    await client("d_channel");
    expect(tokens).toBeLessThanOrEqual(1);
  });

  it("refuses a token answer without a token", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).includes("oauth2/token") ? Response.json({}) : Response.json({ data: [] })
    );
    const client = twitchLiveClient({ TWITCH_CLIENT_ID: "id-3", TWITCH_CLIENT_SECRET: "s-3" })!;
    await expect(client("a_channel")).rejects.toThrow(/without a token/);
  });
});

describe("GET /site-live", () => {
  beforeEach(() => {
    registerStreamersPolicy();
    vi.stubEnv("TWITCH_CLIENT_ID", "");
    vi.stubEnv("TWITCH_CLIENT_SECRET", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  function router(
    site?: { social?: () => Promise<Record<string, unknown>> },
    requireAuth: MiddlewareHandler = async (_c, next) => next()
  ) {
    return createStreamersRouter({ db: { instance: {} }, auth: { requireAuth }, site } as any);
  }

  it("is public and is not taken for a streamer id", async () => {
    // An auth that turns everybody away: a route behind it would answer 401.
    const requireAuth = vi.fn<MiddlewareHandler>(async (c) => c.json({ error: "sign in" }, 401));
    const res = await router({ social: async () => ({}) }, requireAuth).request("/site-live");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, live: null });
    expect(requireAuth).not.toHaveBeenCalled();
  });

  it("reads the channel from the site's links the host hands over", async () => {
    const social = vi.fn(async () => ({ twitch: "mychannel" }));
    const res = await router({ social }).request("/site-live");
    expect(social).toHaveBeenCalled();
    // The channel is there; the credentials are not (the log says so, not the answer).
    expect(await res.json()).toEqual({ configured: false, live: null });
  });

  it("answers on a host that hands over no site links", async () => {
    const res = await router().request("/site-live");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: false, live: null });
  });
});
