# AGENTS.md — kon-vlkr

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

A bridge at `/api/vlkr` to a vlkr server: an authorizing proxy under `/api/vlkr/v1/*` and
`/api/vlkr/studio/*` that adds the server's vlkr key, and a local table `vlkr_documents` that
mirrors each job, records who sent it and links it to a Kitsuden record. It replaces
`kon-vekstudio` and `kon-ocr-training`.

## Calling it

- List the documents you sent: `vlkr:submit` or `kon:vlkr:list-documents` (the list is filtered to
  `created_by` unless the key may also `operate`). Read or change one document: `vlkr:view` /
  `vlkr:edit`, or `kon:vlkr:get-document` / `kon:vlkr:update-document`; a scope opens only the
  documents the agent sent (404 on any other). Everything global: `vlkr:operate`, `vlkr:*` or `admin`.
- MCP tools: `vlkr__list-documents` (`limit`, `status`), `vlkr__get-document` (`jobId`),
  `vlkr__update-document` (`jobId`, body `{ entityType?, entityId?, reviewed? }`),
  `vlkr__get-summary` (`days`), `vlkr__get-health`.
- Send a document with `vlkr__submit-document` (`filename`, `mime`, `contentBase64`, `documentType`)
  or through the proxy (a POST to `/api/vlkr/v1/read` with `file` and `document_type`); read the result at
  `/api/vlkr/v1/jobs/:jobId`. `vlkr__sync-document` brings one document up to date now. A result's `status` is `ok`,
  `review` or `unreadable`; trust the `fields` only when it is `ok`.
- `update-document` is a PATCH of plain values: repeating it leaves the same state.

## Map of the code

| File | Responsibility |
| --- | --- |
| `index.ts` | `defineKonSdk` definition: operations, the proxy as legacy routes, startup log, admin views (grid and the connection element), `secretColumns`. |
| `src/operations.ts` | Registry of SDK operations; the `TEAM_ONLY`, `OPERATORS_ONLY` and `ON_THE_DOCUMENT` permissions. |
| `src/routes.ts` | The operations (documents, webhook, destinations, connection), the `/v1/*` and `/studio/*` proxy, header filtering, `safeSubpath`, mirror sync. |
| `src/connection.ts` | Where vlkr is, its key, the webhook and the retention: `vlkr_settings` (secrets sealed with `ctx.secrets`), then env, then defaults; cached a minute. |
| `vlkr.bridge.ts` | The reader other kons borrow (`vlkrReader`, registered at startup on `globalThis`): text from vlkr's `/ocr`, never the key. Its exports are a contract: add, never rename. |
| `src/client.ts` | Calls to vlkr from the kon's own code (submit, read a job), the per-job options, the webhook signature. |
| `src/sync.ts` | The `vlkr:sync` job, `followJob` (delayed follows after sending) and the `resync` schedule: mirror, events, destinations, koe answer, each once. |
| `src/submit.ts` | `submitDocument` and the `vlkr:submit` queue (koe files). |
| `src/intake.ts` | What a koe contact and the team are told about a document; attempts per conversation. |
| `src/destinations.ts` | Destination targets through kon-crm's and kon-conta's bridges. |
| `src/automation.ts` | Rule steps `read-media`, `read-document`, `link-document`, and the rule template. |
| `src/events.ts` | Declared events, and the masking of ID numbers in them. |
| `src/policy.ts` | The `vlkr` policy and `ownsOrOperates`, the sender rule for every caller. |
| `src/schema.ts` | Drizzle tables `vlkr_documents`, `vlkr_destinations` and `vlkr_settings`. |
| `migrations/0000_initial.sql` | The table, the copy from `ocr_documents`, and the scope renames from both old kons. |
| `migrations/0001_intake.sql` | Source, apply state, attempts and koe answer columns; `vlkr_destinations`. |
| `migrations/0002_connection.sql` | `vlkr_settings`, one row: address, sealed key, webhook, retention. |
| `admin-src/` | The `<vlkr-connection>` admin view (Svelte custom element, built into `admin/`); `ui/` is shared with the other kons and must not drift. |

## Rules that must hold

- The browser's session headers and any client `x-api-key` never reach vlkr; only the connection's key.
- The key and the webhook secret are stored sealed and never returned by any route: `get-connection`
  says only whether one is set and where it came from. A new address needs the key again.
- A client never chooses `callback_url` or `input_retention_days`: the proxy drops them and sends the connection's.
- The bridge never returns the key or the address, and answers nothing while the address is the built-in
  default. It keeps closures of the copy of this kon the core started, on `globalThis`: callers reach
  the bridge by a relative path, and a second copy of this file must still find that connection.
- A job id that could form another route (`../`, over 64 chars, not a string) is never stored or forwarded.
- Who sent a document (`created_by`) is set once and never overwritten by a later sync.
- Worker routes (`/v1/workers/*`) are not forwarded.
- A correction is forwarded only after checking the caller may edit the document named in its body.
- `/health` says nothing about where vlkr is and does not send the key.
- The webhook trusts nothing but the job id in a correctly signed body; the sync reads the job from vlkr.
- Each change (done, a new correction, the koe answer) acts once: a conditional UPDATE decides which job wins.
- No fields or text are stored in Kitsuden's tables; ID numbers travel in events masked to the last 4.
- The kon never writes koe's tables: answers go through koe's queue `koe:document-replies`, and so
  does the line koe's AI bot reads about the file (`summary`, IDs masked by `eventFields`).
- `storageKey` is accepted from code only (`submitDocument`), never from a request: it could name another kon's private file.
- A payment is never recorded here: `conta-payment` only links the invoice a receipt fits.

## Changing it

- A new vlkr route that Studio needs: add its first segment to `V1_ALLOWLIST` and decide its rule in
  the route-shape block of `proxyVlkr`; anything not classified falls to `operate` (admin).
- Change `kon.json` (version, tables, views) and the README together: `tests/guards/kon-docs` and
  `kon-single-source` compare them.
- Every route goes in `authorization-matrix.kons.json`.
- After editing `admin-src/`: `node scripts/build-admin.mjs kon-vlkr` and `node scripts/check-admin.mjs kon-vlkr`.
- After changing environment or settings in a test: `forgetConnection()`, or the cached connection is used.

## Tests

`tests/unit/kon-vlkr-routes.test.ts` (agents, people, the mirror, the bridge, the health probe),
`tests/unit/kon-vlkr-intake.test.ts` (webhook, sync, events, sending, destinations, koe answers),
`tests/unit/kon-vlkr-koe.test.ts` (a WhatsApp photo end to end), `tests/unit/kon-vlkr-connection.test.ts`
(the connection screen, sealed key, follows, per-job options), `tests/unit/kon-bridges-for-vlkr.test.ts`
(kon-crm's and kon-conta's bridges) and `tests/unit/vlkr-kon.test.ts` (the loading contract).
