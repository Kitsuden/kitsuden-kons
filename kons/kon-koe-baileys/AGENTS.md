# AGENTS.md — kon-koe-baileys

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Keep it true when the kon changes.

## What it is

A channel kind for koe, `whatsapp-web`: a WhatsApp number paired by QR through Baileys, an unofficial
WhatsApp Web client, running in a sidecar (`sidecar/`). The kon has no tables. koe owns the channel rows,
contacts, conversations, the window and the delivery queue; this kon registers the kind with koe
(`registerKoeChannel`), talks to the sidecar, and turns the sidecar's signed events into koe's inbound jobs.

The number can be banned. Everything this kon leaves out (campaigns, templates, writing first, buttons,
automated messages after 24 hours) is left out to lower that risk, not for lack of time.

## Calling it

- To answer a WhatsApp (QR) conversation, use koe's tools (`koe__send-message`…), not this kon's: the
  channel is a koe channel.
- `baileys-session` tells whether a number is paired. `status: "qr"` means someone has to scan; an agent
  cannot do it. Report it.
- `baileys-start-session`, `baileys-pairing-code` and `baileys-logout` are sensitive and admins only.
  Never log out a number unless a person asked: pairing it again needs the phone in hand.
- A 404 on a session means there is no koe channel of kind `whatsapp-web` with that external id.
- koe answers 422 for templates, campaigns and starting a conversation on this kind. That is by design:
  do not retry, and do not look for another way to write first.

## Map of the code

- `kon.json` — manifest: version, mount path, admin view. The single source.
- `index.ts` — the kon: the channel definition registered with koe (window, identity, pace, check,
  disconnect), the policy, and the routes (pairing and the signed events route).
- `baileys.adapter.ts` — koe's adapter contract: `parse` (sidecar body → koe events, every one bound to its
  session) and `send`/`fetchMedia`/`markRead`/`typing` through the sidecar.
- `baileys.sidecar.ts` — the sidecar client: configuration, calls with the bearer token, the mapping of the
  sidecar's answers to `KoeChannelError` (409/5xx retry, 410 breaks the channel), and the event signature.
- `operations.ts` — the operation registry and shared schemas.
- `admin-src/BaileysAdmin.svelte` — the admin view: sidecar state, numbers, the QR dialog and pairing code.
  `admin-src/ui/` is the shared kon frame (copied from kon-crm). Built to `admin/koe-baileys-admin.js`.
- `sidecar/` — the Node service: `src/baileys.ts` (the Baileys socket per session), `src/sessions.ts`
  (states, pacing, reconnects), `src/outbox.ts` (signed events to the API, in order, with retries),
  `src/media.ts` (received files), `src/app.ts` (HTTP), `src/server.ts` (entry). Outside the pnpm
  workspace: it has its own `package-lock.json`.

## Rules that must hold

- Never add campaigns, templates, writing first or interactive messages to this kind. koe enforces it from
  the definition (`campaigns`, `startConversation` and `templates` are false for every registered kind,
  and `templatesOutside: false`); keep `window.serviceMs` at 24 hours and `maxRatePerSecond` at 0.5 or less.
- Every event from the sidecar is verified (HMAC over the raw body, five-minute skew) before anything is
  parsed. The token is compared in constant time on both sides.
- `parse` binds every event to the body's `session`: one paired number never speaks for another, and koe's
  `eventsOf` drops events of another kind.
- A sender is either digits (a phone number) or `<digits>@lid`. Only digits join another contact in koe; a
  LID never does. Groups, broadcasts and newsletters never reach koe.
- The session id is validated (`^[a-z0-9][a-z0-9-]{1,99}$`) wherever it reaches a path, in the kon and
  in the sidecar; a media ref is 32 hex characters.
- The sidecar's `/data` holds the numbers' keys. Never log them, never return them, never copy them into
  the API's database.
- The kon creates no tables. Channel state goes through `reportChannelState`, inbound events through
  `receiveChannelEvents`.

## Changing it

- A Baileys upgrade: change the exact version in `sidecar/package.json`, run `npm install` there to update
  `package-lock.json`, run `npm test`, then pair a real number and exchange a text, an image and a voice note
  before calling it done. Baileys' API changes between majors: read its type declarations, not old examples.
- A new message kind: map it in `sidecar/src/baileys.ts` (`toEvent` and `content`), in `parse` and the
  adapter's `capabilities`, and add it to `sidecar/src/app.ts` `SENDABLE` if it can be sent.
- The admin view: `pnpm check:admin kon-koe-baileys` and `pnpm build:admin kon-koe-baileys`; commit the
  built file.
- New files: `pnpm kon:sync` updates `package.json` `files`.

## Tests

- `pnpm vitest run tests/unit/kon-koe-baileys.test.ts` and koe's `tests/unit/kon-koe-channel-seam.test.ts`
  (the extension point this kon relies on).
- `cd kons/kon-koe-baileys/sidecar && npm test` (Node 22+).
- Nothing tests WhatsApp itself: a real pairing with a phone is the only end-to-end check.
