- **kon-koe-baileys 0.1.0 (experimental): WhatsApp by QR for koe on self-hosted installs.** A
  separate kon, installed only where it is wanted, adds the channel kind `whatsapp-web`: a number
  linked from the phone (QR or pairing code) through a sidecar that runs Baileys
  (`kons/kon-koe-baileys/sidecar`, its own Node package and Dockerfile, keys on a volume). The
  sidecar signs what it sends to `POST /api/koe-baileys/events` (HMAC over timestamp and body,
  five minutes of skew), keeps order per number, retries with the same id, and paces sends with a
  typing pause. The admin view `koe-baileys` links, unlinks and removes numbers and shows the
  sidecar's state. It is not the WhatsApp Business API: the view says the number can be banned,
  and the kind has no templates, campaigns or writing first.
