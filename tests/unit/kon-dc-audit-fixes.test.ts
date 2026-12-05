/**
 * Regression tests for the 2026-12 audit of kon-dc: the places where a check was a convention
 * (a spelling, a read-then-write) instead of an invariant.
 *
 *   · privateAddress reads an IPv6 address by value: `::ffff:127.0.0.1` is loopback however it is written;
 *   · brandedKeyOwnsInteraction: a branded application's key speaks only for its own server.
 */
import { describe, expect, it } from "vitest";

import { parseFeed, privateAddress } from "../../kons/kon-dc/dc.http";
import { createDiscordRest, DiscordApiError } from "../../kons/kon-dc/dc.rest";

describe("privateAddress", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "2002:7f00:1::",
    "2002:a9fe:a9fe::1",
    "64:ff9b::7f00:1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "fe80::1",
    "fd00::1",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "not an address",
  ])("refuses %s", (ip) => {
    expect(privateAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "::ffff:8.8.8.8", "::ffff:808:808", "2606:4700:4700::1111", "2002:808:808::1"])("allows %s", (ip) => {
    expect(privateAddress(ip)).toBe(false);
  });
});

describe("feeds", () => {
  it("a hostile feed (a megabyte of unclosed tags) is read in linear time", () => {
    const started = Date.now();
    parseFeed("<item><title>".repeat(80_000));
    parseFeed("<entry>".repeat(150_000));
    parseFeed("<item>" + "<title>x".repeat(100_000));
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("still reads a normal feed", () => {
    const rss = "<rss><channel><item><title>Hello &amp; welcome</title><link>https://example.com/a</link><guid>1</guid></item><ITEM><TITLE>Second</TITLE><link>https://example.com/b</link></ITEM></channel></rss>";
    expect(parseFeed(rss).map((e) => [e.title, e.link])).toEqual([
      ["Hello & welcome", "https://example.com/a"],
      ["Second", "https://example.com/b"],
    ]);
  });
});

describe("Discord errors", () => {
  it("never carry a webhook or interaction token", async () => {
    const rest = createDiscordRest({ botToken: "bot-token", applicationId: "123456789012345678", apiBase: "https://discord.test/api/v10" } as never, (async () => new Response("nope", { status: 404 })) as typeof fetch);
    for (const call of [() => rest.editOriginal("SECRET-interaction-token-1", { content: "x" }), () => rest.executeWebhook("234567890123456789", "SECRET-webhook-token-2", { content: "x" })]) {
      const err = await call().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(DiscordApiError);
      expect(String((err as Error).message) + (err as DiscordApiError).route).not.toMatch(/SECRET/);
    }
  });
});
