/**
 * The local ingest agent (`tools/agent.mjs`) against a game client like Riot's
 * ============================================================================
 *
 * The League client answers on `https://127.0.0.1:2999` with a certificate of its own. The
 * agent has to read it, and that exception must stay on this computer: with `--local` pointing
 * at another machine, a certificate nobody vouches for is refused.
 *
 * Node's `fetch` ignores the `agent` option, so the exception was written and never applied:
 * the agent read nothing from a real client.
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

const AGENT = resolve(__dirname, "../../kons/kon-broadcast/tools/agent.mjs");
const FRAME = { allPlayers: [{ championName: "Ahri" }], gameData: { gameTime: 61 } };

const dir = mkdtempSync(join(tmpdir(), "broadcast-agent-"));
/** The certificate is made here: a private key does not belong in the repository. */
const certificate = (() => {
  try {
    const [key, cert, config] = ["key.pem", "cert.pem", "openssl.cnf"].map((f) => join(dir, f));
    // Its own configuration: OPENSSL_CONF may name a file this computer does not have.
    writeFileSync(config, "[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = rclient\n");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", config, "-keyout", key, "-out", cert],
      { stdio: "ignore", env: { ...process.env, OPENSSL_CONF: config } }
    );
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } catch {
    return null;
  }
})();

const pushed: { token: unknown; body: unknown }[] = [];
let game: Server;
let api: Server;
const portOf = (s: Server) => (s.address() as AddressInfo).port;
const listen = (s: Server, host: string) => new Promise<void>((ok) => s.listen(0, host, ok));

beforeAll(async () => {
  if (!certificate) return;
  game = createHttps(certificate, (_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(FRAME));
  });
  api = createHttp((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      pushed.push({ token: req.headers["x-broadcast-ingest-token"], body: JSON.parse(text) });
      res.end("{}");
    });
  });
  await Promise.all([listen(game, "0.0.0.0"), listen(api, "127.0.0.1")]);
});

afterAll(() => {
  game?.close();
  api?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs the agent until a frame arrives, or for `ms`. */
async function run(local: string, ms: number) {
  pushed.length = 0;
  const child = spawn(
    process.execPath,
    [AGENT, "--url", `http://127.0.0.1:${portOf(api)}`, "--game", "g1", "--token", "t1", "--interval", "50", "--local", local],
    { stdio: "ignore" }
  );
  const end = Date.now() + ms;
  while (!pushed.length && Date.now() < end) await new Promise((ok) => setTimeout(ok, 25));
  child.kill();
  return [...pushed];
}

/** An address of this computer that is not the loopback: it stands for "another machine". */
const lan = Object.values(networkInterfaces())
  .flat()
  .find((i) => i?.family === "IPv4" && !i.internal)?.address;

// Without openssl the rest is skipped; on CI that would hide a broken agent.
test.runIf(process.env.CI)("openssl is there to make the certificate", () => {
  expect(certificate).not.toBeNull();
});

describe.skipIf(!certificate)("the certificate of the game client", () => {
  test("is accepted on this computer, and the frame reaches the server", async () => {
    const [first] = await run(`https://127.0.0.1:${portOf(game)}`, 12_000);
    expect(first).toEqual({ token: "t1", body: { raw: FRAME } });
  });

  test.skipIf(!lan)("is refused on another machine", async () => {
    expect(await run(`https://${lan}:${portOf(game)}`, 3_000)).toEqual([]);
  });
});
