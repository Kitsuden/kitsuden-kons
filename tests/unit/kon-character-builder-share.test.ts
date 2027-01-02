/**
 * kon-character-builder: `POST /api/builder/builds/share` (share-build)
 * ============================================================================
 *
 * A short share address for a build, with or without an account. What must hold:
 *
 *   · without an account the build is stored unlisted and ownerless, readable by
 *     its id, in no gallery, and the same build shared twice is ONE row;
 *   · the anonymous door is capped as a whole, and it does not let through what
 *     `save-build` refuses (bad links, drafts);
 *   · with an account it is the account's build, and sharing never lowers a
 *     public build to unlisted;
 *   · new ids are 10 characters: they are what the address shows.
 *
 * Same harness as kon-builder-security.test.ts (PGlite, test users by header).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

import { respondError } from "@kitsuden/engine";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";

const USERS: Record<string, { id: string; role: string; name: string }> = {
  alicia: { id: "u-alicia", role: "user", name: "Alicia" },
  bruno: { id: "u-bruno", role: "user", name: "Bruno" },
};

let client: PGlite;
let app: any;
let registerPolicy: () => void;

const who = (c: any) => USERS[c.req.header("x-test-user") ?? ""];
const PLAN = "link:grim-dawn:/grim-dawn/calculadora";
const GALLERY = `/builds?builder=${encodeURIComponent(PLAN)}`;

async function request(
  user: string | null,
  method: string,
  route: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (user) headers["x-test-user"] = user;
  const res = await app.request(route, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: res.status as number,
    json: (await res.json().catch(() => null)) as any,
  };
}

let mod: any;

beforeAll(async () => {
  client = new PGlite();
  for (const f of [
    "0001_builder.sql",
    "0002_public_builds.sql",
    "0004_english_names.sql",
    "0006_game.sql",
  ]) {
    await client.exec(
      readFileSync(
        resolve(__dirname, "../../kons/kon-character-builder/migrations", f),
        "utf8",
      ),
    );
  }
  mod = await import("../../kons/kon-character-builder/index");
  registerPolicy = (
    await import("../../kons/kon-character-builder/character-builder.policy")
  ).registerBuilderPolicy;
  const auth = {
    requireAuth: (c: any, next: any) => {
      const u = who(c);
      if (!u) return c.json({ error: "Unauthorized" }, 401);
      c.set("user", u);
      return next();
    },
    optionalAuth: (c: any, next: any) => {
      const u = who(c);
      if (u) c.set("user", u);
      return next();
    },
  };
  app = mod.createKonBuilder(
    createTestKonContext({
      db: { instance: drizzle(client) } as any,
      auth: auth as any,
    }),
  );
  app.onError((err: unknown, c: any) => respondError(c, err));
});

beforeEach(async () => {
  registerPolicy();
  await client.exec(
    "DELETE FROM builder_build_votes; DELETE FROM builder_builds; DELETE FROM builder_definitions;",
  );
});

afterAll(async () => {
  await client?.close();
});

const share = (
  user: string | null,
  link: string,
  extra: Record<string, unknown> = {},
) =>
  request(user, "POST", "/builds/share", {
    builderId: PLAN,
    build: { selections: {}, link, label: "Soldier" },
    ...extra,
  });

describe("share-build without an account", () => {
  test("stores the build unlisted and ownerless, with a 10-character id", async () => {
    const r = await share(null, "#gd=abc", { name: "My soldier" });
    expect(r.status).toBe(201);
    expect(r.json.data.id).toMatch(/^[a-z][a-z0-9]{9}$/);
    expect(r.json.data).toMatchObject({
      name: "My soldier",
      visibility: "unlisted",
      builderId: PLAN,
    });
    expect("ownerId" in r.json.data).toBe(false);

    const { rows } = await client.query(
      "SELECT owner_id, visibility FROM builder_builds",
    );
    expect(rows).toEqual([{ owner_id: null, visibility: "unlisted" }]);

    // Anyone opens it by its id; it is in no gallery
    const read = await request(null, "GET", `/builds/${r.json.data.id}`);
    expect(read.status).toBe(200);
    expect(read.json.data.build.link).toBe("#gd=abc");
    expect((await request(null, "GET", GALLERY)).json.docs).toEqual([]);
  });

  test("the same build shared again is the same row", async () => {
    const first = await share(null, "#gd=abc");
    const again = await share(null, "#gd=abc", { name: "Another name" });
    expect(again.status).toBe(200);
    expect(again.json.data.id).toBe(first.json.data.id);
    expect((await share(null, "#gd=other")).json.data.id).not.toBe(
      first.json.data.id,
    );
    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM builder_builds",
    );
    expect(rows[0].n).toBe(2);
  });

  test("what save-build refuses, it refuses", async () => {
    expect((await share(null, "javascript:alert(1)")).status).toBe(422);
    expect((await share(null, '#a="b"')).status).toBe(422);
    expect(
      (
        await share(null, "#gd=abc", {
          builderId: "link:grim-dawn://evil.example",
        })
      ).status,
    ).toBe(422);
    await client.query(
      "INSERT INTO builder_definitions (id, slug, name, definition, published) VALUES ('def-draft', 'secret', 'Secret', '{}', 'draft')",
    );
    expect(
      (
        await share(null, "#b=x", {
          builderId: "def-draft",
          build: { selections: {} },
        })
      ).status,
    ).toBe(404);
    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM builder_builds",
    );
    expect(rows[0].n).toBe(0);
  });

  test("anonymous shares are capped as a whole, and accounts are not caught by it", async () => {
    const before = mod.MAX_ANONYMOUS.perWindow;
    mod.MAX_ANONYMOUS.perWindow = 2;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++)
        statuses.push((await share(null, `#gd=n${i}`)).status);
      expect(statuses).toEqual([201, 201, 429, 429]);
      // One already shared still answers: nothing new is stored
      expect((await share(null, "#gd=n0")).status).toBe(200);
      expect((await share("alicia", "#gd=hers")).status).toBe(201);
    } finally {
      mod.MAX_ANONYMOUS.perWindow = before;
    }
  });

  test("nobody can edit or delete an ownerless build", async () => {
    const id = (await share(null, "#gd=abc")).json.data.id;
    expect(
      (
        await request("bruno", "PATCH", `/builds/${id}`, {
          visibility: "public",
        })
      ).status,
    ).toBe(403);
    expect((await request("bruno", "DELETE", `/builds/${id}`)).status).toBe(
      403,
    );
    expect((await request(null, "DELETE", `/builds/${id}`)).status).toBe(401);
  });
});

describe("share-build with an account", () => {
  test("the build is the account's, unlisted, and shows in its list", async () => {
    const r = await share("alicia", "#gd=abc");
    expect(r.status).toBe(201);
    expect(r.json.data).toMatchObject({
      ownerId: "u-alicia",
      visibility: "unlisted",
    });
    const mine = await request(
      "alicia",
      "GET",
      `/builds/mine?builder=${encodeURIComponent(PLAN)}`,
    );
    expect(mine.json.docs.map((d: any) => d.id)).toEqual([r.json.data.id]);
    // Not Bruno's, and not the anonymous one either
    expect((await share("bruno", "#gd=abc")).json.data.id).not.toBe(
      r.json.data.id,
    );
    expect((await share(null, "#gd=abc")).json.data.id).not.toBe(
      r.json.data.id,
    );
  });

  test("sharing a saved build returns it, raising private and never lowering public", async () => {
    const saved = await request("alicia", "POST", "/builds", {
      builderId: PLAN,
      build: { selections: {}, link: "#gd=abc" },
    });
    expect(saved.json.data.visibility).toBe("private");
    const shared = await share("alicia", "#gd=abc");
    expect(shared.status).toBe(200);
    expect(shared.json.data).toMatchObject({
      id: saved.json.data.id,
      visibility: "unlisted",
    });

    await request("alicia", "PATCH", `/builds/${saved.json.data.id}`, {
      visibility: "public",
    });
    expect((await share("alicia", "#gd=abc")).json.data.visibility).toBe(
      "public",
    );
  });
});
