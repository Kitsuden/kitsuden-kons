/**
 * The server assistant: a person says what their server needs, a core agent answers with a
 * proposal of changes (modules to switch on or off with their settings, and custom commands to
 * draft), and kon-dc checks every module change against that module's own schema before the
 * panel shows it. Nothing here writes: the person approves each change and the panel applies it
 * through the ordinary routes (PUT /guilds/:g/modules/:m, POST /blueprints/generate), so the
 * same permissions, plan checks and audit apply as when they click.
 */
import { z } from "@kitsuden/kon-sdk/zod";

/** A module as the assistant is told about it. */
export interface AssistantModule {
  id: string;
  name: string;
  description: string;
  config: z.ZodType;
}

/** What the server looks like now. */
export interface AssistantState {
  /** Modules with a stored row: on or off, with their settings. */
  modules: Array<{ moduleId: string; enabled: boolean; config: Record<string, unknown> }>;
  channels: Array<{ id: string; name: string; kind: string }> | null;
  roles: Array<{ id: string; name: string }> | null;
}

export const AssistantTurn = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().max(4000),
});

/** One question the assistant needs answered before it proposes anything. */
export const AssistantQuestion = z.object({
  id: z.string().min(1).max(60),
  text: z.string().min(1).max(300),
  kind: z.enum(["channel", "role", "text", "choice"]).describe("What the answer is: a channel or role of the server (a picker), free text, or one of `options`"),
  options: z.array(z.string().max(100)).max(10).optional(),
});

const ProposedModule = z.object({
  kind: z.literal("module"),
  moduleId: z.string().min(1).max(60),
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()).optional(),
  why: z.string().max(300).optional(),
});
const ProposedCommand = z.object({
  kind: z.literal("command"),
  name: z.string().min(1).max(80),
  prompt: z.string().min(10).max(2000),
  why: z.string().max(300).optional(),
});

/** What the model must answer with. */
export const AssistantAnswer = z.object({
  reply: z.string().min(1).max(2000),
  questions: z.array(AssistantQuestion).max(5).default([]),
  changes: z.array(z.discriminatedUnion("kind", [ProposedModule, ProposedCommand])).max(20).default([]),
});

/** A checked change, as the panel shows it. */
export const AssistantChange = z.discriminatedUnion("kind", [
  z.object({
    id: z.string(),
    kind: z.literal("module"),
    moduleId: z.string(),
    moduleName: z.string(),
    enabled: z.boolean(),
    /** The settings after the change: the current ones with the proposed ones on top. */
    config: z.record(z.string(), z.unknown()),
    before: z.object({ enabled: z.boolean(), config: z.record(z.string(), z.unknown()) }),
    why: z.string().nullable(),
    /** Left when the settings still do not fit the module; the change cannot be applied as is. */
    problems: z.array(z.object({ path: z.string(), message: z.string() })),
  }),
  z.object({
    id: z.string(),
    kind: z.literal("command"),
    name: z.string(),
    /** What to ask POST /blueprints/generate for. */
    prompt: z.string(),
    why: z.string().nullable(),
  }),
]);
export type AssistantChange = z.infer<typeof AssistantChange>;

type JsonSchema = { type?: unknown; title?: string; description?: string; enum?: unknown[]; properties?: Record<string, JsonSchema>; items?: JsonSchema; default?: unknown; anyOf?: JsonSchema[] };

/** A module's settings as short lines ("- channelId: string, Channel"), two levels deep. */
export function schemaOutline(schema: JsonSchema, depth = 0): string[] {
  const lines: string[] = [];
  for (const [key, raw] of Object.entries(schema.properties ?? {})) {
    const p = raw.anyOf?.find((s) => s.type !== "null") ?? raw;
    const type = p.enum ? `one of ${p.enum.map((v) => JSON.stringify(v)).join("|")}` : p.type === "array" ? `list of ${String(p.items?.type ?? "object")}` : String(p.type ?? "any");
    const extra = [p.title ?? raw.title, raw.default !== undefined ? `default ${JSON.stringify(raw.default)}` : null].filter(Boolean).join("; ");
    lines.push(`${"  ".repeat(depth + 1)}- ${key}: ${type}${extra ? ` (${extra})` : ""}`);
    if (depth < 1) {
      if (p.type === "object" && p.properties) lines.push(...schemaOutline(p, depth + 1));
      if (p.type === "array" && p.items?.properties) lines.push(...schemaOutline(p.items, depth + 1));
    }
  }
  return lines;
}

/** The context the model reads: the format of its answer, the modules, and the server now. */
export function assistantGuide(modules: AssistantModule[], state: AssistantState): string {
  const byId = new Map(state.modules.map((m) => [m.moduleId, m]));
  const catalog = modules
    .map((m) => {
      const now = byId.get(m.id);
      const status = now?.enabled ? `ON, settings ${JSON.stringify(now.config).slice(0, 600)}` : "off";
      const outline = schemaOutline(z.toJSONSchema(m.config, { io: "input", unrepresentable: "any" }) as JsonSchema);
      return [`## ${m.id} — ${m.name} [${status}]`, m.description, ...outline].join("\n");
    })
    .join("\n\n");
  const channels = state.channels
    ? state.channels.map((c) => `- #${c.name} (${c.kind}) id ${c.id}`).join("\n")
    : "(unknown: ask for the channel with a question of kind \"channel\")";
  const roles = state.roles ? state.roles.map((r) => `- @${r.name} id ${r.id}`).join("\n") : "(unknown: ask with a question of kind \"role\")";
  return `You set up a Discord bot for one server. The bot is built from modules (below) and custom commands.

Answer ONLY with one JSON object in a json code block:
{
  "reply": "what you will do, in 1-3 short sentences, in the language the person wrote in",
  "questions": [{ "id": "welcome-channel", "text": "Which channel should greet new members?", "kind": "channel" }],
  "changes": [
    { "kind": "module", "moduleId": "welcome", "enabled": true, "config": { "channelId": "123" }, "why": "greets new members" },
    { "kind": "command", "name": "Daily quiz", "prompt": "a /quiz command that ...", "why": "no module does this" }
  ]
}

Rules:
- Prefer modules. Propose a "command" only for what no module covers; its prompt describes the command fully.
- "config" holds only the settings you change; the rest stay as they are. Use the setting names listed under each module.
- Channels and roles are ids from the lists below. When the person names one that is not in the list, or did not say which, ask a question instead of guessing.
- When something essential is unclear, answer with "questions" and no "changes". Ask at most 3 questions.
- Never switch a module off unless the person asked for it.
- Nothing you propose is applied until the person approves it.

# Channels
${channels}

# Roles
${roles}

# Modules
${catalog}`;
}

/** Checks the model's changes against the modules and gives them ids, settings merged and problems. */
export function checkChanges(answer: z.infer<typeof AssistantAnswer>, modules: AssistantModule[], state: AssistantState): AssistantChange[] {
  const byId = new Map(modules.map((m) => [m.id, m]));
  const current = new Map(state.modules.map((m) => [m.moduleId, m]));
  return answer.changes.map((c, i): AssistantChange => {
    const id = `c${i + 1}`;
    if (c.kind === "command") return { id, kind: "command", name: c.name, prompt: c.prompt, why: c.why ?? null };
    const module = byId.get(c.moduleId);
    const before = { enabled: current.get(c.moduleId)?.enabled ?? false, config: current.get(c.moduleId)?.config ?? {} };
    if (!module) {
      return { id, kind: "module", moduleId: c.moduleId, moduleName: c.moduleId, enabled: c.enabled, config: c.config ?? {}, before, why: c.why ?? null, problems: [{ path: "moduleId", message: `There is no module "${c.moduleId}"` }] };
    }
    const merged = { ...before.config, ...(c.config ?? {}) };
    const parsed = module.config.safeParse(merged);
    const problems = parsed.success ? [] : parsed.error.issues.map((x) => ({ path: x.path.join(".") || "(settings)", message: x.message }));
    return {
      id,
      kind: "module",
      moduleId: module.id,
      moduleName: module.name,
      enabled: c.enabled,
      // What is stored is what the module parsed (its defaults filled in), as PUT /modules would store it.
      config: parsed.success ? (parsed.data as Record<string, unknown>) : merged,
      before,
      why: c.why ?? null,
      problems,
    };
  });
}

/** The conversation so far as one message to the model. */
export function assistantMessage(prompt: string, history: Array<z.infer<typeof AssistantTurn>>): string {
  const earlier = history
    .slice(-10)
    .map((t) => `${t.role === "user" ? "Person" : "You"}: ${t.text.slice(0, 1500)}`)
    .join("\n\n");
  return `${earlier ? `The conversation so far:\n\n${earlier}\n\n` : ""}Person: ${prompt}`;
}
