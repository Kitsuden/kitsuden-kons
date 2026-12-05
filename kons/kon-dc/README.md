# kon-dc

Discord bots built from declarative blueprints: modules you switch on per server, slash commands,
buttons, selects, modals and live panels over HTTP, other kons as data sources and targets, and the
gateway connection either as a core kon worker inside the API image or as a separate Go process.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| experimental | content | 0.6.0 | `/api/dc` | — |

A bot here is **configuration, not code**. Each server switches on the modules it wants (welcome,
auto role, levels, AI answers, kon announcements) and any number of **blueprints**: commands,
components, modals, live panels and triggers made of fixed steps, written as JSON, validated by one
zod schema, exportable and importable. Nothing an admin, an agent or an imported file writes is ever
run as code, so there is no sandbox to escape.

```
Discord ──signed HTTP (interactions)──▶ Kitsuden API + kon-dc ──REST──▶ Discord
Discord ──gateway WebSocket──▶ kon worker dc:gateway (DISCORD_GATEWAY=worker) ──in process──▶ kon-dc
Discord ──gateway WebSocket──▶ gateway/ (Go) ──HTTP + agent key──▶ kon-dc   (the alternative)
other kons ──events on the core's bus──▶ kon-dc ──REST + the bot's agent key──▶ other kons
```

- **Interactions need no gateway.** Slash commands, autocomplete, buttons, selects and modals are
  POSTed by Discord, signed with Ed25519, to `POST /api/dc/interactions`. A bot made of commands and
  panels runs with the API alone.
- **The gateway is a process of its own**, one of two, never both (two connections deliver every
  event twice): heartbeats, resume, sharding and re-identifying when the needed intents change.
  - `DISCORD_GATEWAY=worker`: the core kon worker `dc:gateway` (`dc.gateway.ts`), started by the
    API image itself. The core keeps one copy across every replica and stops it when the kon is
    switched off; no second image and no agent key. Run the API image a second time with
    `KITSUDEN_WORKERS=only` (and `KITSUDEN_WORKERS=off` on the API) when the bot must survive API
    redeploys; with the default `inline` the API process holds the socket. Needs a Kitsuden core
    with kon workers; an older core ignores it.
  - Unset (the default): the Go worker in `gateway/`, a ~10 MB static binary talking to the API over
    HTTP with an agent key, or no gateway at all for a bot made of commands and panels.
- **Switching a module off removes its traffic.** The worker identifies with the union of the
  intents the switched-on modules need and forwards only the event types they listen to.
- **Other kons are first-class.** A blueprint listens to their events (`broadcast:match:updated`),
  reads their data (a select whose options are kon-broadcast's roster, a panel that shows a set) and
  calls their operations, always with the bot's own agent key and only through their REST faces.
  kon-dc emits its own events (`dc:member:joined`, `dc:command:used`, `dc:component:used`,
  `dc:blueprint:<name>`…) for them and for the core's actions.
- **Bring your own model.** The AI module and the `ai_reply` step run one of the core's agents: its
  model, its key (Anthropic, OpenAI, Gemini…) or a local Ollama. They never get tools: anyone in a
  server can type to the bot.
- **No lock-in.** `GET /api/dc/export` gives the whole bot as one JSON file with no secrets;
  `POST /api/dc/import` loads it into any other installation.

## Install

Inside a Kitsuden project: `kitsuden kon add dc`, then restart the API. In Discord's Developer
Portal create an application with a bot, and set in the API:

| Variable | Where it comes from | Used for |
| --- | --- | --- |
| `DISCORD_APPLICATION_ID` | General Information → Application ID | command sync, deferred answers |
| `DISCORD_PUBLIC_KEY` | General Information → Public Key | verifying interactions |
| `DISCORD_BOT_TOKEN` | Bot → Reset Token | command sync, roles, messages, panels |
| `DISCORD_DISABLED_MODULES` | yours | modules switched off everywhere, comma-separated |
| `DISCORD_KITSUDEN_API_URL` | this API, as the API reaches itself | blueprints that call other kons |
| `DISCORD_KITSUDEN_API_TOKEN` | an agent key you create for the bot | the same; its scopes are the ceiling |

Then set **Interactions Endpoint URL** (General Information) to the URL the panel's *Setup* tab
shows (`https://<your API>/api/dc/interactions`). Discord checks it with a signed PING when you
save. The *Setup* tab also gives the invite link, which asks for view channels, send messages,
embed links, read history and manage roles, never Administrator.

### Docker Compose, with profiles

`deploy/docker-compose.dc.yml` is an overlay for Kitsuden's `docker-compose.yml`. Every Discord
process is behind a profile, so nothing starts unless you ask:

| Profile | Adds |
| --- | --- |
| (none) | the `DISCORD_*` settings in the API: commands, buttons, modals, panels work |
| `dc-gateway` | the Go gateway worker (joins, messages, reactions) |
| `dc-ai-local` | Ollama, for agents that answer with a local model |
| `dc` | both |

```bash
docker compose -f docker-compose.yml -f docker-compose.kons.yml \
  -f ../kitsuden-kons/kons/kon-dc/deploy/docker-compose.dc.yml \
  --profile dc-gateway up -d
```

The worker needs an agent key with only `kon:dc:gateway-config` and `kon:dc:ingest-gateway-events`
(`DISCORD_GATEWAY_AGENT_KEY`), plus `kon:dc:report-gateway-state` for Watchtower to see its shards (without
it the worker logs one warning and stops reporting; the bot keeps working). The bot's own key for other kons is `DISCORD_BOT_AGENT_KEY`.
`deploy/dc.env.example` lists every setting. The worker image is a static binary on `scratch`,
read-only, with no capabilities and a 96 MB memory cap.

**Servers with their own bot (kon-dc-ee).** The Go worker also opens one session per branded bot,
in the same process: it lists them from kon-dc-ee (its `gateway-bots` operation, so its key needs
`kon:dc-ee:gateway-bots` too), identifies each with that server's own intents (`GET
/api/dc/gateway/config?guild=…`) and forwards only that server's events. Every event carries the
application id of the bot that read it, and kon-dc keeps a server's events only from that server's
bot, so a server with both bots in it is served once. Without kon-dc-ee (a 404) or without the scope
(a 401 or 403) the worker stops asking after one log line; `BRANDED_BOTS=off` stops it from asking
at all. Each session shows in its server's Watchtower; a token Discord refuses stops that session
only, and never makes the worker's `/healthz` fail. The API's own worker (`DISCORD_GATEWAY=worker`)
does not open branded sessions.

## Watchtower: is the bot working in a server?

kon-dc records, per server, what failed and why, so an owner's page can say what is wrong and how to fix it:

- **Problems** (`dc_problems`): every failed command, component, event handler, schedule, panel redraw, feed
  or role grant, with Discord's cause (`missing-permissions`, `unknown-channel`, `role-above-bot`…), the
  channel or role, a count and a fix. The next success of the same thing closes it.
- **Health** (`dc_health`): runs that went well or failed, per hour and area, for the 24 h health %.
- **The gateway** (`dc_gateway_workers`): every worker reports its shards, latency to Discord and buffer
  every 30 s (`POST /gateway/state`); live means a report in the last 90 s.
- **Permissions per channel**: what the bot can do in each channel and role the modules use.
- **Feeds**: each feed's state (ok, failing, not configured, waiting), last check and last post.

`GET /guilds/:guildId/watchtower` puts it together: health %, active problems, failed commands in 24 h,
latency, seven tiles (connection, commands, permissions, feeds, schedule, ai, sync) and the open problems,
critical first. `POST /guilds/:guildId/permissions/check` re-runs the permission check ("Check now");
`GET …/problems`, `POST …/problems/:id/resolve`, `GET …/permissions`, `GET …/feeds` and
`GET /gateway/state` give each part alone.

## What it adds

| Table | Holds |
| --- | --- |
| `dc_guilds` | servers the bot is or was in |
| `dc_blueprints` | blueprint definitions (draft or published) |
| `dc_guild_modules` | which module is on in which server, and its settings |
| `dc_kv` | per-server state of each module (counters, cooldowns, the booth's set) |
| `dc_panels` | live panels: messages the bot posted and keeps redrawing |
| `dc_wallets` | balances per server, member and currency (`coins`, `xp`, any other), shared by every module |
| `dc_inventory` | items per server and member |
| `dc_list_members` | lists of members (giveaway entries, raffles, birthdays by date) |
| `dc_schedules` | work for later (`later` steps, giveaway ends) and recurring schedules |
| `dc_profiles` | what follows a member across every server: bio, colour, reputation, badges, the global daily |
| `dc_global_wallets` | global balances (credits, global XP) |
| `dc_items` | the item catalog: a server's items, or global ones (badges, backgrounds); kinds include `furniture` for homes |
| `dc_global_inventory` | global items members own |
| `dc_voice_sessions` | who is in which voice channel, since when (voice XP, temporary rooms) |
| `dc_activity` | messages and voice minutes per member and day (never text) |
| `dc_characters` | characters members speak through (webhook proxies) |
| `dc_message_cache` | recent message text for logs: opt-in per server, erased when it expires |
| `dc_guild_plans` | each server's plan (free or premium, until when, where it came from) |
| `dc_problems` | Watchtower: what failed in each server, with its cause, count and fix; closed when it works again |
| `dc_health` | Watchtower: runs that went well or failed, per server, hour and area |
| `dc_gateway_workers` | Watchtower: each gateway worker's last report (shards, latency, buffer) |

Built-in modules, each switched on per server with its own settings:

| Module | Does | Needs from Discord |
| --- | --- | --- |
| `welcome` | greets who joins (and by DM), with an optional image card (avatar, name, member number; a gallery background, colours, panel opacity, avatar shape, a title and subtitle with `{user}`, `{server}`, `{count}`; on Plus and Pro, the staff's own picture with `/welcome-image` or from the admin's welcome settings); says goodbye to who leaves | Server Members intent |
| `autorole` | gives roles to everyone who joins, at once or N minutes later, or once they accept the server's rules screening | Server Members intent |
| `ai` | `/ask` answered by a core agent (never with tools) | — |
| `announcements` | "when `<kon>:<event>` happens, post this in that channel" | — |
| `economy` | coins: `/daily` with streaks, `/work`, `/pay`, `/shop` with a select, `/buy`, `/inventory`, `/leaderboard`, `/economy` for the staff | — |
| `leveling` | XP for messages, reactions and voice minutes, level-up messages, role rewards, coins per level, multipliers by role and channel, global XP, `/rank` (members pick card colours with `/rank-style`, and a gallery background, panel opacity and avatar shape with `/rank-theme`; on Plus and Pro their own picture; the server sets the default look) and `/levels` (all time, this week, this month, with a winners post) as image cards, `/xp` and `/xp-reset` for the staff, `/levels-import` from MEE6, XP reset when a member leaves (optional) | Guild Messages, Voice States; Guild Message Reactions for reaction XP; Server Members for the reset |
| `profile` | `/profile` card across servers, `/rep`, `/credits` (global daily, balance, top) | — |
| `items` | the catalog's store, `/items buy use equip gift sell trade` (trades with Accept/Decline) | — |
| `giveaways` | `/giveaway start end reroll`: an Enter button with a live count, fair winners, coins; entry requirements (a role, account age, messages in N days, roles that may not enter) | — |
| `role-menus` | panels of buttons or a select that give and take roles; `/rolemenu post` | — |
| `reaction-roles` | a reaction gives a role; modes per binding: normal, verify, drop, reversed, unique (one role of the message; other reactions come off), limit (at most N), temporary (N minutes), binding (the first choice on the message is final: unreact keeps the role, other reactions come off) | Guild Message Reactions; Manage Messages to take reactions off |
| `reminders` | `/remind` by DM or in the channel | — |
| `scheduled-messages` | messages every N minutes or at a time of day | — |
| `birthdays` | `/birthday`: a greeting, a role for the day, coins | — |
| `suggestions` | `/suggest`: a card with votes and a thread; `/suggestion approve deny consider implemented` for the staff, with a reason and an optional DM | — |
| `polls` | `/poll`: Discord's own polls | — |
| `stats` | `/stats`, `/top` by day, week, month or all time; a weekly ranking with prizes and a champion role | Guild Messages, Voice States |
| `temp-voice` | join a hub, get your own voice room; `/voice rename limit lock` | Voice States |
| `feeds` | RSS, YouTube (a channel id or link), Reddit (`r/name`), Bluesky (`@handle`), Steam game news (an app id or store link), TikTok, X and Instagram posts (through an RSSHub bridge), and Twitch and Kick going live | — (Twitch and Kick keys, and the bridge, in the API) |
| `stat-channels` | channels renamed to live numbers: members, humans, bots, online, boosts, members of a role, YouTube subscribers, Bluesky followers; `{{count}}` in your own name; every 10 minutes at most (Discord allows two renames per 10 minutes) | Server Members for humans, bots and role counts; the bot needs Manage Channels |
| `search` | `/search` (the web, five links) and `/youtube` (the first video plays inline); strict safe search unless the server picks moderate | — (a search service and a YouTube key in the API) |
| `ai-characters` | characters with a name, an avatar and a personality that answer in their channels through a webhook, when named or to every message; a core agent with no tools, a cooldown and an hourly cap; never answer bots | Message Content (privileged); the bot needs Manage Webhooks |
| `moderation` | `/warn` (with points) `/warnings /clearwarnings /timeout /untimeout /kick /ban` (also temporary) `/softban /unban /massban /purge` (member, bots, links, text, files) `/slowmode /lock /unlock /note /note-delete /case`, cases with evidence, a log channel, moderator roles, warnings that expire, automatic steps at N points | — |
| `automod` | Discord's own AutoMod rules from settings (words, Discord's word lists, invites, links, mention spam, spam) | — |
| `security` | anti-nuke from the live audit log, a join gate, raid mode, image captcha, `/lockdown`, alerts on dangerous permissions (and undoing them) and on vanity URL changes | Guild Moderation, Server Members |
| `logs` | joins, leaves, bans, unbans, edits and deletions, bulk deletes, roles, channels, nicknames, timeouts, and optionally voice | Guild Messages, Guild Moderation; Message Content only if text is kept; Voice States only with voice logs |
| `tickets` | a panel that opens a private thread per member, closed with a button; on close a `.txt` transcript in a log channel and, optionally, by DM to the member | Message Content switched on in the Developer Portal, for the transcript's text |
| `invites` | which invite each new member used: `/invites count [member]` (joined, left, fake), `/invites leaderboard`, a join message with `{{inviter.mention}}` and `{{inviter.count}}`, coins or a role at N invites | Server Members, Guild Invites; the bot needs Manage Server |
| `sticky-roles` | a member's roles saved when they leave and given back when they rejoin; roles left out, or "keep only these" | Server Members |
| `temp-roles` | `/temprole add <member> <role> <duration>`, `remove`, `list`: the role goes away by itself, even after a restart | — |
| `voice-roles` | a role while a member is in a voice channel: one per channel, one for any, channels left out | Voice States |
| `characters` | speak as a character with its own name and avatar (`k:text`), like Tupperbox | Message Content (privileged) |
| `sticky` | a message kept at the bottom of a channel | Guild Messages |
| `auto-purge` | channels cleared on a schedule, pins kept | — |
| `member-page` | a web page for the server: rankings, the store, each member's stats, a Discord login | — |
| `starboard` | a message that reaches N reactions of an emoji is reposted to a starboard channel with a live count (self-stars, ignored channels and age-restricted channels as settings) | Guild Message Reactions |
| `tags` | `/tag <name>` posts a saved text; `/tags create edit delete` for the staff (a form), `/tags list info` for everyone; names autocomplete | — |
| `embeds` | `/embed post` opens a form and posts an embed; `/embed edit <message link>` changes one the bot posted; staff only | — |
| `autoresponder` | rules: exact, contains, starts with, a whole word (`*` for anything) or an RE2 regular expression (case-insensitive, no lookarounds or backreferences); a text (with placeholders) or a reaction; channels, roles, a cooldown, delete the trigger | Guild Messages, Message Content (privileged) |
| `afk` | `/afk [reason]`: who mentions you is told since when; your next message ends it; an optional welcome back and `[AFK]` nickname | Guild Messages |
| `highlights` | `/highlight add remove list`: a DM when a word is said in a channel you can see (up to 10 words, a cooldown) | Guild Messages, Message Content (privileged) |
| `games` | `/coinflip /dice /rps /blackjack /slots`, for fun or for coins: min and max bet, a house edge on winnings, cooldowns, crypto randomness; rps against a member with buttons, blackjack with Hit/Stand | — |
| `pets` | `/pet adopt feed play walk status rename release capsule prestige`: a pet whose fullness, happiness and energy fall with time; feeding costs coins or a catalog food item; pet XP and levels; capsules hatch a random species; prestige trades level for a star and an XP bonus | — |
| `housing` | `/house view place remove unlock`: rooms bought with coins, furnished with `furniture` items from the inventory | — |
| `achievements` | goals on messages, voice minutes, level, coins, daily streak or pet level; unlocked once with coins, a role or an item, announced in a channel or by DM; `/achievements` | Guild Messages, Voice States |
| `counting` | a counting channel: the next number, never twice in a row, ✅/❌, a wrong number resets (or warns); `/counting stats` with the record | Guild Messages, Message Content (privileged) |
| `text-filters` | Capitals, emoji spam, repeated text, zalgo, line spam, scam links, blocked sites; strikes → timeout; log and drama channel. Each filter can set its own exempt roles and channels, only-in channels, action (delete, delete and warn, delete and time out, strike only) and strike count | Message Content (privileged) |
| `channel-rules` | Media-only channels, auto-delete after N seconds (all messages, or those with links, invites, files, images, text only, some words or an RE2 pattern; from bots or humans), honeypot channel | Message Content only with media-only channels |
| `nicknames` | Dehoist and sanitize names on join/change; `/dehoist` sweep | Server Members (privileged) |
| `info` | /whois, /serverinfo, /avatar, /roleinfo, /channelinfo, "User info" menu | none (Server Members only with `trackBoosts`) |
| `snipe` | /snipe, /editsnipe (opt-in, keeps text `keepMinutes`) | Message Content |
| `reports` | /report, "Report message" menu, staff buttons | none |
| `channel-tools` | /clone, /stealemoji (staff); /timer and /timer-cancel (everyone, at most 10 timers per server) | none |
| `command-permissions` | per command (a module's or a blueprint's): roles and channels allowed or denied, an optional refusal message. It only restricts: a module's own checks still apply, and Administrators and the server owner are never blocked. Buttons and menus are not covered | none |
| `events` | `/event create` (a form) posts a sign-up card: ✅ Going, ❔ Maybe, ❌ Not going, a capacity with a waitlist, an attendee role, reminders, repeating events; `/event list`, `edit`, `cancel`, `ics`; `/events-feed`, a calendar feed to subscribe to | — |
| `fishing` | /fish cast, bag, sell, rod: catches from junk to legendary, better rods for coins | — |
| `quests` | /quests show, claim: 3 daily quests per member (messages, voice, fish, reputation) for coins and XP | Guild Messages, Voice States |
| `mail` | /mail send, inbox, claim, return: item mail that expires back to the sender | — |
| `boosts` | thanks who boosts: a message, a role and coins, once per boost | Server Members |
| `ranks` | `/ranks list join leave`: roles members take themselves, one at a time when exclusive | — |
| `role-tools` | `/roleall add remove status cancel`: a role given to or taken from many members in batches, with progress | Server Members |

Message Content is a privileged intent: switch it on in the Developer Portal (Bot → Message Content
Intent) before turning on `autoresponder`, `highlights` or `counting`, or the gateway refuses to connect. `afk`
does not need it (Discord sends who a message pings without it). `starboard` reads the starred
message through the REST API: without the intent switched on for the application, Discord gives an
empty text for other members' messages and the post shows the author, the image and the link only.
These modules keep their state in `dc_kv` and `dc_list_members`: no new table.

The invite tracker keeps each member's net invites (joined − left; fake accounts never count) in
the shared economy as the currency `invites`, so a blueprint (`wallet_get` with `currency:
invites`), the member page and `GET /guilds/:guildId/economy?currency=invites` read the same
figure. Its copy of the server's invites and its counters live in `dc_kv`; nothing new is stored.

The bot answers in each member's Discord language (English, Spanish and Portuguese for now), and
in the server's for what it says by itself; slash commands carry Discord's localized descriptions.
Blueprints and module settings are written by the staff in their own language.

Counting is the only fun module that reads message text: switching it on makes the gateway ask for
the privileged Message Content intent (turn on "Message Content Intent" in the Developer Portal,
Bot tab). It keeps only the count, never the text. Games, pets and housing pay and charge in the
Economy's `coins`; a pet's XP is the `pet-xp` balance, which Achievements reads for pet levels.
Achievements are checked when a member writes or leaves voice, and on `/achievements`.

**Moderation.** Every action is a numbered case:
- `/case view n` shows a case. `/case reason n text` changes its reason, and the change is logged.
- Warn, timeout, kick, ban and softban take an optional file as evidence.
- `/ban duration` lifts itself, even after a restart.
- `/massban` bans up to 50 ids after a confirmation.
- `/lock` and `/unlock` close one channel and put back exactly what it had.
- `/note` keeps private staff notes. `/note-delete` removes one by its number in `/note list`, or all of them with `all:True`; the log channel records who did it.
- With *Moderator role ids*, those roles use the commands without the Discord permission, but never on someone ranked above them.
- With *Warnings expire after*, old warnings stop counting.

**AutoMod.** *Discord's word lists* turns on Discord's profanity, sexual-content and slur lists as one rule. Discord allows only one such rule per server.

**Logs.** These come from the audit log: role changes; channels and roles created, edited or deleted; nicknames, timeouts, unbans and bulk deletes. Each entry says who did it and shows old → new. Voice joins, moves and leaves are opt-in.

**Text filters.** kon-dc's own filters, on top of Discord's AutoMod. Each filter has a switch and a threshold.
- Scam links: look-alikes of Discord, Steam and Nitro.
- `blockedDomains` and `allowedDomains` match a domain and its subdomains.
- A hit deletes the message, can DM the member, counts a strike (N strikes in a window gives a timeout) and is logged.
- With `dramaChannelId`, each hit gets Timeout / Kick / Ban / Dismiss buttons that only staff who outrank the member can use.
- Only a hash of the message is kept.

**Channel rules.**
- Media-only channels delete text-only messages.
- `autoDelete` removes every message after 5 s to 24 h, in 5-second slots.
- A honeypot channel softbans, bans, kicks or times out any non-staff member who writes there.

**Nicknames.**
- Strips hoisting characters, zalgo and invisible characters.
- Turns fancy or fullwidth letters into plain ones.
- `/dehoist` sweeps the member list in chunks.

**Security additions.**
- `watchDangerousPerms` alerts when a role gets dangerous permissions, or when such a role is given to a member.
- With `revertDangerousPerms`, an untrusted member's change is undone.
- `watchVanity` alerts when the vanity URL changes. The bot cannot set it back.

**Info.** Facts as embeds for everyone, private by default.

**Snipe.** Shows a channel's last deleted message and last edit for `keepMinutes` (1-60), then erases them. Staff only by default.

**Reports.** Members report a member (/report) or a message (right click → Report message). Reports reach `channelId` with Resolve, Dismiss, Timeout 1h and Delete buttons for staff. A cooldown applies per reporter.

**Channel tools.**
- `/clone` copies a channel's type, category, permissions and slowmode.
- `/stealemoji` adds another server's emoji (Manage Expressions).

**Events.** `/event create` opens a form: title, description, start as `YYYY-MM-DD HH:mm` in the module's `timeZone`, minutes and capacity. Its options pick:
- the channel;
- a role to mention;
- a repetition: daily, weekly, every two weeks or monthly;
- a role that Going members hold until the event ends.

The card updates live. When Going is full, a ✅ joins the waitlist. Whoever leaves frees the place for the first one waiting, who gets a DM. Reminders go by DM `remindMinutesBefore` the start, or as one message in the channel. When a repeating event ends, a new card is posted for the next one, with the answers cleared.

Staff can `/event edit` and `/event cancel`: members with Manage Events, `creatorRoleIds` or the event's creator. Anyone can get `/event ics`, a calendar file for Google Calendar or Outlook. `/events-feed` (Manage Server) shows a calendar feed address that stays up to date: in Google Calendar use Other calendars → + → From URL. `regenerate:True` replaces its key and the old address stops working. At most 25 events per server.

Note: a role mention is shown but does not ping, because bot messages ping users only (allowed_mentions). Channel reminders ping the Going members instead.

**Fishing.** `/fish cast` draws from 18 fish in six rarities, with a cooldown and rarity weights you can change. Better rods shift the odds. A fish goes to the shared inventory when the catalog has an item `fish-<id>`; otherwise the module counts it itself. Emits `dc:fishing:caught`.

**Daily quests.** Every member gets `perDay` quests each UTC day. `/quests show` shows progress bars. `/quests claim` pays each finished quest once, plus a bonus when all are done.

**Mail.** `/mail send` takes a tradeable item from the sender and holds it in the recipient's mailbox. The recipient claims it with `/mail claim`. The sender can take unclaimed mail back with `/mail return`, and after `expireDays` the item goes back to the sender by itself.

**Pets: capsules and prestige.**
- `/pet capsule` hatches a random species for the capsule item or `capsuleCost` coins. It is for members without a pet.
- `/pet prestige` at `prestigeLevel` puts the pet back at level 1 in exchange for a star, `prestigeCoins`, and +`prestigeXpPercent`% XP per star for good.

**Community.**
- `autorole` with *Wait for the rules screening* gives the roles when Discord says the member accepted the rules (Membership Screening), once.
- `reaction-roles` in unique mode takes the member's other roles of that message and their other reactions; in limit mode a refused reaction is taken off.
- `boosts` keeps each member's boost date, so only the change from not boosting to boosting is thanked.
- `ranks` are self-assigned roles; `role-tools` gives or takes a role for the whole server about 200 members per run, so a restart forgets nothing.

**Leveling.**
- Reactions can give XP (`reactionXp`, to the one who reacts or the author), with a cooldown; channels can multiply XP.
- `/levels period:week` and `month` rank this week's and this month's XP. With `periodWinnersChannelId`, the winners are posted when a week or a month ends.
- `/rank` keeps its shape (`/rank [member]`). Members pick their card's colours with `/rank-style`, unless `memberStyles` is off.
- `/xp-reset` takes every member's XP back to 0 after a confirmation, in batches. Level roles stay.

**Giveaways and suggestions.** A giveaway's requirements are fixed when it starts; Enter explains what is missing. Staff verdicts on suggestions recolour the card, add the reason and can DM the author.

Image cards (rank, wallet, leaderboard, profile, captcha, a generic stat card) are drawn as SVG and
turned into PNG with `sharp`, which the API already ships. The API's image needs a font: Debian
has DejaVu; on Alpine add `font-dejavu`. Without `sharp` the modules answer with embeds.

### The builder

Everything Discord's interactions offer, as data (`GET /api/dc/blueprints/schema` is the full
format):

| Part | What it is |
| --- | --- |
| `commands` | slash commands with options, `choices`, `autocomplete` (a fixed list, or another kon's list), min/max, `subcommands`, an `access` role gate |
| components | rows of buttons (`primary`, `secondary`, `success`, `danger`, links), selects (fixed options, another kon's list, or a list an earlier step got) and user/role/channel selects; each with its own steps and role gate |
| `modals` | up to 5 text fields, prefilled from templates; their steps read `{{input.<id>}}` |
| `panels` | live messages: data read from other kons, embeds and components; redrawn on the kon events they name, and after their own buttons |
| `triggers` | `member_join`, `message`, `reaction_add`, and `kon_event` (another kon's event, with `{{event.*}}`), each with an optional `where` |

Steps, grouped as the editor shows them (`GET /api/dc/blueprints/steps` gives each one with an
example and a form schema):

- **Messages**: `reply`, `update_message`, `send_message`, `dm`, `open_modal` (the first whose
  `if` holds), `poll`.
- **Discord**: `add_role`, `remove_role`, `toggle_role` (with `{{value}}` for role menus),
  `timeout`, `kick`, `ban`, `set_nickname`, `delete_message`, `pin_message`, `react`,
  `create_thread`, `close_thread`, `slowmode`.
- **Rewards**: `wallet_add`, `wallet_take` (all or nothing), `wallet_get`, `leaderboard`,
  `item_add`, `item_take`, `item_get`, `item_random` (a drop by rarity), `item_transfer`,
  `item_use`, `list_join`, `list_pick`, `list_count`, `list_clear`, `card` (an image: rank,
  wallet, leaderboard, stat), `activity_get`, `activity_top`. With `global: true` the wallet steps
  use the balance shared by every server.
- **Flow and data**: `stop`, `cooldown`, `set_var`, `random` (numbers or a weighted loot table),
  `math` (arithmetic, never code), `later` (steps that run in N minutes), `kv_set`,
  `kv_increment`.
- **Kons and AI**: `kon_call`, `emit_event`, `post_panel`, `refresh_panels`, `ai_reply`.

Any step can carry an `if` (`eq`, `neq`, `contains`, `starts_with`, `ends_with`, `gt`, `gte`, `lt`,
`lte`, `empty`, `not_empty`, `in`, `not_in`). Triggers: `member_join`, `member_leave`, `message`,
`reaction_add`, `reaction_remove`, `voice_join`, `voice_leave`, `item_used`, `role_add`,
`role_remove`, `kon_event` and `schedule` (every N minutes, or at a time of day on some weekdays, in
a time zone). A `message` trigger may match `match.regex`, an RE2 regular expression (linear time,
case-insensitive, at most 200 characters, no lookarounds or backreferences). `role_add` and `role_remove` fire when anyone (a moderator, another bot, this one)
gives or takes a role, optionally only `match.roleId`; they run as the member whose role changed,
with `{{role}}` (the role's id) and `{{by}}` (who changed it), read from the audit log: the bot
needs View Audit Log, and a member runs them at most 10 times a minute, so two rules that give each
other's roles cannot loop for ever. Commands can be
slash commands or context menus (right click on a member or a message), gated by roles or by
Discord permissions.

Text takes placeholders (`{{user.mention}}`, `{{option.<name>}}`, `{{value}}`, `{{input.<id>}}`,
`{{kv.<key>}}` (`$user` in the key is the member), `{{var.<name>}}`, `{{call.<saveAs>.<path>}}`,
`{{data.<name>.<path>}}`, `{{event.<path>}}`, `{{target.*}}`, `{{now.unix}}`…) and filters
(`{{x|upper}}`, `{{x|number}}`, `{{x|default:none}}`, `{{x|plural:coin,coins}}`, `{{x|time:R}}`,
`{{x|bar:500}}`…). In a JSON body, a value that is exactly one placeholder keeps its type, and a
missing or blank one is left out: a blank modal field means "leave it as it is".

```json
{
  "commands": [{
    "name": "cookie", "description": "Give a cookie",
    "options": [{ "name": "to", "description": "Who", "type": "user", "required": true }],
    "steps": [
      { "do": "kv_increment", "key": "cookies", "by": 1 },
      { "do": "reply", "content": "{{user.name}} gave a cookie to <@{{option.to}}> ({{kv.cookies}} so far)" }
    ]
  }],
  "triggers": [{
    "on": "kon_event", "event": "blog:post:published",
    "steps": [{ "do": "send_message", "channelId": "123456789012345678", "content": "New post: {{event.title}}" }]
  }]
}
```

### Templates

`GET /api/dc/templates` lists ready-made blueprints; installing one creates a draft you edit like
any other:

- **broadcast-booth**: the operator's booth for kon-broadcast, for any game. `/booth` commands
  (set, panel, event, player, score, point, chars, swap, versus, ko, casters, caster, reset, startgg,
  status), and a live panel with score buttons, screen toggles, an edit form, a round select and
  character selects fed by the kon's roster. It redraws on `broadcast:match:updated`. It needs the
  bot's key to have the kon-broadcast scopes the template lists, and an operator role is advised.
- **feedback-form**: `/feedback` opens a form; answers arrive in a staff channel.
- **loot-box**: `/lootbox` (or a panel button) spends coins on weighted drops into the inventory.
- **quiz**: `/quiz ask`; the first right answer (in a form) wins coins and XP.

"Describe a bot" (`POST /api/dc/blueprints/generate`) asks a core agent to write a blueprint from a
description; the server checks it and asks once more with the problems. With `base` (a definition)
the agent edits that blueprint as asked and answers with the whole new one, so an editor can show
what changed. Nothing is saved until you save it in the editor.

The server assistant (`POST /api/dc/guilds/:guildId/assistant`) takes what a server needs in the
person's words (`#channel` and `@role` included) and answers with a reply, the questions it needs
answered first (a channel, a role, text or a choice), and proposed changes: modules to switch on or
off with their settings, and custom commands to draft. Every module change comes back checked
against that module's settings, with its settings before and after; nothing is saved. A panel shows
the proposal, the person approves each change, and the panel applies it through the ordinary
routes. Both calls use `agentId`, or `DISCORD_BUILDER_AGENT_ID` when it is left out.

`GET /api/dc/guilds/:guildId/channels` and `GET /api/dc/guilds/:guildId/roles` list a server's channels (in Discord's order,
each category followed by its channels) and roles (highest first, without @everyone) for a panel's
pickers. They read Discord with the bot token, keep the answer for a minute (`?fresh=1` asks again)
and answer 409 without `DISCORD_BOT_TOKEN`.

### Shared types

The kon's entry exports what other code needs, so nothing is declared twice:

- the Drizzle tables and their row types (`dcBlueprints`, `DcBlueprint`, `dcPanels`…);
- the zod schemas (`BlueprintDefinition`, `KonSource`, `DcExport`, `GatewayConfig`…) and the
  event names (`DC_EVENTS`);
- the module SDK (`defineDcModule`, `registerDcModule`, and the runtime with `kitsuden`,
  `panels`, `emit`): another kon adds a module by depending on this one and registering it;
- the templates (`TEMPLATES`, `BOOTH_SCOPES`).

The gateway wire format is also committed as JSON Schema in `gateway/contract/` and served at
`GET /api/dc/contract`; a test fails if the zod schemas, that JSON Schema and the Go structs
drift apart.

### Admin view

`admin-src/` (Svelte 5 + tallao, built to `admin/bot.js` as `<dc-bot-admin>`) is configuration and
oversight: *Setup* (what is configured, the endpoint URL, the invite link, activity), *Servers*
(modules on/off with their settings as forms drawn from each module's schema, lists of ids as
TagInputs, the slash commands and the sync, the live panels), *Blueprints* (a visual editor: the
definition as a TreeView outline, each part edited and checked against the server's schema as you
apply it, the parts with problems marked, messages and panels previewed as Discord draws them;
the whole JSON one tab away; publishing; templates installed through a form) and *Export /
import*. Rebuild with `pnpm build:admin kon-dc`; check with `pnpm check:admin`.

## Limits

- Experimental (0.5.0). The suite runs against a fake Discord and a fake agent engine; nothing in
  it talks to the real Discord API, and the Go worker's tests run only with `go test`.
- One bot per installation: one application and one `DISCORD_BOT_TOKEN`. A different bot per
  server needs an extension (`botFor`). Without the token, command sync answers 409.
- Joins, messages and reactions need a gateway: `DISCORD_GATEWAY=worker` in the API, or the Go
  worker in `gateway/`, never both (every event would arrive twice). With neither, which is the
  default, only commands, components, modals and panels work.
- Gateway and kon events wait in an in-process queue of 1,000, run 4 at a time. A full queue drops
  them, and a module that reacts to kon events more than 30 times in 10 seconds in one server is
  skipped.
- English, Spanish and Portuguese only; any other Discord locale gets English.
- AI answers never get tools. There is no music or audio: the voice module only makes temporary
  rooms.

## HTTP API

Lists answer `{ docs }`. Those that grow with use page: `GET /guilds`, `GET /items` and `GET /blueprints`
take an optional `limit` (1-500) and `offset` (without `limit` they answer every row, as before), and
`GET /guilds/:guildId/schedules` takes `limit` (1-500, default 500) and `offset`; all four add `hasMore`.
Modules, templates, a server's modules, commands and panels are bounded and come whole.

| Route | Who |
| --- | --- |
| `GET /api/dc/status` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/modules` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds` | admin, editor, or an agent with this kon's scope |
| `PUT /api/dc/guilds/:guildId` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/modules` | admin, editor, or an agent with this kon's scope |
| `PUT /api/dc/guilds/:guildId/modules/:moduleId` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/cards/welcome-picture` | admin, editor, or an agent with this kon's scope |
| `PUT /api/dc/guilds/:guildId/cards/welcome-picture` | admin, editor, or an agent with this kon's scope (multipart `file`: PNG, JPEG or WebP, 1 MB; Plus and Pro) |
| `DELETE /api/dc/guilds/:guildId/cards/welcome-picture` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/commands` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/channels` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/roles` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/emojis` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/guilds/:guildId/emojis` | admin, editor, or an agent with this kon's scope (a PNG, JPEG, GIF or WebP data URI up to 256 KB, or another emoji's id to copy) |
| `DELETE /api/dc/guilds/:guildId/emojis/:emojiId` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/guilds/:guildId/assistant` | admin, editor, or an agent with this kon's scope (runs a core agent, with no tools; saves nothing) |
| `POST /api/dc/guilds/:guildId/commands/sync` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/panels` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/guilds/:guildId/panels` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/guilds/:guildId/panels/refresh` | admin, editor, or an agent with this kon's scope |
| `DELETE /api/dc/guilds/:guildId/panels/:messageId` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/blueprints` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/blueprints` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/blueprints/validate` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/blueprints/generate` | admin, editor, or an agent with this kon's scope (runs a core agent, with no tools) |
| `GET /api/dc/blueprints/:id` | admin, editor, or an agent with this kon's scope |
| `PATCH /api/dc/blueprints/:id` | admin, editor, or an agent with this kon's scope |
| `DELETE /api/dc/blueprints/:id` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/templates` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/templates/:templateId/install` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/export` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/import` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/blueprints/schema` | anyone (the format, no data) |
| `GET /api/dc/blueprints/steps` | anyone (the step catalog, no data) |
| `GET /api/dc/items` | admin, editor, or an agent with this kon's scope |
| `PUT /api/dc/items` | admin, editor, or an agent with this kon's scope |
| `DELETE /api/dc/items/:id` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/overview` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/economy` | admin, editor, or an agent with this kon's scope |
| `PUT /api/dc/guilds/:guildId/economy/:userId` | admin, editor, or an agent with this kon's scope |
| `POST /api/dc/guilds/:guildId/import/levels` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/members/:userId` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/activity` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/schedules` | admin, editor, or an agent with this kon's scope |
| `DELETE /api/dc/guilds/:guildId/schedules/:id` | admin, editor, or an agent with this kon's scope |
| `GET /api/dc/guilds/:guildId/plan` | admin, editor, or an agent with this kon's scope |
| `PUT /api/dc/guilds/:guildId/plan` | admin, editor, or an agent with this kon's scope (a shop kon, with its key and this scope) |
| `GET /api/dc/member/page/:guildId` | anyone, while the server's member-page module is on |
| `GET /api/dc/member/page.js` | anyone (the page's script, no data) |
| `GET /api/dc/member/login` | anyone (to Discord's login, scope `identify`) |
| `GET /api/dc/member/callback` | anyone with the state their browser got (back from Discord) |
| `POST /api/dc/member/logout` | anyone |
| `GET /api/dc/member/guilds/:guildId` | anyone, while the server's member-page module is on; "me" with a member session |
| `POST /api/dc/member/guilds/:guildId/buy` | a member session, in that server; JSON only |
| `GET /api/dc/contract` | anyone (the wire format, no data) |
| `POST /api/dc/interactions` | Discord only: the Ed25519 signature is checked |
| `GET /api/dc/guilds/:guildId/events.ics` | anyone with the server's feed key (`?key=`), while the events module is on |
| `GET /api/dc/gateway/config` | the gateway worker's key, or an admin |
| `POST /api/dc/gateway/events` | the gateway worker's key, or an admin |

## Moving from another bot

Everything above is free, with no premium tier for the modules other bots charge for. To bring a
server's levels with it:

| From | How |
| --- | --- |
| MEE6 | `/levels-import source:MEE6` in Discord (the server's owner or Manage Server). It reads MEE6's leaderboard, page by page, up to 10,000 members. The leaderboard must be public (MEE6's dashboard → Leaderboard). |
| Arcane, Amari, Lurkr, Tatsu, any other | Take the leaderboard as a file (the bot's own export where it has one, or a CSV made from its leaderboard page) and send it as rows to `POST /api/dc/guilds/:guildId/import/levels`. These bots publish no API kon-dc could read for you. |

`POST /api/dc/guilds/:guildId/import/levels` takes `{ "rows": [{ "userId": "…", "xp": 1200 }],
"keep": "xp", "overwrite": false, "source": "arcane" }`: up to 50,000 rows, each with `xp` or
`level`. `keep: "xp"` keeps the XP (the level then follows this bot's curve, 100 × level², which
differs from MEE6's and Arcane's); `keep: "level"` keeps each member's level instead. By default a
member keeps the higher of their XP here and the imported one; `overwrite: true` replaces it.
Level reward roles are given the next time a member earns XP.

**MEE6's endpoint is not an official API.** It is what MEE6's own leaderboard page reads
(`https://mee6.xyz/api/plugins/levels/leaderboard/<guildId>`), it answers only for public
leaderboards, and MEE6 may change or block it at any time; the route above is the stable way. It is
fetched through `dc.http.ts` like feeds (https, no private addresses, 8 s and 1 MB a page).

Other parts move by settings, not by import: role menus, reaction roles, welcome messages,
auto roles, temporary roles, sticky roles and the invite tracker are set up per server in the
panel. Invite counts start when `invites` is switched on: Discord keeps no history of who used
which invite.

## Who can do what

`dc.policy.ts` decides. The team (admin, editor) reads and changes servers, modules, blueprints and
panels; an agent needs `dc:*`, `kon:dc:*` or the operation's fine scope. Nothing is public except
the two schemas and a server's calendar feed (only with its 256-bit key). Discord is authenticated by its signature, and the gateway worker by an agent key
that holds only the two gateway scopes: it cannot read or change the configuration. Row security on
all five tables admits the team only; interactions and the worker write as the system after the
route has authorized them.

Inside a Discord server, who may run a command, press a button or submit a modal is the
blueprint's `access.roles`. What any of that may do in OTHER kons is bounded by the scopes of the
bot's agent key (`DISCORD_KITSUDEN_API_TOKEN`), whatever a blueprint says; an operation that needs a
human's approval answers the member "waiting for approval" and is not retried. A blueprint cannot
call the bot's own Discord endpoints, cannot listen to blueprint events (loops), and a module that
reacts to kon events more than 30 times in 10 seconds in one server is skipped.

## Configuration

The `DISCORD_*` variables above, read on every use, and:

| Variable | For |
| --- | --- |
| `DISCORD_GATEWAY` | `worker` runs the gateway as the core kon worker `dc:gateway`; anything else leaves it to `gateway/` (Go) or to nobody. Read at startup |
| `DISCORD_SHARD_COUNT`, `DISCORD_SHARD_IDS` | for the worker, as for the Go one: shard count (0 = Discord's recommendation) and which shards this process runs (empty = all) |
| `DISCORD_CARD_IMAGE_HOSTS` | extra https hosts card images (item backgrounds) may come from; Discord's CDN always may |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | the `feeds` module's Twitch live checks |
| `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET` | the `feeds` module's Kick live checks (an app at kick.com, client credentials) |
| `DISCORD_FEEDS_BRIDGE_URL` | an RSSHub instance (`http://rsshub:1200`) for TikTok, X and Instagram feeds; X needs `TWITTER_AUTH_TOKEN` on that instance. Without it those feeds stay quiet and the log says why |
| `DISCORD_SEARCH_SEARXNG_URL` or `BRAVE_SEARCH_API_KEY` | `/search`: a SearXNG instance with the JSON format on, or Brave's Search API (SearXNG wins when both are set) |
| `YOUTUBE_API_KEY` | `/youtube` and the YouTube subscriber counter (YouTube Data API v3) |
| `DISCORD_CLIENT_SECRET`, `DISCORD_OAUTH_REDIRECT_URL`, `DISCORD_MEMBER_SECRET` | the member page's Discord login: the app's secret, this API's `/api/dc/member/callback` (also in the Developer Portal), and 32+ random characters that sign sessions |
| `DISCORD_PREMIUM_MODULES` | modules only premium servers can switch on (comma-separated ids) |
| `DISCORD_FREE_BLUEPRINTS` | how many blueprints a free server can have on (empty = no limit) |
| `DISCORD_BUILDER_AGENT_ID` | the core agent whose model writes for the builder (describe-your-bot, the server assistant) when a call names none |

Module settings live per server in `dc_guild_modules` and are validated by each module's zod schema
(`GET /api/dc/modules` returns each one as JSON Schema). Feeds are fetched over https only, never
from private addresses (checked again on each redirect), 8 s and 1 MB at most. Calls to Discord wait
for each route's rate-limit bucket and obey a `retry_after` instead of failing.

## Extending kon-dc

Another package can add to kon-dc without kon-dc importing it (`dc.extensions.ts`): kon-dc's
Enterprise edition plugs in this way, and so can your own code.

```ts
import { registerDcExtension } from "@kitsuden/kon-dc";

registerDcExtension({
  name: "my-extension",
  modules: [/* more modules, offered to every server */],
  ai: (req) => null, // a runner (a server's own key, credits), a refusal sentence, or null = core agents
  afterAi: (usage) => {}, // metering: purpose, server, member, characters in and out, ms
  botFor: (guildId) => null, // a branded bot's token and application for that server
  brandedBots: () => [], // every branded bot ({ guildId, applicationId, token }) for the API's own gateway worker
  cardImagesAllowed: (guildId) => false, // whether a server may use its own pictures on rank and welcome cards
  publicKeys: () => [], // more keys interactions may be signed with
  onEvent: (event) => undefined, // "drop" stops a gateway event before the modules
  onStaffAction: (action) => {}, // every write the team makes through the API
  templates: () => [], // more ready-made blueprints
  isPremium: (guildId) => null, // a billing system's answer; null = the dc_guild_plans table
  attach: (host) => {}, // kon-dc's host: register a server, switch a module on, sync its commands
});
```

Every hook is optional. With none registered kon-dc behaves exactly as it does alone; a hook that
throws in `onEvent` or `onStaffAction` is logged and does not stop the bot.

## Agents and MCP

Every configuration operation is an MCP tool (`dc__list-modules`, `dc__set-guild-module`,
`dc__validate-blueprint`, `dc__create-blueprint`, `dc__install-template`, `dc__post-panel`,
`dc__export`…), so an agent can build a bot by writing a blueprint from
`dc__get-blueprint-schema` and checking it with `dc__validate-blueprint`. The interaction and
gateway operations are not MCP tools. See [AGENTS.md](AGENTS.md).

## Tests

`tests/unit/kon-dc.test.ts` (routes on PGlite with row security, a fake Discord, a fake agent
engine, a fake kon-broadcast behind the bot's key and an event bus) and
`tests/unit/kon-dc-contract.test.ts` (zod ⇄ JSON Schema ⇄ Go), and
`tests/unit/dc-gateway-worker.test.ts` (the kon worker against a fake gateway: identify, resume,
fatal and blocked closes, re-identify on new intents, zombie heartbeats, the bounded buffer). The Go
worker has its own: `cd kons/kon-dc/gateway && go test ./...` (a fake gateway and a fake kon).

## Roadmap

Not built yet: music (it needs a voice connection, a separate service), more languages than
English, Spanish and Portuguese, a payment provider of its own (plans are set by the team or by a
shop kon through `PUT /guilds/:guildId/plan`), Discord's newer layout components and a marketplace
of blueprints.

## License

MIT
