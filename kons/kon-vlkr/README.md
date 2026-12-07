# kon-vlkr

Everything about documents and OCR in Kitsuden, through [vlkr](https://github.com/vlkr-ocr/vlkr):
the CPU-first reader that validates what it reads and escalates to a GPU worker or an external API
only when needed.

- **Send** documents from apps and agents (photos of IDs, invoices, receipts, PDFs) and get
  validated fields back: `ok`, `review` or `unreadable`.
- **Review and retrain** in VLKR Studio, served inside Kitsuden with its sessions and permissions:
  the doubtful documents, corrections marked as gold, training runs and their results.
- **Follow** results live and see analytics: which tier and backend read each document, review and
  escalation rates.
- **Link** each job to a Kitsuden record, and keep who sent it deciding who may see it.

vlkr reads; this kon decides who may do what with the server's vlkr key. VLKR Studio is the
frontend; this kon is the bridge, which is why no kon is called "studio".

| | |
| --- | --- |
| Version | 2.0.1 |
| Maturity | experimental |
| Mount | `/api/vlkr` |
| Replaces | `kon-vekstudio` (`/api/ocr`) and `kon-ocr-training` (`/api/ocr-training`) |

Agents: read [AGENTS.md](AGENTS.md).

## Install

```bash
kitsuden kon add kon-vlkr
```

Run a vlkr server next to Kitsuden (Docker, a VPS, or `vlkr serve`) and point the kon at it (see
Configuration). The kon's migration creates `vlkr_documents`, copies the links kept by
`kon-vekstudio` in `ocr_documents` (who sent each job, which record it was linked to) and renames
the stored scopes of both old kons, so agents and OAuth grants keep working.

## Limits

- Experimental. The tests run on PGlite with `fetch` stubbed: they check who reaches which route,
  and nothing is tested against a real vlkr server.
- The kon does no OCR itself. If the vlkr server cannot be reached, proxied routes answer 502 and
  health says `degraded`; no headers within 30 seconds gives a 504. A 5xx from vlkr passes through.
- The document, its result and the training data stay on the vlkr server. `vlkr_documents` is a
  mirror of job ids, verdicts and links, not a copy of the documents.
- The mirror is updated only when a job is sent or its detail is read through this kon: a queued
  job that finishes keeps its old state here until someone fetches it. No route deletes a row.
- Only the team (admin, editor) may send documents; ordinary accounts cannot. MCP tools only read
  and link the mirror: sending a document and reading its result go through the proxy.

## HTTP API

Declared operations (OpenAPI and MCP):

| Method and route | What it does | Who |
| --- | --- | --- |
| `GET /api/vlkr/documents` | The mirror of jobs, newest first; `limit` 1-500, `status` = ok, review or unreadable | Admin sees all; an editor, their own |
| `GET /api/vlkr/documents/:jobId` | One row of the mirror | Admin or its sender; others 404 |
| `PATCH /api/vlkr/documents/:jobId` | Link to a Kitsuden record (`entityType`, `entityId`) or set `reviewed` | Admin or its sender; others 404 |
| `GET /api/vlkr/summary` | Analytics, correction stats and workers in one call; `days` 1-365 | Admin |
| `GET /api/vlkr/health` | `ok` or `degraded`, nothing about where vlkr is | Public |

The proxy (not declared operations: any method, multipart uploads, SSE):

| Route | Forwards to vlkr | Who |
| --- | --- | --- |
| `/api/vlkr/v1/read`, `/api/vlkr/v1/jobs` (POST) | Read or queue a document; the sender is recorded | Team (admin, editor) |
| `/api/vlkr/v1/jobs/:jobId` and below | Result, LLM packet, original document | Admin or its sender |
| `/api/vlkr/v1/corrections` (POST) | A human correction; the document is marked reviewed | Admin or the sender of the `job_id` in the body |
| `/api/vlkr/v1/schemas` (GET) | The recipes: fields per document type | Team |
| Every other `/api/vlkr/v1/*` route | Job list, SSE events, correction stats and export, training, analytics, models, workers | Admin |
| `GET /api/vlkr/studio` and `/api/vlkr/studio/*` | VLKR Studio's static files | Team |

vlkr's worker routes (`/v1/workers/*`) are never forwarded: workers talk to vlkr directly with
their own tokens.

## Who can do what

Policy `vlkr`, deny by default:

| Action | Who |
| --- | --- |
| `submit` | Admin and editor: send documents, read recipes, open Studio |
| `view`, `edit` on a document | Admin, or whoever sent it (agents included: a scope does not open someone else's document) |
| `operate` | Admin: everything global |

A document the caller may not see answers 404, the same as one that does not exist.

## Configuration

| Variable | Default | What |
| --- | --- | --- |
| `VLKR_URL` | `http://vlkr:8015` | Where the vlkr server is. Read on every request. |
| `VLKR_API_KEY` | none | One of the vlkr server's `VLKR_API_KEYS`. Injected server-side; the browser never sees it. |

Studio served through the kon reads `window.__vlkr_studio_config = { apiUrl: '/api/vlkr' }`.

The vision LLM settings of `kon-ocr-training` are gone: backends (Claude, Google, an
OpenAI-format server) are configured on the vlkr server, in its `vlkr.yml`, with their keys in
its environment.

## Agents and MCP

MCP tools: `vlkr__list-documents`, `vlkr__get-document`, `vlkr__update-document`,
`vlkr__get-summary`, `vlkr__get-health`. Scopes: `vlkr:submit`, `vlkr:view`, `vlkr:edit`,
`vlkr:operate`, `vlkr:*`, and the fine `kon:vlkr:<operation>`. Sending a document and reading a
result go through the proxy, not through MCP.

## Tests

```bash
pnpm vitest run tests/unit/kon-vlkr-routes.test.ts tests/unit/vlkr-kon.test.ts
```

PGlite with the kon's migration and `fetch` stubbed: nothing touches the network.

## License

MIT.
