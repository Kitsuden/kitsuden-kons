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
- **Take documents in through koe** (WhatsApp, Messenger, Instagram, web chat): a rule reads the
  photo a contact sends, asks for another one when it is unreadable, and hands the conversation to a
  person after the last attempt.
- **Turn what was read into records**: per document type, complete the CRM contact (ID card),
  suggest which open invoice a receipt pays (a person confirms it in kon-conta), or record a
  supplier invoice as a project expense.

vlkr reads; this kon decides who may do what with the server's vlkr key. VLKR Studio is the
frontend; this kon is the bridge, which is why no kon is called "studio".

| | |
| --- | --- |
| Version | 2.1.0 |
| Maturity | experimental |
| Mount | `/api/vlkr` |
| Replaces | `kon-vekstudio` (`/api/ocr`) and `kon-ocr-training` (`/api/ocr-training`) |

Agents: read [AGENTS.md](AGENTS.md).

## Install

```bash
kitsuden kon add kon-vlkr
```

Run a vlkr server next to Kitsuden (Docker, a VPS, or `vlkr serve`), then open **VLKR connection**
in the admin and give its address and key (see Configuration): no environment variable is needed.
The kon's migrations create `vlkr_documents`, `vlkr_destinations` and `vlkr_settings`, copy the links kept by
`kon-vekstudio` in `ocr_documents` (who sent each job, which record it was linked to) and rename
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
| `POST /api/vlkr/documents` | Send a file (base64, up to 20 MB) with a recipe; answers the job id | Team (admin, editor) |
| `POST /api/vlkr/documents/:jobId/sync` | Bring one document up to date with vlkr now; `reapply: true` (admin) applies failed destinations again | Admin or its sender; others 404 |
| `GET /api/vlkr/destinations` | Destinations per document type, the targets this install offers, suggested field maps | Admin |
| `PUT /api/vlkr/destinations` | Create or change one destination (`documentType` + `target`) | Admin |
| `DELETE /api/vlkr/destinations/:id` | Remove one | Admin |
| `GET /api/vlkr/connection` | Where vlkr is, whether a key is set and where each value comes from; never a secret | Admin |
| `PUT /api/vlkr/connection` | Change the address, the key (sealed), the webhook or the retention | Admin |
| `POST /api/vlkr/connection/check` | Try vlkr: reachable, and whether it accepts the key (6 a minute) | Admin |
| `POST /api/vlkr/webhook` | vlkr's webhook (`done`, `corrected`), signed with the secret the kon sends with each job | vlkr (public, signed) |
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

## Results, events and rule steps

The kon follows each job it sends: `vlkr:sync` jobs (`follow`) at 3, 10, 25 and 55 seconds, then 2,
4 and 8 minutes, until vlkr says it is done. Each one reads the job from vlkr, updates the mirror and
acts once per change. A schedule (`resync`, every 5 minutes) catches documents still pending after 2
minutes and those waiting for a correction, so a slow worker or a restart only delays things.

The webhook is optional: when it is on (VLKR connection, Results), every job carries `callback_url`
and a secret the kon generated, and vlkr calls `POST /api/vlkr/webhook` when the job is done or
corrected. The route checks the signature and queues the same `vlkr:sync`. Worth it when vlkr takes
minutes (GPU or vision tiers) or people correct in vlkr's own Studio.

| Event | When |
| --- | --- |
| `vlkr:document.read` | vlkr finished reading: `status`, `needsReview`, `fields`, where it came from |
| `vlkr:document.corrected` | A person corrected it in Studio: the final `fields` |
| `vlkr:document.applied` | Its destinations wrote to Kitsuden records |
| `vlkr:document.apply-failed` | A destination failed; the row keeps the reason (`apply_error`) |

Personal ID numbers travel in events masked to their last 4 characters (`••••••4567`): a rule can
send an event anywhere. The full number stays in vlkr, behind the document's permissions.

Rule steps: `kon-vlkr:read-media` (read a koe file and answer the contact), `kon-vlkr:read-document`
(read a koe file, no answer, optionally linked to a record) and `kon-vlkr:link-document`. The queue
`vlkr:submit` (job `koe-media`) is open to kon-koe and to rules through `core:enqueue`. From code:
`submitDocument(ctx, { bytes | storageKey, filename, mime, documentType, source, createdBy, entity })`.

## For other kons: reading text

`vlkr.bridge.ts` lends one capability to other kons in the same process: the text vlkr reads in an
image or a PDF, through this kon's connection. The caller never sees vlkr's address or key.

```ts
const vlkrBridge = "../kon-vlkr/vlkr.bridge";
const { vlkrReader } = await import(vlkrBridge);
const reader = await vlkrReader(); // null: kon-vlkr not running, or vlkr never set up
if (reader) text = await reader.readText(bytes, "image/png");
```

It answers only after this kon has started and its address was set (panel or `VLKR_URL`): the
built-in default address does not count. The read is stateless (vlkr's `POST /ocr?format=text`): no
job, nothing in `vlkr_documents`. kon-ingest uses it for images and scanned PDFs.

## Documents through koe

One rule switches it on, so each business picks the channel and the recipe. Save it as an action
(a POST to the core's `/api/actions`):

```json
{
  "name": "Read ID cards sent on WhatsApp",
  "type": "rule",
  "trigger": "event",
  "triggerConfig": {
    "eventName": "koe:media.ready",
    "conditions": [
      { "field": "channelKind", "op": "eq", "value": "whatsapp" },
      { "field": "kind", "op": "in", "value": ["image", "document"] }
    ]
  },
  "config": { "steps": [{ "handler": "kon-vlkr:read-media", "config": { "documentType": "cedula", "maxAttempts": 2 } }] }
}
```

(`READ_IDS_ON_WHATSAPP_RULE` in `src/automation.ts`.) What the contact and the team get:

| Result | To the contact (only while the bot holds the conversation) | To the team |
| --- | --- | --- |
| `unreadable`, attempt below `maxAttempts` | "send another photo" (`retryText`) | Note with the reason |
| `unreadable`, last attempt | "a person will help you" (`handoffText`) | Note, and the conversation goes to people |
| `review` | "received, we are checking it" (`reviewText`) | Note with the link to Studio |
| `ok` | "received" (`okText`) | Note with what was read (ID masked) and what was applied |

With `reply: false` only the notes are written. A conversation a person holds is never answered by
the bot: only the note. koe writes all of it, through its queue `koe:document-replies`, so its
rules (window, consent, bot silence) apply. A voice note or a sticker is not sent to vlkr.

koe's AI bot also learns what was in the photo: kon-vlkr hands koe one line ("cedula received and
read (numero: ••••4567; nombre: …)", or "could not be read"), koe keeps it on the file, and the bot's
transcript shows it in place of `[image]`. The ID number is masked as in the events.

## Destinations

Per document type, what Kitsuden does with what was read (admin, `PUT /api/vlkr/destinations`):

| Target | What it does | Needs |
| --- | --- | --- |
| `link` | Links the document to the koe contact who sent it (or `options.entityType` + a field mapped to `entityId`) | — |
| `crm-contact` | Completes the CRM contact of that koe contact: mapped fields into its custom fields, plus `documentVerifiedAt`. Never creates one (a contact needs an email) | kon-crm |
| `conta-payment` | Finds the open invoice whose balance is exactly the amount (the reference picks by invoice number) and links the document to it as a suggestion. A person records the payment in kon-conta | kon-conta |
| `conta-expense` | Records a supplier invoice as an expense of `options.projectExternalRef` (or the linked `conta-project`), once per document | kon-conta |

`fieldMap` maps vlkr fields to the target's; left empty, vlkr's built-in recipes get a suggested
map (`cedula` → `nationalId`, `fullName`, `birthDate`; `comprobante` → `amount`, `reference`;
`factura` → `amount`, `date`, `supplierTaxId`). `ok` applies at once; `review` waits for a person's
correction and applies the final fields (`onReview: skip` never takes it); `unreadable` applies
nothing. Everything is idempotent: a retry or a later correction never duplicates a record. A target
whose kon is not installed is not offered and is skipped.

## Who can do what

Policy `vlkr`, deny by default:

| Action | Who |
| --- | --- |
| `submit` | Admin and editor: send documents, read recipes, open Studio |
| `view`, `edit` on a document | Admin, or whoever sent it (agents included: a scope does not open someone else's document) |
| `operate` | Admin: everything global |

A document the caller may not see answers 404, the same as one that does not exist.

## Configuration

Admin, **VLKR connection** (operations `get-connection`, `save-connection`, `check-connection`):

| Setting | Default | What |
| --- | --- | --- |
| Address | `http://vlkr:8015` | Where the vlkr server is. |
| API key | none | One of the vlkr server's `VLKR_API_KEYS`. Stored sealed with the installation's secrets key (`KITSUDEN_SECRETS_KEY`), every opening audited; never shown again, never sent to the browser. Changing the address asks for the key again. |
| Keep originals in vlkr | 30 days | Sent with each job as `input_retention_days`: vlkr deletes the photo or PDF that many days after the job's last activity (read or corrected) and keeps the job and its result. 0 sends nothing. |
| Webhook | off | See Results. The kon makes the secret and sends it with each job; vlkr only needs this site's host in `VLKR_WEBHOOK_ALLOWED_HOSTS`. The callback address defaults to the site's API address + `/api/vlkr/webhook`. |

The original stays in koe under koe's own retention; Studio then says vlkr's copy is gone. Do not use
vlkr's `VLKR_RETENTION_DAYS` with this kon: it deletes the whole job, and the kon marks a job vlkr no
longer knows as failed.

Environment variables are only a fallback, for an install configured before this screen existed or
one without a secrets key: `VLKR_URL`, `VLKR_API_KEY`, and `VLKR_CALLBACK_URL` with
`VLKR_WEBHOOK_SECRET`. A value set in the panel wins. The grimoire can set the default retention:
`konConfig: { "kon-vlkr": { inputRetentionDays: 30 } }`.

Studio served through the kon reads `window.__vlkr_studio_config = { apiUrl: '/api/vlkr' }`.

The vision LLM settings of `kon-ocr-training` are gone: backends (Claude, Google, an
OpenAI-format server) are configured on the vlkr server, in its `vlkr.yml`, with their keys in
its environment.

## Agents and MCP

MCP tools: `vlkr__list-documents`, `vlkr__get-document`, `vlkr__update-document`,
`vlkr__submit-document`, `vlkr__sync-document`, `vlkr__list-destinations`, `vlkr__save-destination`,
`vlkr__delete-destination`, `vlkr__get-connection`, `vlkr__save-connection`,
`vlkr__check-connection`, `vlkr__get-summary`, `vlkr__get-health`. Scopes: `vlkr:submit`,
`vlkr:view`, `vlkr:edit`, `vlkr:operate`, `vlkr:*`, and the fine `kon:vlkr:<operation>`. The full
result of a job (fields, text) is read through the proxy, `/api/vlkr/v1/jobs/:jobId`.

## Tests

```bash
pnpm vitest run tests/unit/kon-vlkr-routes.test.ts tests/unit/kon-vlkr-intake.test.ts tests/unit/kon-vlkr-koe.test.ts tests/unit/kon-vlkr-connection.test.ts tests/unit/kon-bridges-for-vlkr.test.ts tests/unit/vlkr-kon.test.ts
```

PGlite with the kons' migrations and `fetch` stubbed: nothing touches the network.
`kon-vlkr-koe` runs a WhatsApp photo end to end through koe's bench.

## License

MIT.
