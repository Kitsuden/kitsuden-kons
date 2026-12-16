# kon-koe-baileys

WhatsApp paired by QR for [koe](../kon-koe/README.md): version 0.1.0, maturity **experimental**, mounted at
`/api/koe-baileys`. Notes for AI agents: [AGENTS.md](AGENTS.md).

It adds one channel kind to koe, `whatsapp-web`: a WhatsApp number linked the way WhatsApp Web is (scan a QR
from the phone, or type a pairing code), through [Baileys](https://github.com/WhiskeySockets/Baileys), an
**unofficial** WhatsApp Web client. Its conversations land in koe's inbox like any other channel's: same
contacts, assignment, notes, bot flows, rules and AI copilot.

**The number can be banned.** WhatsApp does not support third-party clients and bans numbers it sees as
automated or as sending spam. This kon is for self-hosted installations that want to try koe with a number
they can lose. For production, connect the number through koe's WhatsApp Cloud API channel (Meta's official
API), which has none of these risks.

## Install

1. Install koe first: this kon only adds a channel to it.
2. Run the sidecar (`sidecar/`), a small Node service that keeps the WhatsApp Web sessions:

   ```bash
   docker build -t kitsuden/koe-baileys kons/kon-koe-baileys/sidecar
   docker run -d --name koe-baileys -v koe-baileys-data:/data \
     -e KOE_BAILEYS_TOKEN=<a random secret of 32+ characters> \
     -e KOE_API_URL=http://api:3000 \
     --network <the API's network> kitsuden/koe-baileys
   ```

   Keep it on the API's private network: do not publish its port. The `/data` volume holds each paired
   number's keys; whoever can read it can read and send as those numbers.
3. Set `KOE_BAILEYS_URL=http://koe-baileys:3790` and the same `KOE_BAILEYS_TOKEN` in the API, and install
   the kon (`kitsuden kon add kon-koe-baileys`).
4. In the admin, open **WhatsApp (QR)**, press **Add a number**, and scan the QR from the phone: WhatsApp →
   Settings → Linked devices → Link a device.

## Limits

- Unofficial: WhatsApp may ban the number at any time, and a WhatsApp update can break Baileys until it is
  updated. Nothing here is supported by Meta.
- No campaigns, no message templates, no writing first to a contact: koe refuses all three on this kind.
  Bulk and cold messages are what get numbers banned.
- Bots, rules and sequences answer only within 24 hours of the contact's last message; a person may still
  answer for 7 days after it.
- At most one message every two seconds per number (koe's pace), with "typing…" before each text
  (the sidecar's): replies are slower than on the Cloud API.
- No buttons or lists: koe's bot flows send their choices as numbered text on this channel.
- Groups, status updates and channels (newsletters) are ignored; only one-to-one chats reach koe.
- A contact WhatsApp shows only by its hidden id (`…@lid`) gets its own contact in koe and is not joined
  to the same person's Cloud API contact until WhatsApp reveals the number.
- Files contacts send are kept by the sidecar for 7 days; koe copies them when they arrive.
- The phone must stay connected to the internet now and then: WhatsApp unlinks devices whose phone has been
  away for about 14 days.
- One sidecar serves every number; it is not built to run as several replicas.

## HTTP API

Mounted at `/api/koe-baileys`. Numbers are created, listed and removed through koe's own channel routes
(`POST /api/koe/channels` with `kind: "whatsapp-web"`); these routes pair them.

| Route | Who | What |
| --- | --- | --- |
| `GET /api/koe-baileys/status` | admins | Whether the sidecar is set up and answers with the token |
| `GET /api/koe-baileys/sessions/:session` | admins | A number's state: `new`, `qr` (with the QR as a data URL), `connecting`, `open`, `logged_out`, `closed` |
| `POST /api/koe-baileys/sessions/:session/start` | admins | Pair a number, or reconnect it with its stored keys |
| `POST /api/koe-baileys/sessions/:session/pairing-code` | admins | `{ phone }` → an 8-character code to type on the phone instead of scanning |
| `POST /api/koe-baileys/sessions/:session/logout` | admins | Unlink the number and delete its keys; the koe channel stays, in error |
| `POST /api/koe-baileys/events` | the sidecar | Messages, delivery statuses and connection changes, signed |

`:session` is the koe channel's external id (`whatsapp-web-…`), which koe makes up when the channel is
created. A session that is not an existing `whatsapp-web` channel in koe answers 404.

The sidecar signs every batch: `x-koe-baileys-timestamp` (seconds) and `x-koe-baileys-signature:
sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body>` with `KOE_BAILEYS_TOKEN`. A body with a bad
signature, or a timestamp more than five minutes off, answers 401.

## Who can do what

- Pairing, unlinking and reading a number's state: a Kitsuden admin, or an agent key that opens
  `koe-baileys` or `koe` as admin (policy `koe-baileys:configure`).
- Creating and removing the numbers: koe's own rules (koe admins).
- Reading and answering the conversations: koe's rules, as for any channel.
- The events route is public and authenticated by its signature only.

## Configuration

| Variable | Where | What |
| --- | --- | --- |
| `KOE_BAILEYS_URL` | API | The sidecar's base URL, e.g. `http://koe-baileys:3790` |
| `KOE_BAILEYS_TOKEN` | API and sidecar | The shared secret, 32+ characters: authenticates the API's calls and signs the sidecar's events |
| `KOE_API_URL` | sidecar | The API's base URL, where the events go |
| `DATA_DIR` | sidecar | Keys and received files (default `/data` in the image) |
| `PORT` | sidecar | Default `3790` |
| `BAILEYS_LOG` | sidecar | Baileys' log level, default `warn` |

Without `KOE_BAILEYS_URL` and `KOE_BAILEYS_TOKEN` the channel kind is still offered, and every pairing call
says what to set.

## Agents and MCP

The pairing routes are tools of this kon (`koe-baileys__baileys-status`, `koe-baileys__baileys-session`,
and the sensitive `start`, `pairing-code` and `logout`), for admins' keys. The events route is not a tool.
An agent answers WhatsApp (QR) conversations through koe's own tools, exactly as on any other channel; koe
refuses what this channel cannot do and says why.

## Tests

- `pnpm vitest run tests/unit/kon-koe-baileys.test.ts`: koe's real routes and inbound job on PGlite with a
  fake sidecar: signatures, pairing routes, messages to conversations, contact joining, statuses, replies,
  retries and broken channels.
- `cd kons/kon-koe-baileys/sidecar && npm install && npm test`: the sidecar with a fake WhatsApp client:
  authentication, session states, pacing, reconnects, logouts, files and the signed outbox.
- A real pairing needs a phone: start the sidecar, add a number in the admin and scan it.

## License

MIT. Baileys is MIT-licensed; WhatsApp is a trademark of Meta, which does not endorse this kon.
