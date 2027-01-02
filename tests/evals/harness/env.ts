/**
 * One eval environment for any kon: a fresh database, and the tools an agent would see
 * ============================================================================
 *
 * Each (case, attempt) gets its own PGlite with the kon's real migrations, as a non-superuser role, and the
 * kon's router mounted the way the host mounts it. Nothing is shared between attempts.
 *
 * The tools are built by the core's own functions (`mcpTool`, `requestFromArguments`), so the agent reads the
 * same names, descriptions and input schemas as through MCP in production, and its calls become the same HTTP
 * requests. The agent is offered the tools of its case's group (`mcpToolsets`), or every tool of the kon when
 * the case names none, and acts as an agent identity that holds each of those operations one by one
 * (`kon:crm:list-deals`…) plus the scopes its case file gives it, as `kitsuden kon eval` sets it up on an instance.
 *
 * Not production: there is no approval queue (a 202) and no core tools; what is measured is whether the kon's
 * own tools, in one of its groups, are enough. `kitsuden kon eval <kon>` runs the same case files against a
 * whole instance instead, over MCP, where a case needs no SQL.
 *
 * A kon that must do something before each call (kon-crm registers its policy again) exports `beforeCall` from
 * `kons/<kon>/evals/harness.ts`.
 */

import type { PGlite } from "@electric-sql/pglite";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import { mcpTool, requestFromArguments } from "../../../.kitsuden/apps/api/src/lib/operations-openapi";
import { createTestKonContext } from "../../../.kitsuden/apps/api/src/lib/test-kon-context";
import type { Actor, CallResult, EvalCase, EvalEnv, EvalSuite, Tool } from "../../../.kitsuden/packages/cli/src/evals/suite";
import { rlsHost } from "../../../.kitsuden/tests/unit/helpers/rls-host";
import { dropToAppRole, migratedBase, requestAs, testAuth } from "../../unit/helpers/safe-kons-bench";

const KONS = resolve(__dirname, "../../../kons");

interface Definition {
  id: string;
  createRouter: (ctx: never) => never;
  operations?: (ctx: never) => Array<{ id: string }>;
  mcpToolsets?: Record<string, string[]>;
}

interface Hooks {
  beforeCall?: () => void | Promise<void>;
}

/** The folder of a kon from its short name: `crm` → `kons/kon-crm`. */
export function konFolder(short: string): string {
  return `kon-${short}`;
}

export async function createEnv(suite: EvalSuite, c: Pick<EvalCase, "toolset">): Promise<EvalEnv> {
  const folder = konFolder(suite.kon);
  const definition = (await import(`../../../kons/${folder}/index.ts`)).default as Definition;
  if (!definition?.operations) throw new Error(`${folder} declares no SDK operations: there is nothing an agent could call`);
  const hooksFile = resolve(KONS, folder, "evals", "harness.ts");
  const hooks: Hooks = existsSync(hooksFile) ? await import(`../../../kons/${folder}/evals/harness.ts`) : {};

  const dir = resolve(KONS, folder, "migrations");
  const client: PGlite = await migratedBase(folder, readdirSync(dir).filter((f) => f.endsWith(".sql")).sort());
  await client.exec("RESET ROLE");
  const db = await dropToAppRole(client);
  const auth = testAuth();
  const host = rlsHost(db, auth);
  const ctx = createTestKonContext({ db: host.db as never, auth: auth as never });
  await hooks.beforeCall?.();
  const request = requestAs(host.mount(definition.createRouter(ctx as never)));

  let offered: Set<string> | null = null;
  if (c.toolset) {
    const group = definition.mcpToolsets?.[c.toolset];
    if (!group) throw new Error(`${folder} has no tool group "${c.toolset}" (it has: ${Object.keys(definition.mcpToolsets ?? {}).join(", ") || "none"})`);
    offered = new Set(group);
  }

  const byName = new Map<string, { op: { id: string }; tool: Tool; offered: boolean }>();
  for (const op of definition.operations(createTestKonContext({}) as never)) {
    const tool = mcpTool(definition.id, "", op as never);
    if (!tool) continue;
    byName.set(tool.name, {
      op,
      tool: { name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema as Record<string, unknown> },
      offered: offered === null || offered.has(op.id),
    });
  }

  // As on an instance: the agent holds each operation it is offered, one by one, and the case file's scopes.
  const agentScopes = [...new Set([...[...byName.values()].filter((e) => e.offered).map((e) => `kon:${suite.kon}:${e.op.id}`), ...suite.scopes])];

  const asOwner = async <T>(work: () => Promise<T>): Promise<T> => {
    await client.exec("RESET ROLE");
    try {
      return await work();
    } finally {
      await dropToAppRole(client);
    }
  };

  return {
    tools: [...byName.values()].filter((e) => e.offered).map((e) => e.tool),
    async call(name: string, args: Record<string, unknown>, as: Actor): Promise<CallResult> {
      await hooks.beforeCall?.();
      const entry = byName.get(name);
      // The agent only has the tools of its group; the administrator of a seed or a check has them all.
      if (!entry || (as === "agent" && !entry.offered)) return { status: 404, body: { error: `Unknown tool ${name}` }, isError: true };
      let built;
      try {
        built = requestFromArguments("", entry.op as never, args);
      } catch (err) {
        return { status: 400, body: { error: (err as Error).message }, isError: true };
      }
      const url = new URL(built.url);
      const actor = as === "agent" ? { agent: agentScopes } : ("admin" as const);
      const res = await request(actor, built.init.method ?? "GET", url.pathname + url.search, built.init.body as string | undefined);
      const text = await res.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON: the agent reads the text.
      }
      return { status: res.status, body, isError: res.status >= 400 };
    },
    sql: (query: string) => asOwner(async () => (await client.query<Record<string, unknown>>(query)).rows),
    exec: (statements: string) => asOwner(async () => void (await client.exec(statements))),
    close: () => client.close(),
  };
}
