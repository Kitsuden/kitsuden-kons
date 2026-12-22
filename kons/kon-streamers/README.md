# kon-streamers

A list of the streamers a site features (Twitch, YouTube and Kick), with the games they play and
their live status. Site staff manage the list; a sync job reports who is live; everyone can read
it.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| beta | gaming | 1.1.1 | `/api/streamers` | `kon-games`, `kon-media` (core: `auth`) |

## Install

```bash
kitsuden kon add streamers --enable
```

The kon is off by default (`defaultEnabled: false` in `package.json`), so pass `--enable` or switch
it on in the admin panel (**Kons**). Restart the API afterwards.

`kon.json` lists `kon-games` and `kon-media` as dependencies. The first migration references the
`media` table (`streamers.avatar_id`) and, when the `games` table exists, adds a foreign key from
`games_to_streamers.game_id` to it. No environment variable is needed.

## What it adds

- **Streamer** (`streamers`): display name, unique `slug`, `platform` (`twitch`, `youtube` or
  `kick`, the Postgres enum `streamers_platform`), `channelId`, `channelUrl`, bio, avatar and
  thumbnail (media file ids), social links (stored as a JSON string), follower count, and the live
  fields the sync job writes: `isLive`, `viewerCount`, `currentStreamTitle`, `lastSyncedAt`.
- **Games of a streamer** (`games_to_streamers`): one row per game id, with `is_primary` on the
  first game sent. Deleting a streamer deletes its rows here.

The kon does not poll Twitch, YouTube or Kick for the streamers it lists. Their live status comes
in through `POST /api/streamers/sync/status`, sent by whatever job you run.

The one call it makes itself is for the site's own channel: `GET /api/streamers/site-live` asks
Twitch whether the channel saved in General settings → Social is live, for a "we are live"
banner. See [Configuration](#configuration).

## Limits

- Beta. The tests check who may call the live-status sync, not what it writes.
- No real-time status of the listed streamers: nothing here polls or listens to the platforms for
  them. Without your sync job nobody is ever shown live, and a channel left out of a batch keeps its
  last status.
- The site's own channel is Twitch only, one channel, and up to 60 s behind (the answer is cached).
  It needs a Kitsuden that hands kons the site's links (`ctx.site.social`); on an older one it
  answers `configured: false`.
- An update in a batch that omits `isLive` sets the streamer offline, and one that omits
  `viewerCount` sets it to 0.
- Follower counts are never synced: the sync writes only the live flag, viewers, title and
  thumbnail. `followerCount` changes only when staff edit the streamer.
- No history: only the current live values are kept, with no record of past streams or viewers.
- Three platforms only (Twitch, YouTube, Kick, a Postgres enum). Sync takes at most 500 updates per
  call; the live list gives at most 20 per page and the full list at most 200.

## HTTP API

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/streamers` | anyone | Paginated list (`limit` default 50, max 200; `page`). Filters `platform`, `live=true`. `sort` is a column, `-` for descending (default `-followerCount`); an unknown column falls back to the default. |
| `GET /api/streamers/site-live` | anyone | Whether the site's own Twitch channel is live: `{ configured, live }`, `live` being `{ login, url, title, game, viewers, thumbnail }` or `null`. Cached 60 s. Never fails because of Twitch: offline and "Twitch did not answer" are both `live: null`. |
| `GET /api/streamers/live` | anyone | Live streamers, most viewers first: `limit` (1-20, default 20) and `offset`; `hasMore` says whether more are live. |
| `GET /api/streamers/slug/:slug` | anyone | One streamer by slug, with `games` (`gameId`, `isPrimary`). |
| `POST /api/streamers/sync/status` | staff | Batch of up to 500 updates matched by `platform` + `channelId`; sets `isLive`, `viewerCount`, `currentStreamTitle`, `thumbnailId` and `lastSyncedAt`. Unmatched channels are skipped. Returns `{ synced, total }`. |
| `GET /api/streamers/:id` | anyone | One streamer by id. A malformed id is a 404. |
| `POST /api/streamers` | staff | Create a streamer (`displayName`, `platform`, `channelId` required). `slug` defaults to one made from the display name. `gameIds` (up to 50) adds games, the first one primary. `409` if the slug or the platform + channel already exist. |
| `PATCH /api/streamers/:id` | staff | Partial update; only listed fields are written, unknown fields are ignored. `gameIds` replaces the streamer's games. `409` on a slug or platform + channel another streamer has. |
| `DELETE /api/streamers/:id` | staff | Delete a streamer and its game rows. Returns `{ deleted: true, id }`. |

Sortable columns: `followerCount`, `viewerCount`, `displayName`, `slug`, `createdAt`, `updatedAt`,
`lastSyncedAt`.

Validation of writes (`cleanStreamer` in `streamers.routes.ts`): text fields have length limits,
`channelUrl` must be an `http(s)` link, file and game ids must be uuids, counts are integers ≥ 0.
A bad field is a `400` that names it. Create stores every field it validates, including the live
fields and counts (`isLive`, `viewerCount`, `followerCount`, `currentStreamTitle`,
`currentGameId`); without them a new streamer is offline with zero counts.

`slug` is unique (`streamers_slug_idx`) and so is `platform` + `channelId`
(`streamers_channel_idx`, migration `0002_unique_channel.sql`). A write that repeats either answers
`409`. That migration refuses to run while the table holds a duplicated platform + channel: it names
the duplicates, and a person keeps one row per channel before running the migrations again.

## Who can do what

The policy is `streamers.policy.ts` (resource `streamer`). Reading is public. Every write
(`create`, `update`, `delete`, `sync`) needs site staff:

| Role | Read | Create, update, delete | Sync live status |
| --- | --- | --- | --- |
| anonymous | yes | no (401) | no (401) |
| signed-in user | yes | no (403) | no (403) |
| editor, admin | yes | yes | yes |
| agent | yes | `streamer:create`, `streamer:update`, `streamer:delete` (or `streamer:*`, `streamers:*`) | `streamer:sync` |

`content:edit` does not grant writes here. The tables have no row-security policy: nothing is hidden
by row, so a 404 always means the streamer does not exist (or the id is not a uuid).

## Configuration

Only for `GET /api/streamers/site-live`; the rest of the kon reads no environment variable and no
setting.

- **The channel:** General settings → Social → Twitch in the admin panel, the channel login (what
  goes in the channel's URL), not the whole address.
- **`TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`:** in the API's environment, from an app registered
  at dev.twitch.tv. Without them the route answers `configured: false` and the log says which are missing.

## Agents and MCP

Every route is an SDK operation and an MCP tool:

| MCP tool | Fine scope | Writes |
| --- | --- | --- |
| `streamers__list-streamers` | `kon:streamers:list-streamers` | no |
| `streamers__get-site-live` | `kon:streamers:get-site-live` | no |
| `streamers__list-live` | `kon:streamers:list-live` | no |
| `streamers__get-streamer-by-slug` | `kon:streamers:get-streamer-by-slug` | no |
| `streamers__get-streamer` | `kon:streamers:get-streamer` | no |
| `streamers__create-streamer` | `kon:streamers:create-streamer` | yes |
| `streamers__update-streamer` | `kon:streamers:update-streamer` | yes |
| `streamers__sync-live` | `kon:streamers:sync-live` | yes, marked sensitive |
| `streamers__delete-streamer` | `kon:streamers:delete-streamer` | yes, sensitive (DELETE) |

`sync-live` and `delete-streamer` are sensitive: with human approval turned on, an agent's call
answers `202 KITSUDEN_E_APPROVAL_REQUIRED` until a person approves it. See [AGENTS.md](AGENTS.md).

## Tests

| File | Covers |
| --- | --- |
| `tests/unit/sec-esports-streamers.test.ts` | Writes are staff only; `content:edit` is not enough and `streamer:*` is; `PATCH` writes only listed columns; `channelUrl` must be http(s); `?sort=` fallback. |
| `tests/unit/streamers-and-collections-malformed-ids.test.ts` | A malformed `:id` is a 404, not a 500. |
| `tests/unit/streamers-unique-channel.test.ts` | On real Postgres: duplicated channel or slug is a 409; create stores the live fields; migration 0002 stops over existing duplicates. |

```bash
pnpm vitest run tests/unit/sec-esports-streamers.test.ts
pnpm vitest run tests/unit/streamers-and-collections-malformed-ids.test.ts
pnpm vitest run tests/unit/streamers-unique-channel.test.ts
```

## License

MIT
