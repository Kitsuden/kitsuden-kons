/**
 * kon-crm: the jobs an agent does (docs/plans/crm-agents.md in the core)
 * ============================================================================
 *
 * Real routes on PGlite with every migration, as a NON-superuser role: the deal brief, the steward's sweep and
 * its rechecks, the one-bundle update after a meeting, and the agent presets.
 */

import type { PGlite } from "@electric-sql/pglite";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestKonContext } from "../../.kitsuden/apps/api/src/lib/test-kon-context";
import { rlsHost } from "../../.kitsuden/tests/unit/helpers/rls-host";
import { CRM_TOOLSETS, agentPresets } from "../../kons/kon-crm/crm.agents";
import { attentionOf, daysSince } from "../../kons/kon-crm/crm.jobs";
import { registerCrmPolicy } from "../../kons/kon-crm/crm.policy";
import { createCRMRouter, crmOperations } from "../../kons/kon-crm/crm.routes";

import { ACTORS, dropToAppRole, migratedBase, requestAs, testAuth } from "./helpers/safe-kons-bench";

let client: PGlite;
let request: ReturnType<typeof requestAs>;
const STAFF = ACTORS.staff.id;
const json = (res: Response): Promise<any> => res.json();
const announced: Array<{ name: string; data: Record<string, unknown> }> = [];
const queued: Array<{ queue: string; job: string; payload: any; options: any }> = [];
const VIEWER = { agent: ["crm:view"] };
// The CRM keeps one event sink for the process: every context built here shares this one.
const events = { emit: (name: string, data: unknown) => announced.push({ name, data: data as Record<string, unknown> }), on: () => {} };
const EDITOR = { agent: ["crm:view", "crm:edit"] };

beforeAll(async () => {
  const dir = resolve(__dirname, "../../kons/kon-crm/migrations");
  client = await migratedBase("kon-crm", readdirSync(dir).filter((f) => f.endsWith(".sql")).sort());
  await client.exec(`
    INSERT INTO crm_pipelines (id, name) VALUES ('pj', 'Sales');
    INSERT INTO crm_pipeline_stages (id, pipeline_id, name, "order", estimated_days, entry_requirements) VALUES
      ('s1', 'pj', 'Lead', 0, 5, '{}'),
      ('s2', 'pj', 'Proposal', 1, null, '{"requiredFields":["budget"]}'),
      ('s3', 'pj', 'Won', 2, null, '{}');
    INSERT INTO crm_pipelines (id, name) VALUES ('other', 'Other');
    INSERT INTO crm_pipeline_stages (id, pipeline_id, name, "order") VALUES ('x1', 'other', 'Elsewhere', 0);
    INSERT INTO crm_companies (id, name) VALUES ('co1', 'Acme');
    INSERT INTO crm_contacts (id, first_name, last_name, email, notes, company_id) VALUES
      ('c1', 'Ana', 'One', 'ana@acme.example', 'private note', 'co1'),
      ('c2', 'Beto', 'Two', 'beto@acme.example', null, 'co1'),
      ('c9', 'Out', 'Sider', 'out@else.example', null, null);
    INSERT INTO crm_deals (id, title, value, pipeline_id, stage_id, contact_id, company_id, assigned_to, created_at, last_activity_at) VALUES
      ('d1', 'Big order', 900, 'pj', 's1', 'c1', 'co1', '${STAFF}', now() - interval '40 days', now() - interval '30 days'),
      ('d2', 'Fresh one', 100, 'pj', 's1', 'c2', 'co1', '${STAFF}', now() - interval '1 day', now()),
      ('d3', 'Closed', 100, 'pj', 's1', 'c2', 'co1', '${STAFF}', now() - interval '90 days', now() - interval '90 days');
    UPDATE crm_deals SET status = 'won' WHERE id = 'd3';
    INSERT INTO crm_deal_contacts (deal_id, contact_id, role) VALUES ('d1', 'c2', 'payer');
    INSERT INTO crm_activities (id, type, subject, description, deal_id, contact_id, created_at, completed_at, due_date, assigned_to) VALUES
      ('a1', 'email', 'Re: quote', 'they want a discount', 'd1', 'c1', now() - interval '30 days', now() - interval '30 days', null, null),
      ('a2', 'task', 'Send the quote', null, 'd1', 'c1', now() - interval '31 days', null, now() - interval '2 days', '${STAFF}');
    INSERT INTO crm_observations (id, entity_type, entity_id, field, value, source, evidence, weight, status, reason) VALUES
      ('o1', 'contact', 'c2', 'jobTitle', '"CFO"', 'web', 'web-mention', 15, 'suggested', 'low');
  `);
  const db = await dropToAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const queue = {
    add: async (q: string, job: string, payload: unknown, options: unknown) => {
      queued.push({ queue: q, job, payload, options });
      return { id: `job-${queued.length}` };
    },
    handle: () => {},
    name: (q: string) => `crm:${q}`,
  };
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never, events: events as never, queue: queue as never });
  request = requestAs(host.mount(createCRMRouter(ctx)));
});

afterAll(async () => {
  await client?.close();
});

beforeEach(() => registerCrmPolicy());

describe("rules a brief and the steward share", () => {
  it("count whole days and flag the same deal the same way", () => {
    const now = new Date("2026-12-04T12:00:00Z");
    expect(daysSince("2026-11-24T13:00:00Z", now)).toBe(9);
    expect(daysSince(null, now)).toBeNull();
    expect(
      attentionOf({ idleDays: 30, daysInStage: 40, estimatedDays: 5, openTasks: 0, lateTasks: 0, nextStageBlocked: true, pendingSuggestions: 1 })
    ).toEqual(["no-recent-activity", "over-stage-estimate", "no-next-step", "next-stage-requirements", "suggestions-to-review"]);
    expect(
      attentionOf({ idleDays: 1, daysInStage: 1, estimatedDays: null, openTasks: 1, lateTasks: 0, nextStageBlocked: false, pendingSuggestions: 0 })
    ).toEqual([]);
  });
});

describe("get-deal-brief", () => {
  it("gathers the deal in one read, with what needs attention", async () => {
    const res = await request("staff", "GET", "/deals/d1/brief");
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.deal.title).toBe("Big order");
    expect(data.pipeline.name).toBe("Sales");
    expect(data.stage).toMatchObject({ name: "Lead", estimatedDays: 5 });
    expect(data.stage.daysInStage).toBeGreaterThanOrEqual(40);
    expect(data.nextStage.name).toBe("Proposal");
    expect(data.nextStage.requirements.canMove).toBe(false);
    expect(data.nextStage.requirements.missingFields.map((f: { key: string }) => f.key)).toEqual(["budget"]);
    expect(data.contact.firstName).toBe("Ana");
    expect(data.company.name).toBe("Acme");
    expect(data.people).toEqual([expect.objectContaining({ contactId: "c2", role: "payer", name: "Beto Two" })]);
    expect(data.recentActivities.map((a: { id: string }) => a.id)).toEqual(["a1"]);
    expect(data.openTasks).toEqual([expect.objectContaining({ id: "a2", dueState: "late" })]);
    expect(data.suggestions.map((s: { id: string }) => s.id)).toEqual(["o1"]);
    expect(data.attention).toEqual([
      "no-recent-activity",
      "over-stage-estimate",
      "late-tasks",
      "next-stage-requirements",
      "suggestions-to-review",
    ]);
  });

  it("goes through the same limits as everything else: no notes or amounts for an agent that may not read them", async () => {
    const { data } = await json(await request(VIEWER, "GET", "/deals/d1/brief"));
    expect(data.deal.title).toBe("Big order");
    expect(data.contact.notes).toBeUndefined();
    expect(data.recentActivities[0].description).toBeUndefined();
    expect(data.recentActivities[0].subject).toBe("Re: quote");
  });

  it("is a 404 for a deal that does not exist, and closed to whoever is not on the CRM team", async () => {
    expect((await request("staff", "GET", "/deals/nope/brief")).status).toBe(404);
    expect((await request("a", "GET", "/deals/d1/brief")).status).toBe(403);
  });
});

describe("list-stale-deals", () => {
  it("lists open deals nobody touched, or over their stage's estimate, the most idle first, without amounts", async () => {
    const res = await json(await request(VIEWER, "GET", "/stale-deals?days=14"));
    expect(res.days).toBe(14);
    expect(res.data.map((d: { id: string }) => d.id)).toEqual(["d1"]);
    expect(res.data[0]).toMatchObject({ stageName: "Lead", reasons: ["idle", "over-stage-estimate"] });
    expect(res.data[0].idleDays).toBeGreaterThanOrEqual(30);
    expect(res.data[0].value).toBeUndefined();
  });

  it("an idle limit above every deal still catches one over its stage's estimate", async () => {
    const res = await json(await request(VIEWER, "GET", "/stale-deals?days=365"));
    expect(res.data.map((d: { id: string; reasons: string[] }) => [d.id, d.reasons])).toEqual([["d1", ["over-stage-estimate"]]]);
  });

  it("pages with limit and offset, and hasMore says whether more are left", async () => {
    const first = await json(await request(VIEWER, "GET", "/stale-deals?days=14&limit=1"));
    expect(first).toMatchObject({ hasMore: false });
    expect(first.data.map((d: { id: string }) => d.id)).toEqual(["d1"]);
    const past = await json(await request(VIEWER, "GET", "/stale-deals?days=14&limit=1&offset=1"));
    expect(past).toMatchObject({ data: [], hasMore: false });
  });
});

describe("schedule-recheck", () => {
  it("leaves a task for the caller and queues the moment it comes due; a second one answers the first", async () => {
    queued.length = 0;
    const res = await request(EDITOR, "POST", "/rechecks", { entityType: "deal", entityId: "d1", inDays: 3, reason: "See whether they answered the quote" });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body.scheduled).toBe(true);
    expect(body.data).toMatchObject({ type: "task", subject: "See whether they answered the quote", dealId: "d1", assignedTo: "agente-de-prueba" });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ queue: "recheck", job: "due", payload: { activityId: body.data.id, entityType: "deal", entityId: "d1" } });
    expect(queued[0]!.options.dedupeKey).toBe(`recheck:${body.data.id}`);
    expect(queued[0]!.options.delayMs).toBeGreaterThan(2.9 * 86_400_000);

    const again = await json(await request(EDITOR, "POST", "/rechecks", { entityType: "deal", entityId: "d1", inDays: 5, reason: "Again" }));
    expect(again.scheduled).toBe(false);
    expect(again.data.id).toBe(body.data.id);
    expect(queued).toHaveLength(1);
  });

  it("refuses a record it cannot find, a date past 90 days, and both or neither of inDays and at", async () => {
    expect((await request(EDITOR, "POST", "/rechecks", { entityType: "contact", entityId: "nope", inDays: 1, reason: "x x x" })).status).toBe(404);
    const far = new Date(Date.now() + 120 * 86_400_000).toISOString();
    expect((await request(EDITOR, "POST", "/rechecks", { entityType: "contact", entityId: "c1", at: far, reason: "x x x" })).status).toBe(422);
    expect((await request(EDITOR, "POST", "/rechecks", { entityType: "contact", entityId: "c1", reason: "x x x" })).status).toBe(422);
    expect((await request(VIEWER, "POST", "/rechecks", { entityType: "contact", entityId: "c1", inDays: 1, reason: "x x x" })).status).toBe(403);
  });
});

describe("propose-deal-update", () => {
  it("is declared sensitive, so an agent's bundle becomes one proposal", () => {
    const op = crmOperations(createTestKonContext({ events: events as never }) as never).find((o) => (o as { id: string }).id === "propose-deal-update") as {
      sensitive?: boolean;
      method: string;
    };
    expect(op).toMatchObject({ sensitive: true, method: "POST" });
  });

  it("writes the note, the next task and the observations, and moves the deal last", async () => {
    await client.exec("RESET ROLE");
    await client.exec(`UPDATE crm_deals SET custom_fields = '{"budget": 1}' WHERE id = 'd1'`);
    await dropToAppRole(client);
    announced.length = 0;
    const res = await request(EDITOR, "POST", "/deals/d1/updates", {
      note: { type: "meeting", subject: "Kickoff call", text: "They accept the quote if delivery is in March.", source: "paste" },
      nextTask: { subject: "Send the contract", dueDate: new Date(Date.now() + 2 * 86_400_000).toISOString() },
      moveTo: { stageId: "s2", reason: "Quote accepted on the call" },
      observations: [{ entityType: "contact", entityId: "c2", field: "jobTitle", value: "CFO", source: "call:kickoff", evidence: "confirmed-by-person" }],
    });
    expect(res.status).toBe(201);
    const { data } = await json(res);
    expect(data.note).toMatchObject({ type: "meeting", subject: "Kickoff call", metadata: { source: "paste" } });
    expect(data.note.completedAt).toBeTruthy();
    expect(data.nextTask).toMatchObject({ type: "task", subject: "Send the contract", assignedTo: STAFF });
    expect(data.observations[0].outcome).toBe("applied");
    expect(data.moveTo).toMatchObject({ moved: true, stageId: "s2" });
    expect(announced.map((e) => e.name)).toEqual(
      expect.arrayContaining(["crm:observation:applied", "crm:deal:stage-changed", "crm:deal:updated-by-bundle"])
    );
    expect(announced.find((e) => e.name === "crm:deal:updated-by-bundle")!.data).toEqual({
      dealId: "d1",
      parts: ["note", "nextTask", "observations", "moveTo"],
    });
    expect(JSON.stringify(announced)).not.toMatch(/March|CFO/);
    const contact = (await json(await request("staff", "GET", "/contacts/c2"))).data;
    expect(contact.jobTitle).toBe("CFO");
  });

  it("writes nothing when one part fails: a stage outside the pipeline", async () => {
    const before = (await json(await request("staff", "GET", "/activities?dealId=d2"))).data.length;
    const res = await request(EDITOR, "POST", "/deals/d2/updates", {
      note: { subject: "Should not stay", text: "x" },
      moveTo: { stageId: "x1" },
    });
    expect(res.status).toBe(422);
    const after = (await json(await request("staff", "GET", "/activities?dealId=d2"))).data.length;
    expect(after).toBe(before);
  });

  it("refuses an unmet stage requirement, an empty bundle, and a fact about someone not on the deal", async () => {
    expect((await request(EDITOR, "POST", "/deals/d2/updates", { moveTo: { stageId: "s2" } })).status).toBe(400);
    expect((await request(EDITOR, "POST", "/deals/d2/updates", {})).status).toBe(422);
    const outsider = await request(EDITOR, "POST", "/deals/d2/updates", {
      observations: [{ entityType: "contact", entityId: "c9", field: "jobTitle", value: "CEO", source: "x", evidence: "inferred" }],
    });
    expect(outsider.status).toBe(422);
    expect((await request(VIEWER, "POST", "/deals/d2/updates", { note: { subject: "s", text: "t" } })).status).toBe(403);
    expect((await request(EDITOR, "POST", "/deals/nope/updates", { note: { subject: "s", text: "t" } })).status).toBe(404);
  });
});

describe("tool groups and presets", () => {
  it("each job has its group, and the read-only brief writes nothing", () => {
    expect(CRM_TOOLSETS.brief!.filter((op) => !/^(get|list|count)-/.test(op))).toEqual([]);
    expect(CRM_TOOLSETS.followup).toContain("propose-deal-update");
    expect(CRM_TOOLSETS.followup).not.toContain("move-deal");
    expect(CRM_TOOLSETS.steward).toEqual(expect.arrayContaining(["list-stale-deals", "schedule-recheck"]));
    expect(CRM_TOOLSETS.steward).not.toContain("move-deal");
  });

  it("the presets parse, name a group that exists, and none asks for more than the CRM", () => {
    const presets = agentPresets();
    expect(presets.map((p) => p.id)).toEqual(["after-meeting", "deal-brief", "steward"]);
    for (const p of presets) {
      expect(CRM_TOOLSETS[p.toolset.slice("kon:crm/".length)]).toBeDefined();
      expect(p.agent.scopes.filter((s) => !/^(!?kon:crm:|crm:|mcp:connect$)/.test(s))).toEqual([]);
      expect(p.agent.scopes).not.toContain("crm:read-all");
      for (const w of p.wake) if (w.event) expect(w.event).toMatch(/^crm:/);
    }
    expect(presets.find((p) => p.id === "after-meeting")).toMatchObject({ approval: "propose", run: { resume: true } });
  });

  it("are served to the team, and nothing is created by reading them", async () => {
    const res = await request(VIEWER, "GET", "/agent-presets");
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data).toHaveLength(3);
    expect(data[0].$comment).toBeUndefined();
    expect((await request("a", "GET", "/agent-presets")).status).toBe(403);
  });

  it("the steward's scopes leave it unable to move a deal", async () => {
    const steward = agentPresets().find((p) => p.id === "steward")!;
    const res = await request({ agent: steward.agent.scopes }, "POST", "/deals/d2/move", { targetStageId: "s3" });
    expect(res.status).toBe(403);
  });
});
