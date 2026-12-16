/**
 * koe-baileys-sidecar: entry point
 *
 *   KOE_BAILEYS_TOKEN   shared with the API (at least 32 characters): authenticates the API's calls here and
 *                       signs the events sent there
 *   KOE_API_URL         the Kitsuden API's base URL, e.g. http://api:3000
 *   DATA_DIR            where session keys and received files live (default ./data): a private volume
 *   PORT                default 3790
 *   BAILEYS_LOG         Baileys' log level (default warn)
 */

import { createServer } from "node:http";

import QRCode from "qrcode";

import { createHandler, VERSION } from "./app.js";
import { connectBaileys } from "./baileys.js";
import { DiskMedia } from "./media.js";
import { Outbox } from "./outbox.js";
import { Sessions } from "./sessions.js";

const token = process.env.KOE_BAILEYS_TOKEN ?? "";
const api = (process.env.KOE_API_URL ?? "").replace(/\/+$/, "");
const dataDir = process.env.DATA_DIR ?? "./data";
const port = Number(process.env.PORT ?? 3790);

if (token.length < 32) {
  console.error("KOE_BAILEYS_TOKEN must be at least 32 characters (the same value in the API)");
  process.exit(1);
}
if (!/^https?:\/\//.test(api)) {
  console.error("KOE_API_URL must be the Kitsuden API's base URL, e.g. http://api:3000");
  process.exit(1);
}

const media = new DiskMedia(dataDir);
const outbox = new Outbox({ url: api, token });
const sessions = new Sessions({
  dataDir,
  connect: connectBaileys,
  media,
  emit: (session, events) => void outbox.push(session, events),
  qrImage: (qr) => QRCode.toDataURL(qr, { margin: 1, width: 264 }),
});

const server = createServer(createHandler({ token, sessions, media }));
server.listen(port, () => console.log(`koe-baileys-sidecar ${VERSION} on :${port}`));

const restored = await sessions.restore();
if (restored.length) console.log(`reconnecting ${restored.length} session(s)`);
setInterval(() => void media.sweep(), 3_600_000).unref();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    sessions.close();
    server.close();
    void outbox.drain().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
