- **kon-koe 0.5.0: export a channel before disconnecting it.** `GET /api/koe/channels/:id/export`
  (`export-channel`, admins; **Export history** in the channel's menu) gives the channel's
  conversations with their contacts, messages and notes as JSON, paged by conversation. Media is
  described, not included. Disconnecting still deletes the history, and its confirmation now says
  so and points at the export. Extensions hear it as an `onAccess` event of kind `export`.
- **kon-koe: service messages in the cost report.** `GET /api/koe/reports/summary` adds
  `messageCosts`: every outbound message Meta reported a price category for, free-form answers
  billed as `service` included (Meta bills them since 2026-10-01 past each number's free monthly
  allowance). `templateCosts` is unchanged and still counts templates only.
- **kon-koe: the inbox and the web chat widget in Spanish.** The inbox follows the browser's
  language until someone picks one under Account and settings; the widget follows `data-lang`, then the
  page's `<html lang>`, then the browser. The setup and automation views stay in English.
- **kon-koe: a guide to the Meta app.** `docs/meta-setup.md` (and `.es.md`): the app, the system
  user token, the webhook fields, and what Meta asks before going live. The README's Limits now
  say the channel pace is per API process.
