/**
 * Test environment: an in-memory Kitsuden, freshly made
 * ============================================================================
 *
 * Each (case, repetition) starts with its own PGlite, the REAL migrations
 * of the kons and the routers mounted as in the API. Nothing is shared between
 * tests: what an agent leaves half done in one case gives the next one no clues —nor
 * takes any away.
 *
 * The agent's tools are the ones a real agent gets from the MCP server for these three kons:
 * each kon's `defineOperation`s turned into tools by the core's own `mcpTool`, plus the
 * core's `kitsuden_guide`. A call becomes the operation's HTTP request with the core's own
 * `requestFromArguments` (path and query parameters flat, the body under `body`) and goes to
 * the kon's router, so the path that is tested is the one an agent uses.
 *
 * `api` mimics the MCP server's `apiRequest`: path relative to `/api`, and the error with
 * its status and body as is, which is what the agent reads.
 *
 * ── HOW IT DIFFERS FROM PRODUCTION ─────────────────────────────────────────
 *
 *   · There is no core database: `/data-sets` and `/docs/openapi.json` do not exist,
 *     so `catalog_create`, `catalog_add_entries` and `kitsuden_describe_api`
 *     are left out of the agent's tools.
 *   · Nor are the server's generic tools there: what is measured is whether the kons'
 *     own tools suffice, not whether the agent prefers raw HTTP.
 *   · A result is the response body as JSON. The real server returns the shortest lossless
 *     format (`auto`) with `structuredContent`; the data is the same.
 *   · The session always belongs to the organization. Permissions have their own tests.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Hono, type MiddlewareHandler } from "hono";

import {
  createMemoryStateStore,
  operationsOf,
  respondError,
  setStateStore,
  setStateTransport,
  type AnyOperation,
} from "@kitsuden/engine";

import {
  DOMAIN_TOOL_DEFINITIONS,
  runDomainTool,
  type ApiCall,
  type ToolResult,
} from "../../../../../../.kitsuden/packages/mcp-server/src/domain-tools";
import {
  mcpTool,
  requestFromArguments,
  type McpTool,
} from "../../../../../../.kitsuden/apps/api/src/lib/operations-openapi";
import { registerBroadcastPolicy } from "../../../../../../kons/kon-broadcast/broadcast.policy";
import konBroadcast, { createKonBroadcast } from "../../../../../../kons/kon-broadcast/index";
import { registerEsportsPolicy } from "../../../../../../kons/kon-esports/esports.policy";
import konEsports, { createKonEsports } from "../../../../../../kons/kon-esports/index";
import konTierlist, { createKonTierlist } from "../../../../../../kons/kon-tierlist/index";
import { registerTierlistPolicy } from "../../../../../../kons/kon-tierlist/tierlist.policy";
import { generateAgentGuide } from "../../../../../../.kitsuden/apps/api/src/lib/agent-guide";
import { registerKonRouter, konRoutes } from "../../../../../../.kitsuden/apps/api/src/lib/kon-routes";
import { createTestKonContext } from "../../../../../../.kitsuden/apps/api/src/lib/test-kon-context";

// This harness lives in the kons repository: its kons are in kons/, the core it runs against is
// the one linked at .kitsuden (pnpm kon:link).
const ROOT = fileURLToPath(new URL("../../../../../../", import.meta.url));
const KONS = ["kon-esports", "kon-tierlist", "kon-broadcast"];

/** The core tools that need the core database, which this environment does not have. */
const OUTSIDE_ENVIRONMENT = new Set([
  "catalog_create",
  "catalog_add_entries",
  "kitsuden_describe_api",
]);

/** The core's own tools the agent keeps: the guide. */
const CORE_TOOLS = DOMAIN_TOOL_DEFINITIONS.filter((d) => !OUTSIDE_ENVIRONMENT.has(d.name));

/** Each kon, where the API mounts it, and its definition. */
const MOUNTED = [
  { konId: "kon-tierlist", mountPath: "/api/tierlist", def: konTierlist },
  { konId: "kon-esports", mountPath: "/api/esports", def: konEsports },
  { konId: "kon-broadcast", mountPath: "/api/broadcast", def: konBroadcast },
] as const;

interface OperationTool {
  tool: McpTool;
  mountPath: string;
  op: AnyOperation;
}

/**
 * The kons' tools, by name, as `operationTools` (lib/operations-mcp.ts) builds them: one per
 * operation that MCP does not exclude. The definitions only need the operations' metadata, so
 * they are read with the engine's inert context.
 */
const OPERATION_TOOLS = new Map<string, OperationTool>();
for (const { konId, mountPath, def } of MOUNTED) {
  for (const op of operationsOf(def)) {
    const tool = mcpTool(konId, mountPath, op as never);
    if (tool && !OPERATION_TOOLS.has(tool.name)) OPERATION_TOOLS.set(tool.name, { tool, mountPath, op });
  }
}

/** What the agent sees: name, description and input schema of each tool. */
type InputSchema = { type: "object"; [key: string]: unknown };

export const AGENT_TOOLS: { name: string; description: string; inputSchema: InputSchema }[] = [
  ...CORE_TOOLS.map((d) => ({
    name: d.name,
    description: d.description,
    inputSchema: d.inputSchema as InputSchema,
  })),
  ...[...OPERATION_TOOLS.values()].map(({ tool }) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as InputSchema,
  })),
];

const errorResult = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
  isError: true,
});

let migrations: string[] | null = null;

function migrationsSql(): string[] {
  migrations ??= KONS.flatMap((kon) => {
    const dir = join(ROOT, "kons", kon, "migrations");
    return readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .map((f) => readFileSync(join(dir, f), "utf8"));
  });
  return migrations;
}

const asOrganization: MiddlewareHandler = async (c, next) => {
  c.set("user" as never, { id: "to-eval", role: "admin", email: "to@eval.local" } as never);
  await next();
};

let preparedOnce = false;

export interface Environment {
  /** What the tools use: this Kitsuden's API. */
  api: ApiCall;
  /** Direct database query. Only for setup and grading: the agent does not have it. */
  sql<T = Record<string, unknown>>(query: string, params?: unknown[]): Promise<T[]>;
  /** A tool call as the agent makes it: the result, or the error, as the agent reads it. */
  runTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** A tool; throws if it returns an error. For setup and for the oracle. */
  tool(name: string, args: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

export async function createEnvironment(): Promise<Environment> {
  const client = new PGlite();
  for (const sql of migrationsSql()) await client.exec(sql);

  if (!preparedOnce) {
    // Broadcast publishes the overlay state: there are no sockets here.
    setStateTransport({ broadcast() {} });
    setStateStore(createMemoryStateStore());
  }
  // Policies live in a process-wide registry; registering them again changes nothing.
  registerEsportsPolicy();
  registerTierlistPolicy();
  registerBroadcastPolicy();

  const ctx = createTestKonContext({
    db: { instance: drizzle(client) } as never,
    auth: {
      requireAuth: asOrganization,
      optionalAuth: asOrganization,
      requireRole: () => asOrganization,
    } as never,
  });
  const esports = createKonEsports(ctx);
  const tierlist = createKonTierlist(ctx);
  const broadcast = createKonBroadcast(ctx);

  if (!preparedOnce) {
    // For the guide. The shape of the routes is the same in all tests.
    registerKonRouter("kon-esports", "/api/esports", esports);
    registerKonRouter("kon-tierlist", "/api/tierlist", tierlist);
    registerKonRouter("kon-broadcast", "/api/broadcast", broadcast);
    preparedOnce = true;
  }

  const app = new Hono();
  app.onError((err, c) => respondError(c, err));
  app.use("*", asOrganization);
  // Same as in apps/api/src/index.ts.
  app.get("/api/llms.txt", (c) =>
    c.text(
      generateAgentGuide({ baseUrl: "http://localhost:3000/api", routes: konRoutes() }),
      200,
      { "content-type": "text/markdown; charset=utf-8" }
    )
  );
  app.route("/api/esports", esports);
  app.route("/api/tierlist", tierlist);
  app.route("/api/broadcast", broadcast);

  const api: ApiCall = async (path, method = "GET", body) => {
    const res = await app.request(`/api${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      throw new Error(`API ${method} ${path} failed (${res.status}): ${await res.text()}`);
    }
    if (res.status === 204) return null;
    return (res.headers.get("content-type") ?? "").includes("json") ? res.json() : res.text();
  };

  /** What the MCP server does with a call: the kon's operation, or the core's guide. */
  async function runTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const entry = OPERATION_TOOLS.get(name);
    if (!entry) {
      const r = await runDomainTool(name, args, api);
      return r ?? errorResult(`Tool «${name}» is not available.`);
    }
    // The server refuses an argument the schema does not have (lib/operations-mcp.ts).
    const known = Object.keys((entry.tool.inputSchema.properties ?? {}) as Record<string, unknown>);
    const unknown = Object.keys(args ?? {}).filter((k) => !known.includes(k));
    if (unknown.length > 0) {
      return errorResult(`Unknown arguments: ${unknown.join(", ")}. This tool takes: ${known.join(", ")}.`);
    }
    let request;
    try {
      request = requestFromArguments(entry.mountPath, entry.op as never, args ?? {});
    } catch (err) {
      return errorResult((err as Error).message);
    }
    const url = new URL(request.url);
    const res = await app.request(`${url.pathname}${url.search}`, request.init);
    const text = res.status === 204 ? "" : await res.text();
    if (!res.ok) return errorResult(`${res.status}: ${text}`);
    return { content: [{ type: "text", text: text || "{}" }] };
  }

  return {
    api,
    async sql<T>(query: string, params: unknown[] = []) {
      return (await client.query<T>(query, params)).rows;
    },
    runTool,
    async tool(name, args) {
      const r = await runTool(name, args);
      const text = r.content[0].text;
      if (r.isError) throw new Error(`${name}: ${text}`);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    close: () => client.close(),
  };
}
