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
- Sending a document (a POST to `/api/vlkr/v1/read` with `file` and `document_type`) and reading
  the result (`/api/vlkr/v1/jobs/:jobId`) go through the REST proxy. A result's `status` is `ok`,
  `review` or `unreadable`; trust the `fields` only when it is `ok`.
- `update-document` is a PATCH of plain values: repeating it leaves the same state.

## Map of the code

| File | Responsibility |
| --- | --- |
| `index.ts` | `defineKonSdk` definition: operations, the proxy as legacy routes, startup log, admin grid view. |
| `src/operations.ts` | Registry of SDK operations; the `TEAM_ONLY`, `OPERATORS_ONLY` and `ON_THE_DOCUMENT` permissions. |
| `src/routes.ts` | The five operations, the `/v1/*` and `/studio/*` proxy, header filtering, `safeSubpath`, mirror sync. |
| `src/policy.ts` | The `vlkr` policy and `ownsOrOperates`, the sender rule for every caller. |
| `src/schema.ts` | Drizzle table `vlkr_documents`. |
| `migrations/0000_initial.sql` | The table, the copy from `ocr_documents`, and the scope renames from both old kons. |

## Rules that must hold

- The browser's session headers and any client `x-api-key` never reach vlkr; only `VLKR_API_KEY`.
- A job id that could form another route (`../`, over 64 chars, not a string) is never stored or forwarded.
- Who sent a document (`created_by`) is set once and never overwritten by a later sync.
- Worker routes (`/v1/workers/*`) are not forwarded.
- A correction is forwarded only after checking the caller may edit the document named in its body.
- `/health` says nothing about where vlkr is and does not send the key.

## Changing it

- A new vlkr route that Studio needs: add its first segment to `V1_ALLOWLIST` and decide its rule in
  the route-shape block of `proxyVlkr`; anything not classified falls to `operate` (admin).
- Change `kon.json` (version, tables, views) and the README together: `tests/guards/kon-docs` and
  `kon-single-source` compare them.
- Every route goes in `authorization-matrix.kons.json`.

## Tests

`tests/unit/kon-vlkr-routes.test.ts` (agents, people, the mirror, the bridge, the health probe) and
`tests/unit/vlkr-kon.test.ts` (the loading contract).
