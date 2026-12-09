/**
 * What an agent needs to work here: a guide, and small groups of tools
 * ============================================================================
 *
 * The CRM has about a hundred operations. A model picks worse among a hundred tools than among ten, so the kon
 * declares groups of operations that go together (`mcpToolsets` in its definition), which an MCP session or an
 * agent asks for as `kon:crm/<group>`. They narrow, never grant: the agent still needs its scopes.
 *
 * The guide is Markdown next to this file (`AGENT_GUIDE.md`), versioned like code, and `get-agent-guide` adds
 * what only this installation knows: its entities and fields, its activity kinds, and what the caller can see.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { eq } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { accessOf } from "./crm.access";
import { dbDe } from "./crm.context";
import { activityKinds } from "./crm.entities";
import { entityTypes } from "./crm.entitystore";
import { VIEW, type registry } from "./operations";

const ORIENT = ["get-agent-guide", "get-my-access", "list-activity-kinds"];

/** Operation ids per group. Every group starts with the guide and the caller's access. */
export const CRM_TOOLSETS: Record<string, string[]> = {
  /** Answering questions about the pipeline and the work, without writing anything: what a chatbot needs. */
  assistant: [
    ...ORIENT,
    "list-deals",
    "get-deal",
    "count-deals",
    "get-board",
    "list-pipelines",
    "get-pipeline",
    "get-deal-history",
    "list-deal-contacts",
    "list-contacts",
    "get-contact",
    "list-companies",
    "get-company",
    "list-activities",
    "list-work",
    "get-work-summary",
    "get-agenda",
    "list-documents",
  ],
  /** Working deals: moving them, tasks, people on them. */
  sales: [
    ...ORIENT,
    "list-deals",
    "get-deal",
    "count-deals",
    "get-board",
    "list-pipelines",
    "get-pipeline",
    "create-deal",
    "update-deal",
    "validate-move",
    "move-deal",
    "get-deal-history",
    "list-deal-contacts",
    "add-deal-contact",
    "list-contacts",
    "get-contact",
    "list-activities",
    "create-activity",
    "update-activity",
    "complete-activity",
    "reopen-activity",
    "list-work",
    "get-work-summary",
    "get-agenda",
  ],
  /** Finding out about people and companies, and recording what was seen. */
  research: [
    ...ORIENT,
    "list-contacts",
    "get-contact",
    "list-companies",
    "get-company",
    "list-activities",
    "find-contact-duplicates",
    "get-evidence-policy",
    "record-observation",
    "list-observations",
    "score-contact",
  ],
  /** Bringing people in: leads, imports, duplicates. */
  intake: [
    ...ORIENT,
    "capture-lead",
    "find-contact-duplicates",
    "merge-contacts",
    "list-merge-requests",
    "list-contacts",
    "get-contact",
    "create-contact",
    "update-contact",
    "list-companies",
    "create-company",
    "list-suppressions",
  ],
  /** Logging work and expenses on deals for the ledger. */
  billing: [...ORIENT, "list-deals", "get-deal", "log-deal-work", "record-deal-expense", "ensure-deal-project"],
  /** Preparing a meeting: one brief per deal, read-only. */
  brief: [
    ...ORIENT,
    "get-deal-brief",
    "list-deals",
    "get-deal",
    "get-agenda",
    "list-activities",
    "list-deal-contacts",
    "get-contact",
    "get-company",
    "list-documents",
    "list-observations",
  ],
  /** After a meeting or an email: read the deal, then send one bundle a person approves. */
  followup: [
    ...ORIENT,
    "get-deal-brief",
    "list-deals",
    "get-deal",
    "get-pipeline",
    "validate-move",
    "get-agenda",
    "get-evidence-policy",
    "propose-deal-update",
  ],
  /** The steward in the background: deals nobody moves, records to come back to, facts with their evidence. */
  steward: [
    ...ORIENT,
    "list-stale-deals",
    "get-deal-brief",
    "list-deals",
    "get-deal",
    "list-work",
    "complete-activity",
    "schedule-recheck",
    "get-contact",
    "get-company",
    "find-contact-duplicates",
    "get-evidence-policy",
    "record-observation",
    "list-observations",
  ],
};

const GUIDE = fileURLToPath(new URL("./AGENT_GUIDE.md", import.meta.url));
const PRESETS = fileURLToPath(new URL("./agents/", import.meta.url));

/**
 * A ready-made agent (`agents/*.json`): the body a person sends to create it in Agents, the settings to save on
 * it, the approval mode and unattended behaviour to choose, and when to wake it. The CRM never creates an agent
 * or grants it a scope: only a person does, in the panel, after reading what it asks for.
 */
export const AgentPreset = z.object({
  $comment: z.string().optional(),
  id: z.string().regex(/^[a-z0-9-]{2,60}$/),
  name: z.string().min(1).max(100),
  description: z.string().min(1).max(1000),
  toolset: z.string().regex(/^kon:crm\/[a-z-]+$/),
  agent: z.object({
    name: z.string().min(1).max(100),
    type: z.literal("worker"),
    scopes: z.array(z.string().min(1).max(200)).min(1).max(30),
    systemPrompt: z.string().min(50).max(8000),
  }),
  settings: z.object({
    processors: z.array(z.object({ id: z.string(), strategy: z.enum(["block", "redact", "warn"]), maxTokens: z.number().int().optional() })).max(10),
    scoreSampleRate: z.number().min(0).max(1),
  }),
  approval: z.enum(["inherit", "propose", "direct"]),
  unattended: z.enum(["hold", "deny"]),
  run: z.object({ resume: z.boolean().optional() }).optional(),
  wake: z
    .array(
      z.object({
        kind: z.enum(["manual", "event", "schedule", "agenda"]),
        event: z.string().regex(/^crm:[a-z:-]+$/).optional(),
        cron: z.string().max(100).optional(),
        description: z.string().min(1).max(500),
      })
    )
    .min(1)
    .max(10),
});
export type AgentPreset = z.infer<typeof AgentPreset>;

/** The kon's agent presets, read and checked from `agents/`. A broken file is a bug in the kon: it throws. */
export function agentPresets(dir = PRESETS): AgentPreset[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => AgentPreset.parse(JSON.parse(readFileSync(`${dir}${f}`, "utf8"))));
}

export function agentOperations(routes: ReturnType<typeof registry>): void {
  routes.get(
    "/agent-presets",
    {
      id: "list-agent-presets",
      summary: "List the CRM's ready-made agents",
      description:
        "Agents this CRM ships as recipes: a deal brief before meetings, an after-meeting update a person approves, and a pipeline steward. Each has the body to create it (`agent`: name, scopes, system prompt), the settings to save on it (`settings`: filters and the share of runs to score), the approval mode and unattended behaviour to choose, its tool group and when to wake it. Nothing is created: a person creates the agent in Agents and decides its scopes. Requires CRM view access.",
      access: "session",
      permission: VIEW,
      unpaginated: "The recipes shipped with the kon in agents/: a fixed catalogue of files.",
      output: { schema: z.object({}).passthrough() },
    },
    async (c) => c.json({ data: agentPresets().map(({ $comment: _comment, ...p }) => p) })
  );


  routes.get(
    "/agent-guide",
    {
      id: "get-agent-guide",
      summary: "Read how to work in this CRM",
      description:
        "Call it first. `guide`: how to read, write and when to stop (Markdown). `business`: this installation's entities with their fields and the activity kinds, its own words for things. `access`: what you can see. `toolsets`: groups of tools to ask for as `kon:crm/<group>`. Requires CRM view access.",
      access: "session",
      permission: VIEW,
      output: { schema: z.object({}).passthrough() },
    },
    async (c) => {
      const db = dbDe(c);
      const entities = (await entityTypes(db).list())
        .filter((t) => t.isActive !== false)
        .map((t) => ({ name: t.entityName, singular: t.singularLabel, plural: t.pluralLabel, fields: t.fieldSchema }));
      return c.json({
        data: {
          guide: readFileSync(GUIDE, "utf8"),
          business: {
            entities: entities.map((e) => ({
              ...e,
              fields: (e.fields ?? []).map((f) => ({ key: f.key, label: f.label, type: f.type, options: f.options, sensitive: !!f.sensitive })),
            })),
            activityKinds: await activityKinds(db),
          },
          access: await accessOf(db),
          toolsets: CRM_TOOLSETS,
        },
      });
    }
  );
}
