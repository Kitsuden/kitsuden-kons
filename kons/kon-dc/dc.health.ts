/**
 * kon-dc — Watchtower: is the bot working in a server, and if not, why
 * ============================================================================
 *
 * What a server owner needs when "the bot does nothing": the connection to Discord, what failed and
 * its cause, the channels and roles the bot cannot use, and the feeds that stopped. The engine
 * records it as it works (no polling of Discord for it), and one route answers it all for KTG Bot's
 * Watchtower page.
 *
 *   GET    /api/dc/gateway/state                          the live gateway connection (team)
 *   POST   /api/dc/gateway/state                          a gateway worker reports it (its key)
 *   GET    /api/dc/guilds/:guildId/problems               the server's error log, each with its cause
 *   POST   /api/dc/guilds/:guildId/problems/:id/resolve   mark one fixed
 *   GET    /api/dc/guilds/:guildId/permissions            the last check of channels and roles
 *   POST   /api/dc/guilds/:guildId/permissions/check      check again now (asks Discord)
 *   GET    /api/dc/guilds/:guildId/feeds                  each feed's state
 *   GET    /api/dc/guilds/:guildId/watchtower             all of it in one answer
 *
 * Recording never slows the bot: run counts gather in memory and are written every 30 s; a problem
 * is one upsert (the same problem again within 10 s only counts), written outside the request's
 * transaction. A success of the same source resolves its problem; so does a permission check that no
 * longer finds it, or the staff.
 */

import { AppError, defineOperation, isUuid, type AnyOperation } from "@kitsuden/kon-sdk";
import type { KonContext } from "@kitsuden/shared";
import { and, desc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { z } from "@kitsuden/kon-sdk/zod";

import { GatewayStateReport, Snowflake, type GatewayShardState } from "./dc.contract";
import type { DcDb, DcEngine } from "./dc.engine";
import { KonCallError } from "./dc.kitsuden";
import { StepError, messageOf } from "./dc.modules";
import { brandedApplicationOf } from "./dc.extensions";
import { DiscordApiError } from "./dc.rest";
import { HEALTH_AREAS, dcGatewayWorkers, dcGuildModules, dcHealth, dcKv, dcProblems, type HealthArea } from "./dc.schema";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The same problem again within this window only adds to its count in memory. */
const PROBLEM_THROTTLE_MS = 10_000;
/** A worker that has not reported for this long is not connected. */
const LIVE_MS = 90_000;
/** A problem nobody saw again for a week is closed by itself. */
const STALE_MS = 7 * DAY_MS;
/** Kept this long, then deleted. */
const KEEP_MS = 30 * DAY_MS;
/** The permission check the summary runs by itself when the last one is older. */
const PERMISSIONS_MAX_AGE_MS = 6 * HOUR_MS;
/** Where the last permission check and the last synced command list are kept (dc_kv). */
export const WATCHTOWER_NS = "_watchtower";

// ── Causes ──────────────────────────────────────────────────────────────────────────────────────

export const PROBLEM_CAUSES = [
  "missing-permissions",
  "missing-access",
  "unknown-channel",
  "unknown-role",
  "unknown-message",
  "role-above-bot",
  "role-managed",
  "cannot-dm",
  "bad-token",
  "rate-limited",
  "discord-down",
  "discord-error",
  "not-found",
  "http-error",
  "timeout",
  "not-configured",
  "step-failed",
  "kon-call-failed",
  "gateway-down",
  "gateway-blocked",
  "commands-out-of-sync",
  "failed",
] as const;
export type ProblemCause = (typeof PROBLEM_CAUSES)[number];

/** Causes that stop something from working until a person acts. The rest pass or retry. */
const CRITICAL: ReadonlySet<string> = new Set([
  "missing-permissions",
  "missing-access",
  "unknown-channel",
  "unknown-role",
  "role-above-bot",
  "role-managed",
  "bad-token",
  "gateway-down",
  "gateway-blocked",
]);

const DISCORD_CODES: Record<number, ProblemCause> = {
  50013: "missing-permissions",
  50001: "missing-access",
  10003: "unknown-channel",
  10008: "unknown-message",
  10011: "unknown-role",
  50007: "cannot-dm",
};

const HINTS: Record<ProblemCause, string> = {
  "missing-permissions": "Give the bot's role the permission it lacks, in the channel or in Server Settings → Roles.",
  "missing-access": "The bot cannot see this channel: allow View Channel for its role there.",
  "unknown-channel": "The channel no longer exists: pick another one in the module's settings.",
  "unknown-role": "The role no longer exists: pick another one in the module's settings.",
  "unknown-message": "The message was deleted; the bot forgets it or posts it again on the next run.",
  "role-above-bot": "Drag the bot's role above this role in Server Settings → Roles: a bot can only give roles below its own.",
  "role-managed": "This role belongs to an integration (a bot, boosts): nobody can give it by hand. Pick another one.",
  "cannot-dm": "The member does not accept direct messages from this server.",
  "bad-token": "Discord refused the bot's token: reset it in the Developer Portal and save it again.",
  "rate-limited": "Discord is slowing the bot down; it retries by itself.",
  "discord-down": "Discord had an error on its side; it usually passes by itself.",
  "discord-error": "Discord refused the request: see the message.",
  "not-found": "What the bot looked for is gone: check the module's settings.",
  "http-error": "The site did not answer as expected: check the address, or wait for it to come back.",
  timeout: "It took too long to answer; the bot tries again on the next run.",
  "not-configured": "This needs a key the installation has not set: ask whoever runs the bot.",
  "step-failed": "A step of the blueprint failed: check its settings.",
  "kon-call-failed": "Another part of Kitsuden refused the call: check the bot's agent key and its scopes.",
  "gateway-down": "The bot is not connected to Discord's gateway: events (joins, messages, reactions) do not arrive. Start the gateway worker or check its logs.",
  "gateway-blocked": "Discord refused the connection: see the message (usually an intent to enable in the Developer Portal).",
  "commands-out-of-sync": "The commands changed since they were last published: sync them again.",
  failed: "See the message; the bot tries again next time.",
};

export interface Classified {
  cause: ProblemCause;
  message: string;
  detail: Record<string, unknown>;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A dc_kv value read as text: jsonb holding a JSON string (what `kv.set(key, JSON.stringify(x))` writes). */
function kvJson(text: string): unknown {
  try {
    const once = JSON.parse(text) as unknown;
    return typeof once === "string" ? (JSON.parse(once) as unknown) : once;
  } catch {
    return null;
  }
}

/** What an error was, as a cause the owner can act on. */
export function classify(err: unknown): Classified {
  if (err instanceof DiscordApiError) {
    let code: number | undefined;
    let text: string | undefined;
    try {
      const body = JSON.parse(err.body) as { code?: unknown; message?: unknown };
      if (typeof body.code === "number") code = body.code;
      if (typeof body.message === "string") text = body.message;
    } catch {
      /* not JSON */
    }
    const cause: ProblemCause =
      (code !== undefined ? DISCORD_CODES[code] : undefined) ??
      (err.status === 401
        ? "bad-token"
        : err.status === 403
          ? "missing-permissions"
          : err.status === 404
            ? "not-found"
            : err.status === 429
              ? "rate-limited"
              : err.status >= 500
                ? "discord-down"
                : "discord-error");
    const channelId = /\/channels\/(\d{15,20})/.exec(err.route)?.[1];
    const roleId = /\/roles\/(\d{15,20})/.exec(err.route)?.[1];
    return {
      cause,
      message: clip(`Discord answered ${err.status}${code !== undefined ? ` (${code})` : ""}${text ? `: ${text}` : ""} on ${err.route}`, 500),
      detail: { status: err.status, ...(code !== undefined ? { code } : {}), route: err.route, ...(channelId ? { channelId } : {}), ...(roleId ? { roleId } : {}) },
    };
  }
  if (err instanceof StepError) return { cause: "step-failed", message: clip(err.message, 500), detail: {} };
  if (err instanceof KonCallError) return { cause: "kon-call-failed", message: clip(err.message, 500), detail: {} };
  const message = clip(messageOf(err) || "Unknown error", 500);
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return { cause: "timeout", message, detail: {} };
  const http = /answered (\d{3})/.exec(message);
  if (http) return { cause: "http-error", message, detail: { status: Number(http[1]) } };
  return { cause: "failed", message, detail: {} };
}

export const hintFor = (cause: string): string => HINTS[cause as ProblemCause] ?? HINTS.failed;
export const severityOf = (cause: string): "critical" | "warning" => (CRITICAL.has(cause) ? "critical" : "warning");

// ── The recorder ────────────────────────────────────────────────────────────────────────────────

export interface ProblemInput {
  area: HealthArea;
  source: string;
  error?: unknown;
  cause?: string;
  message?: string;
  hint?: string;
  detail?: Record<string, unknown>;
}

export interface HealthDeps {
  db: () => DcDb;
  /** Runs `fn` as the system, outside the request's transaction: writes nobody waits for. */
  run: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Runs `fn` as the system where the caller is (inside a request, in its transaction): writes the
   * caller awaits. Awaiting a `run` from inside a request would wait on a second connection while
   * the request holds one, which with one connection (PGlite) or a full pool never ends.
   */
  here: <T>(fn: () => Promise<T>) => Promise<T>;
  now: () => Date;
  logger: KonContext["logger"];
}

export function createHealth(d: HealthDeps) {
  const counts = new Map<string, { guildId: string; hour: number; area: string; ok: number; failed: number }>();
  const pending = new Set<Promise<unknown>>();
  const written = new Map<string, { at: number; extra: number; guildId: string; area: string; source: string; cause: string }>();
  /** Per server, the `area|source` with an open problem, loaded the first time a success asks. */
  const open = new Map<string, Set<string>>();

  function track(p: Promise<unknown>): void {
    const q: Promise<unknown> = p
      .catch((err) => d.logger.warn("Discord: Watchtower could not write", { message: messageOf(err) }))
      .finally(() => pending.delete(q));
    pending.add(q);
  }

  /** One run of `area` in a server went well or failed: the health % and "failed in 24 h". */
  function outcome(guildId: string, area: string, ok: boolean): void {
    if (!guildId) return;
    const hour = Math.floor(d.now().getTime() / HOUR_MS);
    const key = `${guildId}|${hour}|${area}`;
    const c = counts.get(key) ?? { guildId, hour, area, ok: 0, failed: 0 };
    if (ok) c.ok++;
    else c.failed++;
    counts.set(key, c);
  }

  function report(guildId: string, p: ProblemInput): void {
    if (!guildId) return;
    const c = p.error === undefined ? { cause: "failed" as const, message: "", detail: {} } : classify(p.error);
    const cause = clip(p.cause ?? c.cause, 32);
    const message = clip(p.message ?? (c.message || cause), 500);
    const hint = clip(p.hint ?? hintFor(cause), 300);
    const detail = { ...c.detail, ...(p.detail ?? {}) };
    const source = clip(p.source, 120);
    const key = `${guildId}|${p.area}|${source}|${cause}`;
    const now = d.now();
    open.get(guildId)?.add(`${p.area}|${source}`);
    const w = written.get(key);
    if (w && now.getTime() - w.at < PROBLEM_THROTTLE_MS) {
      w.extra++;
      return;
    }
    written.set(key, { at: now.getTime(), extra: 0, guildId, area: p.area, source, cause });
    const at = now.toISOString();
    track(
      d.run(() =>
        d.db().execute(sql`
          INSERT INTO dc_problems (guild_id, area, source, cause, message, hint, detail, count, first_at, last_at)
          SELECT ${guildId}, ${p.area}, ${source}, ${cause}, ${message}, ${hint}, ${JSON.stringify(detail)}::jsonb, 1, ${at}::timestamptz, ${at}::timestamptz
          WHERE EXISTS (SELECT 1 FROM dc_guilds WHERE id = ${guildId})
          ON CONFLICT ON CONSTRAINT dc_problems_key DO UPDATE SET
            message = EXCLUDED.message,
            hint = EXCLUDED.hint,
            detail = EXCLUDED.detail,
            last_at = EXCLUDED.last_at,
            count = CASE WHEN dc_problems.resolved_at IS NULL THEN dc_problems.count + 1 ELSE 1 END,
            first_at = CASE WHEN dc_problems.resolved_at IS NULL THEN dc_problems.first_at ELSE EXCLUDED.first_at END,
            resolved_at = NULL`)
      )
    );
  }

  /** The same source worked: its open problems in that area are resolved. */
  function clear(guildId: string, area: string, source: string): void {
    if (!guildId) return;
    const k = `${area}|${clip(source, 120)}`;
    const known = open.get(guildId);
    if (known && !known.has(k)) return;
    track(
      d.run(async () => {
        let keys = open.get(guildId);
        if (!keys) {
          const rows = await d
            .db()
            .select({ area: dcProblems.area, source: dcProblems.source })
            .from(dcProblems)
            .where(and(eq(dcProblems.guildId, guildId), isNull(dcProblems.resolvedAt)));
          keys = new Set(rows.map((r) => `${r.area}|${r.source}`));
          // A report made while this read ran is kept.
          for (const extra of open.get(guildId) ?? []) keys.add(extra);
          open.set(guildId, keys);
        }
        if (!keys.has(k)) return;
        keys.delete(k);
        for (const [wk, w] of written) if (w.guildId === guildId && `${w.area}|${w.source}` === k) written.delete(wk);
        await d
          .db()
          .update(dcProblems)
          .set({ resolvedAt: d.now() })
          .where(and(eq(dcProblems.guildId, guildId), eq(dcProblems.area, area as HealthArea), eq(dcProblems.source, clip(source, 120)), isNull(dcProblems.resolvedAt)));
      })
    );
  }

  /**
   * Writes the gathered counts (and the repeats the throttle held back). `here`: in the caller's
   * transaction (a Watchtower route that reads them next); otherwise apart from any request. A failure
   * is logged, never thrown: Watchtower must not break what it watches.
   */
  async function flush(where: "here" | "apart" = "apart"): Promise<void> {
    const rows = [...counts.values()];
    counts.clear();
    const extras = [...written.values()].filter((w) => w.extra > 0).map((w) => ({ ...w }));
    for (const w of written.values()) w.extra = 0;
    if (!rows.length && !extras.length) return;
    const runner = where === "here" ? d.here : d.run;
    await runner(async () => {
      for (const r of rows) {
        await d.db().execute(sql`
          INSERT INTO dc_health (guild_id, hour, area, ok, failed)
          SELECT ${r.guildId}, ${r.hour}, ${r.area}, ${r.ok}, ${r.failed}
          WHERE EXISTS (SELECT 1 FROM dc_guilds WHERE id = ${r.guildId})
          ON CONFLICT (guild_id, hour, area) DO UPDATE SET ok = dc_health.ok + EXCLUDED.ok, failed = dc_health.failed + EXCLUDED.failed`);
      }
      for (const w of extras) {
        await d
          .db()
          .update(dcProblems)
          .set({ count: sql`${dcProblems.count} + ${w.extra}` })
          .where(and(eq(dcProblems.guildId, w.guildId), eq(dcProblems.area, w.area as HealthArea), eq(dcProblems.source, w.source), eq(dcProblems.cause, w.cause), isNull(dcProblems.resolvedAt)));
      }
    }).catch((err) => d.logger.warn("Discord: Watchtower counts not written", { message: messageOf(err) }));
  }

  /** Waits for every write started so far, then flushes. For reads that must see them, and tests. */
  async function settled(): Promise<void> {
    while (pending.size) await Promise.all([...pending]);
    await flush();
  }

  /** Old counts and old resolved problems go; problems nobody saw for a week close. */
  async function prune(): Promise<void> {
    const now = d.now().getTime();
    await d.here(async () => {
      await d.db().delete(dcHealth).where(lt(dcHealth.hour, Math.floor((now - KEEP_MS) / HOUR_MS)));
      await d
        .db()
        .update(dcProblems)
        .set({ resolvedAt: new Date(now) })
        .where(and(isNull(dcProblems.resolvedAt), lt(dcProblems.lastAt, new Date(now - STALE_MS))));
      await d.db().delete(dcProblems).where(and(isNotNull(dcProblems.resolvedAt), lt(dcProblems.resolvedAt, new Date(now - KEEP_MS))));
      await d.db().delete(dcGatewayWorkers).where(lt(dcGatewayWorkers.reportedAt, new Date(now - DAY_MS)));
    });
    open.clear();
  }

  /**
   * Replaces the open problems of one area with `found` (a check that sees the whole picture, like
   * the permission check): new ones open, ones no longer found are resolved.
   */
  async function replace(guildId: string, area: HealthArea, found: Array<Omit<ProblemInput, "area" | "error"> & { cause: string; message: string }>): Promise<void> {
    const now = d.now();
    await d.here(async () => {
      const keep = new Set(found.map((f) => `${clip(f.source, 120)}|${f.cause}`));
      const openRows = await d
        .db()
        .select({ id: dcProblems.id, source: dcProblems.source, cause: dcProblems.cause })
        .from(dcProblems)
        .where(and(eq(dcProblems.guildId, guildId), eq(dcProblems.area, area), isNull(dcProblems.resolvedAt)));
      for (const r of openRows) {
        if (!keep.has(`${r.source}|${r.cause}`)) await d.db().update(dcProblems).set({ resolvedAt: now }).where(eq(dcProblems.id, r.id));
      }
      for (const f of found) {
        const source = clip(f.source, 120);
        await d.db().execute(sql`
          INSERT INTO dc_problems (guild_id, area, source, cause, message, hint, detail, count, first_at, last_at)
          SELECT ${guildId}, ${area}, ${source}, ${f.cause}, ${clip(f.message, 500)}, ${clip(f.hint ?? hintFor(f.cause), 300)}, ${JSON.stringify(f.detail ?? {})}::jsonb, 1, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz
          WHERE EXISTS (SELECT 1 FROM dc_guilds WHERE id = ${guildId})
          ON CONFLICT ON CONSTRAINT dc_problems_key DO UPDATE SET
            message = EXCLUDED.message, hint = EXCLUDED.hint, detail = EXCLUDED.detail, last_at = EXCLUDED.last_at,
            first_at = CASE WHEN dc_problems.resolved_at IS NULL THEN dc_problems.first_at ELSE EXCLUDED.first_at END,
            resolved_at = NULL`);
      }
    });
    open.delete(guildId);
  }

  /** What a gateway worker said: kept per worker, the shards in JSON. */
  async function reportGateway(r: GatewayStateReport): Promise<void> {
    const now = d.now();
    const values = {
      workerId: r.workerId,
      kind: r.kind,
      version: r.version,
      shardCount: r.shardCount,
      shards: r.shards,
      forwarded: r.forwarded,
      dropped: r.dropped,
      pending: r.pending,
      lastBatchOkAt: r.lastBatchOkAt && !Number.isNaN(Date.parse(r.lastBatchOkAt)) ? new Date(r.lastBatchOkAt) : null,
      reportedAt: now,
      guildId: null,
    };
    await d.here(() => d.db().insert(dcGatewayWorkers).values(values).onConflictDoUpdate({ target: dcGatewayWorkers.workerId, set: values }));
    // Each branded bot's session is a row of its own, read by its server's Watchtower. One row per
    // bot: two sessions of the same application in one report would give the same key twice in one
    // INSERT … ON CONFLICT, which Postgres refuses (a 500). The last one reported wins.
    const byApp = new Map((r.branded ?? []).map((b) => [b.applicationId, b] as const));
    const branded = [...byApp.values()].map((b) => ({
      ...values,
      workerId: `${r.workerId.slice(0, 58)}/${b.applicationId}`,
      shardCount: 1,
      shards: [b.shard],
      forwarded: b.forwarded,
      dropped: 0,
      pending: 0,
      guildId: b.guildId,
    }));
    for (let i = 0; i < branded.length; i += 200) {
      const chunk = branded.slice(i, i + 200);
      await d.here(() =>
        d
          .db()
          .insert(dcGatewayWorkers)
          .values(chunk)
          .onConflictDoUpdate({
            target: dcGatewayWorkers.workerId,
            set: {
              shardCount: sql`excluded.shard_count`,
              shards: sql`excluded.shards`,
              forwarded: sql`excluded.forwarded`,
              lastBatchOkAt: sql`excluded.last_batch_ok_at`,
              reportedAt: sql`excluded.reported_at`,
              guildId: sql`excluded.guild_id`,
              version: sql`excluded.version`,
            },
          })
      );
    }
  }

  /** Drops this process's memory of a server's open problems (after the staff closed one by hand). */
  function forget(guildId: string): void {
    open.delete(guildId);
    for (const [k, w] of written) if (w.guildId === guildId) written.delete(k);
  }

  return { outcome, report, clear, flush, settled, prune, replace, reportGateway, forget };
}

export type Health = ReturnType<typeof createHealth>;

// ── Gateway state ───────────────────────────────────────────────────────────────────────────────

export interface GatewayView {
  live: boolean;
  /** Who holds the connection: the Go worker, the API's own worker, or nobody reporting. */
  worker: "go" | "api" | null;
  version: string | null;
  reportedAt: string | null;
  shardCount: number | null;
  shards: GatewayShardState[];
  latencyMs: number | null;
  forwarded: number;
  dropped: number;
  pending: number;
  lastBatchOkAt: string | null;
}

/**
 * The connection as the workers that reported in the last 90 s describe it: the installation's bot,
 * or (`guildId`) the session of that server's own branded bot.
 */
export async function gatewayView(db: DcDb, now: Date, guildId?: string): Promise<GatewayView> {
  const rows = await db
    .select()
    .from(dcGatewayWorkers)
    .where(guildId ? eq(dcGatewayWorkers.guildId, guildId) : isNull(dcGatewayWorkers.guildId))
    .orderBy(desc(dcGatewayWorkers.reportedAt));
  const fresh = rows.filter((r) => now.getTime() - r.reportedAt.getTime() <= LIVE_MS);
  const latest = rows[0] ?? null;
  const use = fresh.length ? fresh : [];
  const shards = use.flatMap((r) => r.shards).sort((a, b) => a.id - b.id);
  const latencies = shards.map((s) => s.latencyMs).filter((n): n is number => typeof n === "number");
  const batches = use.map((r) => r.lastBatchOkAt?.getTime() ?? 0).filter(Boolean);
  return {
    live: use.length > 0,
    worker: (fresh[0] ?? latest)?.kind ?? null,
    version: (fresh[0] ?? latest)?.version ?? null,
    reportedAt: latest?.reportedAt.toISOString() ?? null,
    shardCount: (fresh[0] ?? latest)?.shardCount ?? null,
    shards,
    latencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    forwarded: use.reduce((a, r) => a + Number(r.forwarded), 0),
    dropped: use.reduce((a, r) => a + Number(r.dropped), 0),
    pending: use.reduce((a, r) => a + r.pending, 0),
    lastBatchOkAt: batches.length ? new Date(Math.max(...batches)).toISOString() : null,
  };
}

/** Discord's rule: a server's events come on shard (guild_id >> 22) % shard_count. */
export function shardOf(guildId: string, shardCount: number): number {
  return Number((BigInt(guildId) >> 22n) % BigInt(Math.max(1, shardCount)));
}

// ── Permissions ─────────────────────────────────────────────────────────────────────────────────

const P = {
  administrator: 1n << 3n,
  manageChannels: 1n << 4n,
  addReactions: 1n << 6n,
  viewChannel: 1n << 10n,
  sendMessages: 1n << 11n,
  manageMessages: 1n << 13n,
  embedLinks: 1n << 14n,
  attachFiles: 1n << 15n,
  readMessageHistory: 1n << 16n,
  connect: 1n << 20n,
  moveMembers: 1n << 24n,
  manageRoles: 1n << 28n,
} as const;
type PermName = keyof typeof P;
const PERM_LABEL: Record<PermName, string> = {
  administrator: "Administrator",
  manageChannels: "Manage Channels",
  addReactions: "Add Reactions",
  viewChannel: "View Channel",
  sendMessages: "Send Messages",
  manageMessages: "Manage Messages",
  embedLinks: "Embed Links",
  attachFiles: "Attach Files",
  readMessageHistory: "Read Message History",
  connect: "Connect",
  moveMembers: "Move Members",
  manageRoles: "Manage Roles",
};

const big = (v: string | undefined | null) => {
  try {
    return BigInt(v ?? "0");
  } catch {
    return 0n;
  }
};

type Overwrite = { id: string; type: 0 | 1; allow: string; deny: string };

/** Discord's permission algorithm: base from the roles, then @everyone, role and member overwrites. */
export function permissionsIn(
  guildId: string,
  memberId: string,
  memberRoles: string[],
  rolePerms: Map<string, bigint>,
  overwrites: Overwrite[]
): bigint {
  let base = rolePerms.get(guildId) ?? 0n;
  for (const r of memberRoles) base |= rolePerms.get(r) ?? 0n;
  if (base & P.administrator) return ~0n;
  const everyone = overwrites.find((o) => o.type === 0 && o.id === guildId);
  if (everyone) base = (base & ~big(everyone.deny)) | big(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const o of overwrites) {
    if (o.type === 0 && o.id !== guildId && memberRoles.includes(o.id)) {
      allow |= big(o.allow);
      deny |= big(o.deny);
    }
  }
  base = (base & ~deny) | allow;
  const member = overwrites.find((o) => o.type === 1 && o.id === memberId);
  if (member) base = (base & ~big(member.deny)) | big(member.allow);
  return base;
}

const TEXT_KINDS = new Set([0, 5, 15, 16]);
const VOICE_KINDS = new Set([2, 13]);
const CATEGORY = 4;
const KIND_NAME: Record<number, string> = { 0: "text", 2: "voice", 4: "category", 5: "announcement", 13: "stage", 15: "forum", 16: "media" };

/** What a channel must allow, by what it is and what the bot does in it. */
function needsOf(type: number, hasPanel: boolean): PermName[] {
  if (VOICE_KINDS.has(type) || type === CATEGORY) return ["viewChannel", "manageChannels"];
  return hasPanel ? ["viewChannel", "sendMessages", "embedLinks", "readMessageHistory"] : ["viewChannel", "sendMessages", "embedLinks"];
}

/** The channel and role ids a module's settings name: keys that say channel/category or role. */
export function referencedIds(config: unknown): { channels: Set<string>; roles: Set<string> } {
  const channels = new Set<string>();
  const roles = new Set<string>();
  const walk = (value: unknown, key: string, depth: number) => {
    if (depth > 8) return;
    if (typeof value === "string") {
      if (!/^\d{15,20}$/.test(value)) return;
      if (/channel|category/i.test(key)) channels.add(value);
      else if (/role/i.test(key)) roles.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const v of value) walk(v, key, depth + 1);
      return;
    }
    if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, k, depth + 1);
  };
  walk(config, "", 0);
  return { channels, roles };
}

export const ChannelCheck = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  usedBy: z.array(z.string()).describe("Modules (and `panel:<module>`) that use this channel; empty = the bot does nothing here"),
  canView: z.boolean(),
  canSend: z.boolean(),
  canEmbed: z.boolean(),
  missing: z.array(z.string()).describe("Permissions the bot needs here and lacks (only for channels it uses)"),
});
export const RoleCheck = z.object({
  id: z.string(),
  name: z.string(),
  position: z.number().int(),
  usedBy: z.array(z.string()),
  problem: z.enum(["above-bot", "managed", "missing"]).nullable(),
});
export const PermissionReport = z.object({
  checkedAt: z.string(),
  botUserId: z.string(),
  administrator: z.boolean().describe("The bot has Administrator: every channel allows everything"),
  manageRoles: z.boolean(),
  botTopRole: z.object({ id: z.string(), name: z.string(), position: z.number().int() }).nullable(),
  channels: z.array(ChannelCheck),
  roles: z.array(RoleCheck),
  problems: z.number().int(),
});
export type PermissionReport = z.output<typeof PermissionReport>;

export interface PermissionInput {
  guildId: string;
  botUserId: string;
  botRoles: string[];
  roles: Array<{ id: string; name: string; permissions: string; position: number; managed: boolean }>;
  channels: Array<{ id: string; name: string; type: number; overwrites: Overwrite[] }>;
  /** Module id → its settings. */
  modules: Array<{ id: string; config: unknown }>;
  /** Channels where live panels are. */
  panels: Array<{ channelId: string; moduleId: string }>;
  now: Date;
}

/** The check, without Discord: what each used channel and role lacks, and the problems to open. */
export function checkPermissions(i: PermissionInput): { report: PermissionReport; problems: Array<{ source: string; cause: string; message: string; detail: Record<string, unknown> }> } {
  const rolePerms = new Map(i.roles.map((r) => [r.id, big(r.permissions)]));
  const base = permissionsIn(i.guildId, i.botUserId, i.botRoles, rolePerms, []);
  const administrator = (base & P.administrator) === P.administrator || base === ~0n;
  const manageRoles = administrator || (base & P.manageRoles) === P.manageRoles;
  const botRoles = i.roles.filter((r) => i.botRoles.includes(r.id)).sort((a, b) => b.position - a.position);
  const top = botRoles[0] ?? null;

  const chUse = new Map<string, Set<string>>();
  const roleUse = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, id: string, who: string) => (m.get(id) ?? m.set(id, new Set()).get(id)!).add(who);
  for (const m of i.modules) {
    const refs = referencedIds(m.config);
    refs.channels.forEach((c) => add(chUse, c, m.id));
    refs.roles.forEach((r) => add(roleUse, r, m.id));
  }
  const panelChannels = new Set(i.panels.map((p) => p.channelId));
  for (const p of i.panels) add(chUse, p.channelId, `panel:${p.moduleId}`);

  const problems: Array<{ source: string; cause: string; message: string; detail: Record<string, unknown> }> = [];
  const channels = i.channels
    .filter((c) => TEXT_KINDS.has(c.type) || VOICE_KINDS.has(c.type) || c.type === CATEGORY)
    .map((c) => {
      const perms = permissionsIn(i.guildId, i.botUserId, i.botRoles, rolePerms, c.overwrites);
      const has = (p: PermName) => (perms & P[p]) === P[p];
      const usedBy = [...(chUse.get(c.id) ?? [])].sort();
      const missing = usedBy.length ? needsOf(c.type, panelChannels.has(c.id)).filter((p) => !has(p)) : [];
      if (missing.length) {
        const labels = missing.map((p) => PERM_LABEL[p]);
        problems.push({
          source: `channel:${c.id}`,
          cause: missing.includes("viewChannel") ? "missing-access" : "missing-permissions",
          message: clip(`The bot lacks ${labels.join(", ")} in #${c.name} (used by ${usedBy.join(", ")})`, 500),
          detail: { channelId: c.id, channelName: c.name, missing: labels, usedBy },
        });
      }
      return { id: c.id, name: c.name, kind: KIND_NAME[c.type] ?? "other", usedBy, canView: has("viewChannel"), canSend: has("sendMessages"), canEmbed: has("embedLinks"), missing: missing.map((p) => PERM_LABEL[p]) };
    });
  const known = new Set(i.channels.map((c) => c.id));
  for (const [id, who] of chUse) {
    if (known.has(id)) continue;
    const usedBy = [...who].sort();
    problems.push({ source: `channel:${id}`, cause: "unknown-channel", message: `A channel the settings name no longer exists (used by ${usedBy.join(", ")})`, detail: { channelId: id, usedBy } });
  }

  const roleById = new Map(i.roles.map((r) => [r.id, r]));
  const roles: PermissionReport["roles"] = [];
  for (const [id, who] of roleUse) {
    if (id === i.guildId) continue;
    const usedBy = [...who].sort();
    const r = roleById.get(id);
    if (!r) {
      roles.push({ id, name: "", position: -1, usedBy, problem: "missing" });
      problems.push({ source: `role:${id}`, cause: "unknown-role", message: `A role the settings name no longer exists (used by ${usedBy.join(", ")})`, detail: { roleId: id, usedBy } });
      continue;
    }
    const problem = r.managed ? "managed" : !administrator && top && r.position >= top.position ? "above-bot" : !top && !administrator ? "above-bot" : null;
    roles.push({ id, name: r.name, position: r.position, usedBy, problem });
    if (problem === "managed") problems.push({ source: `role:${id}`, cause: "role-managed", message: `@${r.name} belongs to an integration: the bot cannot give it`, detail: { roleId: id, roleName: r.name, usedBy } });
    if (problem === "above-bot") {
      problems.push({ source: `role:${id}`, cause: "role-above-bot", message: `@${r.name} is above the bot's highest role${top ? ` (@${top.name})` : ""}: the bot cannot give or remove it`, detail: { roleId: id, roleName: r.name, botRoleId: top?.id ?? null, usedBy } });
    }
  }
  if (roleUse.size && !manageRoles) {
    problems.push({ source: "guild:manage-roles", cause: "missing-permissions", message: "The modules give roles, but the bot lacks Manage Roles", detail: { missing: ["Manage Roles"] } });
  }
  roles.sort((a, b) => b.position - a.position);

  return {
    report: {
      checkedAt: i.now.toISOString(),
      botUserId: i.botUserId,
      administrator,
      manageRoles,
      botTopRole: top ? { id: top.id, name: top.name, position: top.position } : null,
      channels,
      roles,
      problems: problems.length,
    },
    problems,
  };
}

// ── Feeds ───────────────────────────────────────────────────────────────────────────────────────

/** What the feeds module writes for each feed after each check (`status:<feedId>` in its kv). */
export const FeedStatus = z.object({
  state: z.enum(["ok", "failing", "not-configured"]),
  lastCheckAt: z.string(),
  lastOkAt: z.string().nullable(),
  lastPostAt: z.string().nullable(),
  failures: z.number().int().describe("Checks in a row that failed"),
  error: z.string().nullable(),
  cause: z.string().nullable(),
});
export type FeedStatus = z.output<typeof FeedStatus>;

export const FeedState = z.object({
  id: z.string(),
  kind: z.string(),
  source: z.string(),
  channelId: z.string(),
  state: z.enum(["ok", "failing", "not-configured", "waiting"]).describe("waiting: not checked yet"),
  lastCheckAt: z.string().nullable(),
  lastOkAt: z.string().nullable(),
  lastPostAt: z.string().nullable(),
  failures: z.number().int(),
  error: z.string().nullable(),
  cause: z.string().nullable(),
});

async function feedStates(db: DcDb, guildId: string): Promise<{ on: boolean; everyMinutes: number | null; feeds: Array<z.output<typeof FeedState>> }> {
  const [row] = await db
    .select({ config: dcGuildModules.config, enabled: dcGuildModules.enabled })
    .from(dcGuildModules)
    .where(and(eq(dcGuildModules.guildId, guildId), eq(dcGuildModules.moduleId, "feeds")))
    .limit(1);
  const config = (row?.config ?? {}) as { feeds?: Array<{ id: string; kind: string; source: string; channelId: string }>; everyMinutes?: number };
  const list = Array.isArray(config.feeds) ? config.feeds : [];
  const kv = await db
    .select({ key: dcKv.key, value: sql<string>`${dcKv.value}::text` })
    .from(dcKv)
    .where(and(eq(dcKv.guildId, guildId), eq(dcKv.namespace, "feeds"), sql`${dcKv.key} LIKE 'status:%'`));
  const statuses = new Map<string, FeedStatus>();
  for (const r of kv) {
    // Unreadable: treated as not checked.
    const parsed = FeedStatus.safeParse(kvJson(r.value));
    if (parsed.success) statuses.set(r.key.slice("status:".length), parsed.data);
  }
  return {
    on: !!row?.enabled,
    everyMinutes: typeof config.everyMinutes === "number" ? config.everyMinutes : row ? 10 : null,
    feeds: list.map((f) => {
      const s = statuses.get(f.id);
      return {
        id: f.id,
        kind: f.kind,
        source: f.source,
        channelId: f.channelId,
        state: s?.state ?? "waiting",
        lastCheckAt: s?.lastCheckAt ?? null,
        lastOkAt: s?.lastOkAt ?? null,
        lastPostAt: s?.lastPostAt ?? null,
        failures: s?.failures ?? 0,
        error: s?.error ?? null,
        cause: s?.cause ?? null,
      };
    }),
  };
}

// ── The operations ──────────────────────────────────────────────────────────────────────────────

const Problem = z.object({
  id: z.string().nullable().describe("null for a problem worked out now (the gateway, the command sync), not stored"),
  area: z.enum(HEALTH_AREAS),
  source: z.string().describe("What failed: `command:/rank`, `feed:<id>`, `channel:<id>`, `role:<id>`…"),
  cause: z.string().describe("missing-permissions, missing-access, unknown-channel, role-above-bot, http-error…"),
  severity: z.enum(["critical", "warning"]).describe("critical: something stays broken until someone acts"),
  message: z.string().describe("What happened, as the bot saw it"),
  hint: z.string().nullable().describe("How to fix it"),
  detail: z.record(z.string(), z.unknown()).describe("channelId, roleId, missing permissions… for a button that takes the owner there"),
  count: z.number().int(),
  firstAt: z.string(),
  lastAt: z.string(),
  resolvedAt: z.string().nullable(),
});
type ProblemOut = z.output<typeof Problem>;

const problemOut = (r: typeof dcProblems.$inferSelect): ProblemOut => ({
  id: r.id,
  area: r.area,
  source: r.source,
  cause: r.cause,
  severity: severityOf(r.cause),
  message: r.message,
  hint: r.hint,
  detail: r.detail ?? {},
  count: r.count,
  firstAt: r.firstAt.toISOString(),
  lastAt: r.lastAt.toISOString(),
  resolvedAt: r.resolvedAt?.toISOString() ?? null,
});

const GatewayOut = z.object({
  live: z.boolean().describe("A worker reported in the last 90 s"),
  worker: z.enum(["go", "api"]).nullable(),
  version: z.string().nullable(),
  reportedAt: z.string().nullable(),
  shardCount: z.number().int().nullable(),
  shards: z.array(
    z.object({
      id: z.number().int(),
      status: z.enum(["ready", "connecting", "blocked", "stopped"]),
      latencyMs: z.number().int().nullable(),
      reconnects: z.number().int(),
      guilds: z.number().int().nullable(),
      problem: z.string().nullable(),
    })
  ),
  latencyMs: z.number().int().nullable().describe("Heartbeat round trip to Discord, averaged over the shards"),
  forwarded: z.number().int(),
  dropped: z.number().int(),
  pending: z.number().int(),
  lastBatchOkAt: z.string().nullable(),
});

const CATEGORY_IDS = ["connection", "commands", "permissions", "feeds", "schedule", "ai", "sync"] as const;
const Category = z.object({
  id: z.enum(CATEGORY_IDS),
  status: z.enum(["ok", "warning", "critical", "off", "unknown"]).describe("off: nothing of this kind is switched on · unknown: not measured yet"),
  problems: z.number().int(),
  note: z.string().nullable().describe("One line for the tile: `Connected · 42 ms`, `3 feeds`, `Never checked`…"),
});

const Watchtower = z.object({
  guildId: z.string(),
  generatedAt: z.string(),
  status: z.enum(["ok", "warning", "critical"]),
  health: z.object({
    percent: z.number().nullable().describe("Share of commands, events, schedules, feeds and panel redraws that went well in the window; null without runs"),
    ok: z.number().int(),
    failed: z.number().int(),
    windowHours: z.number().int(),
  }),
  activeProblems: z.number().int(),
  failedCommands24h: z.number().int(),
  latencyMs: z.number().int().nullable(),
  gateway: GatewayOut.extend({ shard: z.number().int().nullable().describe("The shard this server's events come on") }),
  categories: z.array(Category),
  problems: z.array(Problem).describe("Open problems, critical first, then the most recent (50 at most)"),
  permissionsCheckedAt: z.string().nullable(),
  commandsSynced: z.boolean().nullable().describe("The commands in Discord are the ones the modules declare; null when never synced from here"),
});

export interface HealthOpsDeps {
  db: DcDb;
  team: (action: "view" | "create" | "update" | "delete") => { policy: { resource: string; action: string } };
  now: () => Date;
  guildOr404: (guildId: string) => Promise<{ id: string; name: string }>;
  engine: DcEngine;
  asSystem: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function healthOperations({ db, team, now, guildOr404, engine, asSystem }: HealthOpsDeps): AnyOperation[] {
  const GuildParam = z.object({ guildId: Snowflake.describe("Discord server id") });
  const NO_MCP_WORKER = { exclude: "For the gateway worker process, not for agents" } as const;

  async function lastPermissions(guildId: string): Promise<PermissionReport | null> {
    const [row] = await db
      .select({ value: sql<string>`${dcKv.value}::text` })
      .from(dcKv)
      .where(and(eq(dcKv.guildId, guildId), eq(dcKv.namespace, WATCHTOWER_NS), eq(dcKv.key, "permissions")))
      .limit(1);
    if (!row) return null;
    const parsed = PermissionReport.safeParse(kvJson(row.value));
    return parsed.success ? parsed.data : null;
  }

  async function summary(guildId: string): Promise<z.output<typeof Watchtower>> {
    await engine.health.flush("here");
    const at = now();
    let permissions = await lastPermissions(guildId);
    if (!permissions || at.getTime() - Date.parse(permissions.checkedAt) > PERMISSIONS_MAX_AGE_MS) {
      // Reading Discord, not changing it: a page that opens shows a check no older than 6 h.
      permissions = await engine.checkPermissions(guildId).catch(() => permissions);
    }

    const since = Math.floor((at.getTime() - DAY_MS) / HOUR_MS);
    const perArea = await db
      .select({ area: dcHealth.area, ok: sql<number>`sum(${dcHealth.ok})::int`, failed: sql<number>`sum(${dcHealth.failed})::int` })
      .from(dcHealth)
      .where(and(eq(dcHealth.guildId, guildId), gte(dcHealth.hour, since)))
      .groupBy(dcHealth.area);
    const counted = perArea.filter((r) => ["commands", "events", "schedule", "feeds", "panels", "ai"].includes(r.area));
    const ok = counted.reduce((a, r) => a + Number(r.ok), 0);
    const failed = counted.reduce((a, r) => a + Number(r.failed), 0);
    const failedCommands24h = perArea.filter((r) => r.area === "commands").reduce((a, r) => a + Number(r.failed), 0);

    const stored = (
      await db
        .select()
        .from(dcProblems)
        .where(and(eq(dcProblems.guildId, guildId), isNull(dcProblems.resolvedAt), gte(dcProblems.lastAt, new Date(at.getTime() - STALE_MS))))
        .orderBy(desc(dcProblems.lastAt))
        .limit(200)
    ).map(problemOut);

    // Worked out now, never stored: the connection and the command sync.
    const derived: ProblemOut[] = [];
    const nowIso = at.toISOString();
    // A server with its own (branded) bot gets its events through that bot's session.
    const branded = brandedApplicationOf(guildId);
    const gw = await gatewayView(db, at, branded ? guildId : undefined);
    const active = await asSystem(() => engine.activeModules(guildId));
    const needsEvents = active.some((a) => a.module.events.length > 0);
    const shard = gw.shardCount ? shardOf(guildId, gw.shardCount) : null;
    const myShard = shard === null ? null : (gw.shards.find((s) => s.id === shard) ?? null);
    const derive = (area: HealthArea, source: string, cause: ProblemCause, message: string, detail: Record<string, unknown> = {}) =>
      derived.push({ id: null, area, source, cause, severity: severityOf(cause), message, hint: hintFor(cause), detail, count: 1, firstAt: nowIso, lastAt: nowIso, resolvedAt: null });
    if (needsEvents && !gw.live) {
      derive(
        "connection",
        "gateway",
        "gateway-down",
        branded
          ? gw.reportedAt
            ? `The session of this server's own bot has not reported since ${gw.reportedAt}`
            : "No gateway worker has opened a session for this server's own bot"
          : gw.reportedAt
            ? `No gateway worker has reported since ${gw.reportedAt}`
            : "No gateway worker has ever reported",
        { modules: active.filter((a) => a.module.events.length > 0).map((a) => a.module.id), ...(branded ? { applicationId: branded } : {}) }
      );
    } else if (gw.live && myShard && (myShard.status === "blocked" || myShard.status === "stopped")) {
      derive("connection", `shard:${myShard.id}`, myShard.status === "stopped" && /4004|token/i.test(myShard.problem ?? "") ? "bad-token" : "gateway-blocked", myShard.problem ?? `Shard ${myShard.id} is ${myShard.status}`, { shard: myShard.id });
    }

    let commandsSynced: boolean | null = null;
    try {
      const [syncedRow] = await db
        .select({ value: sql<string>`${dcKv.value}::text` })
        .from(dcKv)
        .where(and(eq(dcKv.guildId, guildId), eq(dcKv.namespace, WATCHTOWER_NS), eq(dcKv.key, "commands")))
        .limit(1);
      if (syncedRow) {
        const want = commandsHash(await asSystem(() => engine.commandsFor(guildId)));
        commandsSynced = (JSON.parse(syncedRow.value) as unknown) === want;
        if (!commandsSynced) derive("sync", "commands", "commands-out-of-sync", "The modules declare other commands than the ones last published to Discord");
      }
    } catch {
      /* two modules with the same command: the sync route says it */
    }

    const all = [...derived, ...stored].sort((a, b) => (a.severity === b.severity ? b.lastAt.localeCompare(a.lastAt) : a.severity === "critical" ? -1 : 1));
    const by = (area: string) => all.filter((p) => p.area === area);
    const statusOf = (list: ProblemOut[]): "ok" | "warning" | "critical" => (list.some((p) => p.severity === "critical") ? "critical" : list.length ? "warning" : "ok");

    const feeds = await feedStates(db, guildId);
    const aiOn = active.some((a) => /^ai(-|$)/.test(a.module.id) || a.module.id === "characters");
    const scheduleOn = active.some((a) => !!a.module.onSchedule);
    const connectionProblems = by("connection");
    const commandProblems = [...by("commands"), ...by("events"), ...by("modules"), ...by("panels")];
    const categories: Array<z.output<typeof Category>> = [
      {
        id: "connection",
        status: connectionProblems.length ? statusOf(connectionProblems) : gw.live ? (myShard && myShard.status !== "ready" ? "warning" : "ok") : needsEvents ? "critical" : "unknown",
        problems: connectionProblems.length,
        note: gw.live ? `${myShard?.status ?? "connected"}${gw.latencyMs !== null ? ` · ${myShard?.latencyMs ?? gw.latencyMs} ms` : ""}` : needsEvents ? "No gateway" : "Commands only: no gateway needed",
      },
      { id: "commands", status: statusOf(commandProblems), problems: commandProblems.length, note: `${failedCommands24h} failed in 24 h` },
      {
        id: "permissions",
        status: permissions ? statusOf(by("permissions")) : "unknown",
        problems: by("permissions").length,
        note: permissions ? `Checked ${permissions.checkedAt}` : "Never checked",
      },
      {
        id: "feeds",
        status: !feeds.on ? "off" : statusOf(by("feeds")),
        problems: by("feeds").length,
        note: feeds.on ? `${feeds.feeds.length} feeds · ${feeds.feeds.filter((f) => f.state === "failing" || f.state === "not-configured").length} failing` : null,
      },
      { id: "schedule", status: scheduleOn || by("schedule").length ? statusOf(by("schedule")) : "off", problems: by("schedule").length, note: null },
      { id: "ai", status: aiOn || by("ai").length ? statusOf(by("ai")) : "off", problems: by("ai").length, note: null },
      { id: "sync", status: by("sync").length ? statusOf(by("sync")) : commandsSynced === null ? "unknown" : "ok", problems: by("sync").length, note: commandsSynced === null ? "Never synced from here" : null },
    ];
    const worst = categories.some((c) => c.status === "critical") ? "critical" : categories.some((c) => c.status === "warning") ? "warning" : "ok";

    return {
      guildId,
      generatedAt: nowIso,
      status: worst,
      health: { percent: ok + failed ? Math.round((ok / (ok + failed)) * 1000) / 10 : null, ok, failed, windowHours: 24 },
      activeProblems: all.length,
      failedCommands24h,
      latencyMs: myShard?.latencyMs ?? gw.latencyMs,
      gateway: { ...gw, shard },
      categories,
      problems: all.slice(0, 50),
      permissionsCheckedAt: permissions?.checkedAt ?? null,
      commandsSynced,
    };
  }

  return [
    defineOperation({
      id: "get-gateway-state",
      method: "GET",
      route: "/gateway/state",
      summary: "The live gateway connection",
      description:
        "What the gateway workers reported in the last 90 s: each shard (ready, connecting, blocked, stopped), its heartbeat latency to Discord and reconnects, the events forwarded, dropped and waiting, and the last batch the kon accepted. `live: false` when no worker reports: gateway events (joins, messages, reactions) are not arriving.",
      access: "session",
      permission: team("view"),
      output: { schema: GatewayOut },
      handle: async () => {
        await engine.health.flush("here");
        return gatewayView(db, now());
      },
    }),

    defineOperation({
      id: "report-gateway-state",
      method: "POST",
      route: "/gateway/state",
      summary: "Receive the gateway worker's state",
      description:
        "The worker's shards, latency, reconnects and buffer, every 30 s. For the worker's key (`kon:dc:report-gateway-state`) or an admin. Workers that predate it simply do not report, and the connection shows as unknown.",
      access: "session",
      permission: { roles: ["admin"] },
      input: { body: GatewayStateReport },
      output: { status: 202, schema: z.object({ ok: z.literal(true) }) },
      mcp: NO_MCP_WORKER,
      handle: async ({ body }) => {
        await engine.health.reportGateway(body);
        return { ok: true as const };
      },
    }),

    defineOperation({
      id: "list-problems",
      method: "GET",
      route: "/guilds/:guildId/problems",
      summary: "A server's problems (error log)",
      description:
        "What went wrong for the bot in this server, each with its cause (missing-permissions, unknown-channel, role-above-bot, http-error…), how to fix it, how many times and since when. The same failure again adds to its count; a success of the same source, a new permission check or POST …/resolve closes it. Open ones by default, newest first.",
      access: "session",
      permission: team("view"),
      input: {
        params: GuildParam,
        query: z.object({
          status: z.enum(["open", "resolved", "all"]).default("open"),
          area: z.enum(HEALTH_AREAS).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50).describe("Rows per page (1-200)"),
          offset: z.coerce.number().int().min(0).default(0),
        }),
      },
      output: { schema: z.object({ docs: z.array(Problem), hasMore: z.boolean() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params, query }) => {
        await guildOr404(params.guildId);
        await engine.health.flush("here");
        const status =
          query.status === "open" ? isNull(dcProblems.resolvedAt) : query.status === "resolved" ? isNotNull(dcProblems.resolvedAt) : undefined;
        const rows = await db
          .select()
          .from(dcProblems)
          .where(and(eq(dcProblems.guildId, params.guildId), status, query.area ? eq(dcProblems.area, query.area) : undefined))
          .orderBy(desc(dcProblems.lastAt), desc(dcProblems.id))
          .limit(query.limit + 1)
          .offset(query.offset);
        return { docs: rows.slice(0, query.limit).map(problemOut), hasMore: rows.length > query.limit };
      },
    }),

    defineOperation({
      id: "resolve-problem",
      method: "POST",
      route: "/guilds/:guildId/problems/:id/resolve",
      summary: "Mark a problem fixed",
      description: "Closes one problem by hand (the staff fixed it). If it happens again it opens again, with its count from 1.",
      access: "session",
      permission: team("update"),
      idempotent: true,
      input: { params: GuildParam.extend({ id: z.string().describe("The problem's id (uuid; anything else is a 404)") }), body: z.object({}).optional() },
      output: { schema: Problem },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        if (!isUuid(params.id)) throw AppError.notFound("Problem not found");
        await engine.health.flush("here");
        const [row] = await db
          .update(dcProblems)
          .set({ resolvedAt: sql`COALESCE(${dcProblems.resolvedAt}, ${now().toISOString()}::timestamptz)` })
          .where(and(eq(dcProblems.id, params.id), eq(dcProblems.guildId, params.guildId)))
          .returning();
        if (!row) throw AppError.notFound("Problem not found");
        engine.health.forget(params.guildId);
        return problemOut(row);
      },
    }),

    defineOperation({
      id: "get-permissions-check",
      method: "GET",
      route: "/guilds/:guildId/permissions",
      summary: "The bot's permissions in each channel",
      description:
        "The last permission check: for every channel, whether the bot can see it, write and embed, which modules use it and what it lacks there; and for every role the modules give, whether the bot can (a role above the bot's own, or one an integration manages, cannot be given). null when never checked: POST …/permissions/check.",
      access: "session",
      permission: team("view"),
      unpaginated: "One server's channels and the roles its modules name: Discord caps a server at 500 channels.",
      input: { params: GuildParam },
      output: { schema: z.object({ report: PermissionReport.nullable() }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        await guildOr404(params.guildId);
        return { report: await lastPermissions(params.guildId) };
      },
    }),

    defineOperation({
      id: "check-permissions",
      upstream: "discord",
      method: "POST",
      route: "/guilds/:guildId/permissions/check",
      summary: "Check the bot's permissions now",
      description:
        "Reads the server's channels, roles and the bot's own roles from Discord, works out what the bot can do in each channel the modules use, and replaces the server's permission problems with what it finds (fixed ones close). Watchtower's \"Check now\". 409 without a bot token.",
      access: "session",
      permission: team("update"),
      idempotent: true,
      input: { params: GuildParam, body: z.object({}).optional() },
      output: { schema: z.object({ report: PermissionReport }) },
      errors: ["KITSUDEN_E_NOT_FOUND", "KITSUDEN_E_CONFLICT", "KITSUDEN_E_BAD_REQUEST"],
      handle: async ({ params }) => {
        await guildOr404(params.guildId);
        return { report: await engine.checkPermissions(params.guildId) };
      },
    }),

    defineOperation({
      id: "list-feed-states",
      method: "GET",
      route: "/guilds/:guildId/feeds",
      summary: "Each feed's state",
      description:
        "For every feed of the server's Feeds module: ok, failing (with the error and how many checks in a row), not-configured (the installation lacks the keys or the bridge it needs) or waiting (not checked yet), with the last check, the last good check and the last post.",
      access: "session",
      permission: team("view"),
      unpaginated: "The Feeds module holds 25 feeds per server at most.",
      input: { params: GuildParam },
      output: { schema: z.object({ on: z.boolean(), everyMinutes: z.number().int().nullable(), feeds: z.array(FeedState) }) },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        await guildOr404(params.guildId);
        await engine.health.flush("here");
        return feedStates(db, params.guildId);
      },
    }),

    defineOperation({
      id: "get-watchtower",
      upstream: "discord",
      method: "GET",
      route: "/guilds/:guildId/watchtower",
      summary: "Watchtower: is the bot working in this server",
      description:
        "One answer for the Watchtower page: overall status, health % (runs that went well in 24 h), open problems with cause and fix, failed commands in 24 h, latency to Discord, and a status per category (connection, commands, permissions, feeds, schedule, ai, sync). Runs the permission check itself when the last one is older than 6 h (it only reads Discord).",
      access: "session",
      permission: team("view"),
      input: { params: GuildParam },
      output: { schema: Watchtower },
      errors: ["KITSUDEN_E_NOT_FOUND"],
      handle: async ({ params }) => {
        await guildOr404(params.guildId);
        return summary(params.guildId);
      },
    }),
  ];
}

/** A stable fingerprint of a command list, to tell whether Discord has the current one. */
export function commandsHash(commands: unknown[]): string {
  const text = JSON.stringify(commands, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${commands.length}:${(h >>> 0).toString(36)}`;
}
