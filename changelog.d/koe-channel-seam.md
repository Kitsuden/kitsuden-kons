- **kon-koe: channels from other kons.** A kon registers a channel kind with
  `registerKoeChannel(def)` (its label, its window policy, how it identifies contacts, its rate
  limit, `check` and `onDisconnect`) and hands koe what arrives with
  `receiveChannelEvents(ctx, kind, dedupeKey, payload)`; `reportChannelState` sets the channel's
  status and `KoeChannelError` tells delivery to retry or to mark the channel broken. Kinds that
  come from a kon never get campaigns, templates or writing first. Migration `0002_channel_kinds`
  lets a channel hold any registered kind; `GET /api/koe/channel-kinds` lists them for the setup
  screen. A contact's id joins another contact by phone only when the kind identifies by phone and
  the id is digits.
- **kon-koe: the automation screen.** A new admin view, `koe automation`, for what koe already
  ran from the API: campaigns (draft from an approved template, add a segment or pasted rows with
  their opt-in source, estimate, approve, schedule, pause, resume, cancel), sequences (steps with
  a delay and a text or a template) and flows (the definition as JSON, its problems and warnings,
  and a test run with replies and a transcript).
