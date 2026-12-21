/**
 * kon-newsletter 1.5.0: the post's `emailMode`, its newsletter, and the test copy
 * ============================================================================
 *
 * kon-blog 2.4.0 says per post whether it is mailed (`emailMode`) and to which newsletter
 * (`emailNewsletterId`). `null` keeps what happened before (NEWSLETTER_AUTO_SEND, the first
 * newsletter), so a site that never sets it mails exactly as it did. A test copy goes to one
 * address and writes nothing.
 *
 * Real SQL with PGlite for the two tables these paths touch (`nl_newsletters`, `nl_campaigns`,
 * with the unique index on `post_id`); the sending itself is a double.
 */

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  emailTestOf,
  mailHtml,
  mailPlan,
  mailPublishedPost,
  sendTestCopy,
  type BlogPostLike,
} from "../../kons/kon-newsletter/newsletter.blog";

const FIRST = "11111111-1111-4111-8111-111111111111";
const CHOSEN = "22222222-2222-4222-8222-222222222222";
const PAUSED = "33333333-3333-4333-8333-333333333333";

let client: PGlite;
let db: any;
const sent: string[] = [];
const logs: string[] = [];
const deps = {
  logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
  sendCampaign: async (id: string) => {
    sent.push(id);
  },
};

const campaigns = async () =>
  (await client.query<{ newsletter_id: string; post_id: string; html: string; subject: string }>(
    "SELECT newsletter_id, post_id, html, subject FROM nl_campaigns ORDER BY created_at"
  )).rows;

const post = (extra: Partial<BlogPostLike> = {}): BlogPostLike => ({
  id: "post-1",
  title: "Patch notes",
  slug: "patch-notes",
  excerpt: "What changed",
  contentHtml: "<p>The whole body SECRETBODY</p>",
  url: "https://site.example.test/blog/patch-notes",
  ...extra,
});

beforeAll(async () => {
  client = new PGlite();
  await client.exec(`
    CREATE TABLE nl_newsletters (
      id uuid PRIMARY KEY, slug varchar(64) NOT NULL, name varchar(200) NOT NULL, description text,
      from_name varchar(200), from_email varchar(320), reply_to varchar(320),
      public_signup boolean NOT NULL DEFAULT true, active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE nl_campaigns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), newsletter_id uuid NOT NULL, segment_id uuid,
      post_id text, subject varchar(500) NOT NULL, preview_text varchar(300), html text NOT NULL, text text,
      status varchar(16) NOT NULL DEFAULT 'draft', scheduled_at timestamptz, started_at timestamptz,
      completed_at timestamptz, stats jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE UNIQUE INDEX nl_campaigns_post_idx ON nl_campaigns (post_id) WHERE post_id IS NOT NULL;
    INSERT INTO nl_newsletters (id, slug, name, from_name, from_email, created_at) VALUES
      ('${FIRST}', 'general', 'General', NULL, NULL, now() - interval '2 days'),
      ('${CHOSEN}', 'patches', 'Patches', 'Patch desk', 'patches@example.test', now() - interval '1 day');
    INSERT INTO nl_newsletters (id, slug, name, active) VALUES ('${PAUSED}', 'paused', 'Paused', false);
  `);
  db = drizzle(client);
});

afterAll(async () => {
  await client?.close();
});

beforeEach(async () => {
  sent.length = 0;
  logs.length = 0;
  await client.exec("DELETE FROM nl_campaigns");
});

describe("whether a post is mailed", () => {
  it("null keeps the old rule: only with NEWSLETTER_AUTO_SEND, to the first newsletter", () => {
    expect(mailPlan(post(), false)).toEqual({ send: false, reason: "auto-send is off" });
    expect(mailPlan(post({ emailMode: null }), true)).toEqual({ send: true, newsletterId: null });
  });

  it("an explicit mode is the writer's choice, whatever the environment says", () => {
    expect(mailPlan(post({ emailMode: "web_and_email" }), false)).toEqual({ send: true, newsletterId: null });
    expect(mailPlan(post({ emailMode: "email_only", emailNewsletterId: CHOSEN }), false)).toEqual({
      send: true,
      newsletterId: CHOSEN,
    });
    expect(mailPlan(post({ emailMode: "none" }), true).send).toBe(false);
    expect(mailPlan(post({ emailMode: "weekly" }), true).send).toBe(false);
  });
});

describe("what is mailed", () => {
  it("a public post's body; a gated post's excerpt and link, never its body", () => {
    expect(mailHtml(post())).toContain("SECRETBODY");
    const gated = mailHtml(post({ access: "paid", gated: true }));
    expect(gated).not.toContain("SECRETBODY");
    expect(gated).toContain("What changed");
    expect(gated).toContain('href="https://site.example.test/blog/patch-notes"');
    // Even if a listener got a members post whole, its body is not mailed.
    expect(mailHtml(post({ access: "members" }))).not.toContain("SECRETBODY");
    // A link that is not http(s) is left out.
    expect(mailHtml(post({ access: "paid", url: "javascript:alert(1)" }))).not.toContain("javascript");
  });
});

describe("the campaign of a published post", () => {
  it("null and auto-send off: nothing, as before", async () => {
    expect(await mailPublishedPost(db, post(), false, deps)).toBeNull();
    expect(await campaigns()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("null and auto-send on: the first newsletter, once per post", async () => {
    const id = await mailPublishedPost(db, post(), true, deps);
    expect(id).not.toBeNull();
    expect(await mailPublishedPost(db, post(), true, deps)).toBeNull();
    const rows = await campaigns();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.newsletter_id).toBe(FIRST);
    expect(rows[0]!.html).toContain("SECRETBODY");
    expect(sent).toEqual([id]);
  });

  it("the chosen newsletter", async () => {
    await mailPublishedPost(db, post({ emailMode: "web_and_email", emailNewsletterId: CHOSEN }), false, deps);
    expect((await campaigns()).map((c) => c.newsletter_id)).toEqual([CHOSEN]);
  });

  it("email_only is mailed; none is not", async () => {
    await mailPublishedPost(db, post({ id: "a", emailMode: "email_only" }), false, deps);
    await mailPublishedPost(db, post({ id: "b", emailMode: "none" }), true, deps);
    expect((await campaigns()).map((c) => c.post_id)).toEqual(["a"]);
  });

  it("a chosen newsletter that is paused or gone sends nothing, rather than another list", async () => {
    expect(await mailPublishedPost(db, post({ emailMode: "web_and_email", emailNewsletterId: PAUSED }), false, deps)).toBeNull();
    expect(
      await mailPublishedPost(db, post({ emailMode: "web_and_email", emailNewsletterId: "44444444-4444-4444-8444-444444444444" }), false, deps)
    ).toBeNull();
    expect(await campaigns()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("a paid post's campaign is its excerpt and link", async () => {
    await mailPublishedPost(db, post({ access: "paid", gated: true, emailMode: "web_and_email" }), false, deps);
    const [row] = await campaigns();
    expect(row!.html).not.toContain("SECRETBODY");
    expect(row!.html).toContain("patch-notes");
  });
});

describe("the test copy", () => {
  it("goes to the one address, from the post's newsletter, and writes nothing", async () => {
    const outbox: any[] = [];
    const request = emailTestOf({ to: "editora@example.test", post: post({ emailNewsletterId: CHOSEN }) })!;
    const result = await sendTestCopy(
      db,
      request,
      async (m) => {
        outbox.push(m);
        return { ok: true };
      },
      { appUrl: "https://api.example.test" }
    );
    expect(result.ok).toBe(true);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toEqual(["editora@example.test"]);
    expect(outbox[0].cc).toEqual([]);
    expect(outbox[0].bcc).toEqual([]);
    expect(outbox[0].from).toBe("Patch desk <patches@example.test>");
    expect(outbox[0].subject).toBe("[Test] Patch notes");
    expect(outbox[0].html).toContain("SECRETBODY");
    expect(await campaigns()).toEqual([]);
  });

  it("a gated post's test copy is what subscribers get: excerpt and link", async () => {
    const outbox: any[] = [];
    await sendTestCopy(
      db,
      emailTestOf({ to: "editora@example.test", post: post({ access: "members", gated: true }) })!,
      async (m) => {
        outbox.push(m);
        return { ok: true };
      },
      { appUrl: "https://api.example.test" }
    );
    expect(outbox[0].html).not.toContain("SECRETBODY");
    expect(outbox[0].from).toBe("no-reply@api.example.test");
  });

  it("refuses a payload without one plain address", () => {
    expect(emailTestOf({ to: "a@b.test, c@d.test", post: post() })).toBeNull();
    expect(emailTestOf({ to: "not-an-address", post: post() })).toBeNull();
    expect(emailTestOf({ to: "a@b.test", post: { id: "x" } })).toBeNull();
    expect(emailTestOf(null)).toBeNull();
  });
});
