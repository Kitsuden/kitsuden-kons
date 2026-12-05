/**
 * How another kon reads the text of a file through vlkr without knowing where vlkr is or its key
 * ============================================================================
 *
 * The same pattern as kon-crm's and kon-conta's bridges: a runtime import with the path in a
 * variable, so a site without kon-vlkr still compiles.
 *
 *     const vlkrBridge = "../kon-vlkr/vlkr.bridge";
 *     const { vlkrReader } = await import(vlkrBridge);
 *     const reader = await vlkrReader();
 *     if (reader) text = await reader.readText(bytes, "image/png");
 *
 * WHY A BRIDGE. kon-vlkr keeps vlkr's address and key in its own settings, the key sealed with the
 * installation's secrets key. A sealed value opens only for the kon that sealed it, so another kon
 * cannot read the key, and should not: it only needs text back. The bridge lends that one capability
 * and never hands out the key or the address.
 *
 * WHEN IT ANSWERS. Only once kon-vlkr has started in this process and its address was set (in the
 * admin panel or in VLKR_URL). The built-in default `http://vlkr:8015` does not count: a site that
 * never set up vlkr must not start sending files to a guessed host. Otherwise `vlkrReader()` is null
 * and the caller does what it did without vlkr.
 *
 * WHERE THE READER LIVES. On `globalThis` under a registry symbol, not in a module variable. The
 * engine itself is one copy per process (the core gives kons the bundle's engine and keeps its state
 * under `Symbol.for`, Kitsuden/kitsuden#60), but THIS file is reached by a relative path from the
 * calling kon, and a site that holds kon-vlkr in two places (a vendored copy, a symlinked folder)
 * would load it twice. The slot holds closures of the copy the core started, so the caller always
 * gets that kon-vlkr's connection, whichever file it imported. Same pattern as the engine's state.
 *
 * WHAT IT SENDS. The bytes to vlkr's `POST /ocr?format=text` with the connection's key: a stateless
 * read. No job is created, nothing is stored in vlkr or in `vlkr_documents`.
 *
 * STABLE. These functions and their inputs are the contract other kons build on: add optional
 * fields, never rename or remove one.
 */

import type { KonContext } from "@kitsuden/shared";

import { connectionOf, keyHeaders } from "./src/connection";

export interface VlkrReader {
  /** The text vlkr reads in an image or a PDF (OCR included). Throws on a failed read. */
  readText(bytes: Uint8Array, mime: string): Promise<string>;
}

/** Thrown when vlkr answered, but not with `{ text }`: the file cannot be read this way. Callers match it by
 * `name` (`"VlkrUnreadable"`): if this file were loaded twice, `instanceof` would miss. */
export class VlkrUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VlkrUnreadable";
  }
}

const SLOT = Symbol.for("kitsuden.kon-vlkr.reader");
const READ_TIMEOUT_MS = 120_000;

/** What kon-vlkr's startup leaves on `globalThis`: closures made by the copy of this kon the core started. */
type Slot = { reader(): Promise<VlkrReader | null> };
const slots = globalThis as unknown as Record<symbol, Slot | undefined>;

/** Called by kon-vlkr's startup: from now on other kons may read through this kon's connection. */
export function registerVlkrReader(ctx: KonContext): void {
  slots[SLOT] = {
    async reader() {
      const conn = await connectionOf(ctx);
      if (conn.source.url === "default") return null;
      return {
        async readText(bytes, mime) {
          // Resolved again on each call: a change saved in the panel applies within the minute.
          const now = await connectionOf(ctx);
          const res = await fetch(`${now.base}/ocr?format=text`, {
            method: "POST",
            headers: { "content-type": mime, ...keyHeaders(now) },
            body: new Uint8Array(bytes),
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          });
          if (!res.ok) throw new Error(`vlkr answered ${res.status}`);
          const { text } = (await res.json()) as { text?: unknown };
          if (typeof text !== "string") throw new VlkrUnreadable("vlkr did not return { text }");
          return text;
        },
      };
    },
  };
}

/** Forgets the registration (tests, or a kon being unloaded). */
export function unregisterVlkrReader(): void {
  delete slots[SLOT];
}

/** A reader backed by kon-vlkr's connection, or null when kon-vlkr is not running or vlkr was never set up. */
export async function vlkrReader(): Promise<VlkrReader | null> {
  const slot = slots[SLOT];
  return slot ? slot.reader() : null;
}
