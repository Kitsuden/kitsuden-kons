/**
 * `?api=` on an overlay cannot point it at another site
 * ============================================================================
 *
 * The graphics are public pages on the tournament's own domain. With any address allowed, a
 * link to them could show somebody else's scoreboard under that domain. The live channel
 * always was this site's, so another origin never worked for a broadcast either.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

const GRAPHICS = resolve(__dirname, "../../kons/kon-broadcast/graphics");

/** What the file's `API` is worth when the page opens at `href`. */
function apiAt(file: string, href: string): string {
  const source = readFileSync(resolve(GRAPHICS, file), "utf8");
  const head = source.slice(0, source.indexOf("const $ ="));
  return new Function("location", `${head}\nreturn API;`)(new URL(href)) as string;
}

const PAGE = "https://play.example.com/api/kons/kon-broadcast/graphics/x.html";

describe.each(["overlay.js", "overlay-live.js", "standings.js", "top8.js"])("%s", (file) => {
  test.each([
    ["", "/api"],
    ["?api=/v2/api", "/v2/api"],
    ["?api=/v2/api/", "/v2/api"],
    ["?api=https://play.example.com/other", "/other"],
    ["?api=https://evil.example", "/api"],
    ["?api=//evil.example/api", "/api"],
    ["?api=/%5Cevil.example/api", "/api"],
    ["?api=/x/..//evil.example", "/api"],
    ["?api=javascript:alert(1)", "/api"],
    ["?api=http://[", "/api"],
  ])("%s → %s", (query, api) => expect(apiAt(file, PAGE + query)).toBe(api));
});
