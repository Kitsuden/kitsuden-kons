/**
 * kon-dc — search from Discord
 * ============================================================================
 *
 *   /search <query>    the web: five results with their links (a SearXNG instance or Brave's API,
 *                      set by the operator: DISCORD_SEARCH_SEARXNG_URL or BRAVE_SEARCH_API_KEY)
 *   /youtube <query>   YouTube: the first video, which Discord plays inline, and four more
 *                      (YOUTUBE_API_KEY)
 *
 * Safe search is strict unless the server asks for moderate, and a command only answers in a channel
 * when the API has its service: without it, the member is told the server's operator must set it up.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { clip, cooledDown, defineDcModule, messageOf, registerDcModule, type DcModule, type Reply } from "./dc.modules";
import type { SlashCommandPayload } from "./dc.rest";

const SearchConfig = z
  .object({
    web: z.boolean().default(true).meta({ title: "/search (the web)" }),
    youtube: z.boolean().default(true).meta({ title: "/youtube" }),
    safe: z.enum(["strict", "moderate"]).default("strict").meta({ title: "Safe search", description: "strict hides adult results; moderate only blurs some" }),
    cooldownSeconds: z.number().int().min(0).max(3600).default(10).meta({ title: "Cooldown per member (seconds)" }),
    ephemeral: z.boolean().default(false).meta({ title: "Only who searched sees the results" }),
  })
  .strict()
  .refine((c) => c.web || c.youtube, { message: "Turn on /search, /youtube or both" });

/** A slash command with one required text option, `query`. */
const command = (name: string, description: string): SlashCommandPayload => ({
  name,
  description,
  type: 1,
  options: [{ name: "query", description: "What to look for", type: 3, required: true, max_length: 200 }],
});

const ME = (text: string): Reply => ({ content: clip(text), ephemeral: true });

/** Text from a result, safe inside a markdown link: no brackets, no masked links of its own. */
const plain = (text: string, max: number) => clip(text.replace(/[[\]<>]/g, "").replace(/\s+/g, " ").trim(), max);
/** A URL safe inside (…) of a markdown link. */
const href = (url: string) => url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/>/g, "%3E");

export const searchModule = defineDcModule({
  id: "search",
  name: "Search",
  description: "/search looks something up on the web and /youtube finds videos, without leaving Discord.",
  config: SearchConfig,
  intents: 0,
  events: [],
  commands: (config) => [...(config.web ? [command("search", "Search the web")] : []), ...(config.youtube ? [command("youtube", "Search YouTube")] : [])],
  plan: (_target, config) => ({ reply: true, ephemeral: config.ephemeral }),
  async onCommand(invocation, config, rt) {
    if ((invocation.name !== "search" && invocation.name !== "youtube") || !rt.user) return null;
    const query = String(invocation.options.query ?? "").trim().slice(0, 200);
    if (!query) return ME(rt.t("Write what to look for."));
    if (!(await cooledDown(rt.kv, `last:${rt.user.id}`, config.cooldownSeconds))) return ME(rt.t("Wait {n} s between searches.", { n: config.cooldownSeconds }));
    try {
      if (invocation.name === "youtube") {
        if (!rt.web.youtube) return ME(rt.t("YouTube search is not set up on this bot yet (its operator needs a YouTube API key)."));
        const videos = await rt.web.youtube.search(query, config.safe);
        if (!videos.length) return ME(rt.t("Nothing found for {query}.", { query }));
        const [first, ...rest] = videos;
        const more = rest.map((v) => `[${plain(v.title, 90)}](<${href(v.url)}>) · ${plain(v.channel, 40)}`).join("\n");
        // The first link bare, so Discord shows its player; the rest wrapped in <…> so they do not.
        return { content: clip(`${first!.url}${more ? `\n${more}` : ""}`), ephemeral: config.ephemeral };
      }
      if (!rt.web.search) return ME(rt.t("Web search is not set up on this bot yet (its operator needs a search service)."));
      const hits = await rt.web.search(query, config.safe);
      if (!hits.length) return ME(rt.t("Nothing found for {query}.", { query }));
      return {
        embeds: [
          {
            title: clip(query, 256),
            description: clip(hits.map((h) => `**[${plain(h.title, 90)}](${href(h.url)})**\n${plain(h.snippet, 160)}`).join("\n\n"), 4000),
            color: 0x3dc1ea,
          },
        ],
        ephemeral: config.ephemeral,
      };
    } catch (err) {
      rt.logger.warn("Search failed", { command: invocation.name, message: messageOf(err) });
      return ME(rt.t("The search service did not answer. Try again in a moment."));
    }
  },
});

export const SEARCH_MODULES: DcModule[] = [searchModule as DcModule];
for (const m of SEARCH_MODULES) registerDcModule(m);
