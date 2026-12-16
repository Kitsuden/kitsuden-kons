/**
 * Files contacts send, kept on disk until koe downloads them
 * ============================================================================
 *
 * WhatsApp's media links expire and need the session's keys to decrypt, so the sidecar downloads each file
 * when it arrives and koe fetches it by `ref` through GET /sessions/:session/media/:ref. Files older than
 * KEEP_MS are deleted by `sweep()`: koe stores its own copy in its first minutes.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { MediaStore } from "./types.js";
import { HttpError } from "./types.js";

const REF_RE = /^[a-f0-9]{32}$/;
const KEEP_MS = 7 * 24 * 3_600_000;

export class DiskMedia implements MediaStore {
  constructor(private readonly dataDir: string) {}

  private dir(session: string) {
    return join(this.dataDir, "media", session);
  }

  async put(session: string, bytes: Buffer, mime: string): Promise<string> {
    const ref = randomBytes(16).toString("hex");
    await mkdir(this.dir(session), { recursive: true });
    await writeFile(join(this.dir(session), ref), bytes);
    await writeFile(join(this.dir(session), `${ref}.mime`), mime.slice(0, 200));
    return ref;
  }

  async get(session: string, ref: string): Promise<{ bytes: Buffer; mime: string }> {
    if (!REF_RE.test(ref)) throw new HttpError(400, "invalid media ref");
    try {
      const bytes = await readFile(join(this.dir(session), ref));
      const mime = await readFile(join(this.dir(session), `${ref}.mime`), "utf8").catch(() => "application/octet-stream");
      return { bytes, mime };
    } catch {
      throw new HttpError(404, "no such file (it may have expired)");
    }
  }

  async sweep(now = Date.now()) {
    const root = join(this.dataDir, "media");
    for (const session of await readdir(root).catch(() => [] as string[])) {
      for (const file of await readdir(join(root, session)).catch(() => [] as string[])) {
        const path = join(root, session, file);
        const s = await stat(path).catch(() => null);
        if (s && now - s.mtimeMs > KEEP_MS) await rm(path, { force: true });
      }
    }
  }
}
