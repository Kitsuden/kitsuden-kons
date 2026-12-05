/**
 * kon-dc's public extension API
 * ============================================================================
 *
 * How another package adds to kon-dc without kon-dc knowing it exists. kon-dc never imports an
 * extension: an extension imports this module and registers itself (kon-dc's Enterprise edition does:
 * AI credits and per-server keys, Wick-level security, branded bots, a marketplace, billing). With no
 * extension registered, kon-dc behaves exactly as it does alone.
 *
 * Hooks (all optional; the first extension that answers wins where only one answer makes sense):
 *
 *   modules         more modules, offered to every server like the built-in ones.
 *   ai              which AI answers for a server: a runner (a server's own key, credits), a sentence
 *                   to refuse ("No AI credits left this month."), or null for the core's agents.
 *   afterAi         told after every AI answer, for metering. Never blocks the answer.
 *   botFor          Discord credentials for a server (a branded bot) instead of the installation's.
 *   publicKeys      more application public keys interactions may be signed with (branded bots).
 *   brandedBots     every branded bot with its token, for the API's own gateway worker
 *                   (DISCORD_GATEWAY=worker), which opens one session per bot. The Go worker reads
 *                   the same list over HTTP (kon-dc-ee's GET /gateway/bots).
 *   onEvent         sees each gateway event before the modules; "drop" stops it there (a quarantined
 *                   member, a raid). A hook that throws lets the event through: the modules still run.
 *   onStaffAction   told about every change the team makes through the API (an audit log).
 *   templates       more ready-made blueprints (a marketplace's packages).
 *   isPremium       whether a server is premium, from a billing system; null = the kon's own table.
 *   cardImagesAllowed  whether a server may put its own pictures on the welcome and rank cards (a
 *                   paid feature). Without the hook, or when it throws, no server may.
 *
 * Keep hooks fast: `onEvent` and `ai` run on the bot's hottest paths.
 */

import type { DcModule, DcEvent } from "./dc.modules";
import type { DiscordRest, DiscordSettings } from "./dc.rest";
import type { BlueprintTemplate } from "./dc.templates";

/** What an AI call is for: the builder in the admin, `/ask`, a blueprint's `ask_agent` step, a module. */
export type AiPurpose = "builder" | "ask" | "step" | "module";

export interface AiRequest {
  /** null for the admin's builder when no server is chosen. */
  guildId: string | null;
  userId: string | null;
  purpose: AiPurpose;
  /** The module or blueprint asking, when there is one. */
  moduleId?: string;
  /** The core agent the call names (the default runner uses it). */
  agentId: string;
}

/** The part of the core's agents kon-dc uses. */
export interface AiRunner {
  run(request: { agentId: string; message: string; allowedTools?: string[]; context?: string }): Promise<{ response?: string | null }>;
}

export interface AiUsage extends AiRequest {
  ok: boolean;
  /** Characters sent and received: a provider-neutral measure for metering. */
  inputChars: number;
  outputChars: number;
  ms: number;
}

export type BotCredentials = Partial<Pick<DiscordSettings, "botToken" | "applicationId" | "publicKey">>;

/** A server's own (branded) bot, as the gateway worker needs it to open that bot's session. */
export interface BrandedBot {
  guildId: string;
  applicationId: string;
  /** The bot's token: never logged, never put in a state report. */
  token: string;
}

export interface StaffAction {
  /** `module.switched`, `plan.set`, `balance.set`, `schedule.cancelled`, `blueprint.created`… */
  kind: string;
  guildId: string | null;
  /** The user or agent who did it, as the core knows them. */
  actor: { id: string | null; kind: "user" | "agent" | "system" };
  detail: Record<string, unknown>;
}

/**
 * What kon-dc lets an extension do on its own (onboarding a server it installed): register the
 * server, switch a module on with settings (checked like the team's route), push its slash commands.
 */
export interface DcHost {
  registerGuild(guildId: string, name: string): Promise<void>;
  setModule(guildId: string, moduleId: string, enabled: boolean, config?: Record<string, unknown>): Promise<{ ok: true } | { error: string }>;
  syncCommands(guildId: string): Promise<number>;
  moduleIds(): Promise<string[]>;
  /**
   * Gives (`on`) or takes a role from a member, with the server's own bot when it has one. `source`
   * names the caller in Watchtower: a refusal from Discord is recorded as a problem of the server
   * (area "modules") and the error is thrown; the next success of the same source closes it.
   */
  setMemberRole?(guildId: string, userId: string, roleId: string, on: boolean, source: string): Promise<void>;
}

export interface DcExtension {
  /** Unique: registering the same name again replaces it. */
  name: string;
  /** Called with kon-dc's host once it runs (at once if it already does). */
  attach?(host: DcHost): void;
  modules?: DcModule[];
  ai?(request: AiRequest): AiRunner | string | null | Promise<AiRunner | string | null>;
  afterAi?(usage: AiUsage): void | Promise<void>;
  botFor?(guildId: string): BotCredentials | null;
  publicKeys?(): string[];
  brandedBots?(): BrandedBot[] | Promise<BrandedBot[]>;
  onEvent?(event: DcEvent, tools: { rest: DiscordRest }): void | "drop" | Promise<void | "drop">;
  onStaffAction?(action: StaffAction): void | Promise<void>;
  templates?(): BlueprintTemplate[];
  isPremium?(guildId: string): boolean | null | Promise<boolean | null>;
  cardImagesAllowed?(guildId: string): boolean | Promise<boolean>;
}

/**
 * The registry lives on `globalThis` under a registered symbol, not in this module: a host can load
 * two copies of kon-dc (the one it mounted, the one an extension's `import` resolved to), and an
 * extension must reach the one that runs. `registryId()` lets an extension check it did.
 */
const KEY = Symbol.for("kitsuden.kon-dc.extensions.v1");
type Registry = { map: Map<string, DcExtension>; id: string; host?: DcHost };
const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
const registry: Registry = (holder[KEY] ??= { map: new Map<string, DcExtension>(), id: Math.random().toString(36).slice(2) });

/** The shared registry's id: the same in every copy of kon-dc loaded in this process. */
export function registryId(): string {
  return registry.id;
}

/**
 * Adds (or replaces) an extension; its modules join the module registry. Returns a function that
 * removes the extension (its modules stay registered: servers may have them on).
 */
export function registerDcExtension(extension: DcExtension, registerModule: (module: DcModule) => void): () => void {
  if (!extension?.name) throw new TypeError("A kon-dc extension needs a name");
  for (const module of extension.modules ?? []) registerModule(module);
  registry.map.set(extension.name, extension);
  if (registry.host) extension.attach?.(registry.host);
  return () => {
    if (registry.map.get(extension.name) === extension) registry.map.delete(extension.name);
  };
}

/** kon-dc's engine announces itself; every extension, registered now or later, gets the host. */
export function attachDcHost(host: DcHost): void {
  registry.host = host;
  for (const ext of registry.map.values()) ext.attach?.(host);
}

export function dcExtensions(): readonly DcExtension[] {
  return [...registry.map.values()];
}

// ── What kon-dc asks the extensions ─────────────────────────────────────────────────────────────

/** The AI for a request: an extension's runner or refusal, else the core's agents (or none). */
export async function aiFor(request: AiRequest, core: AiRunner | null | undefined): Promise<AiRunner | string | null> {
  for (const ext of registry.map.values()) {
    if (!ext.ai) continue;
    const answer = await ext.ai(request);
    if (answer !== null && answer !== undefined) return answer;
  }
  return core ?? null;
}

/**
 * Runs one AI call through `aiFor`, reports usage to `afterAi`, and returns the answer text or a
 * refusal: `{ text }` on success, `{ refused }` when there is no AI or an extension said no.
 */
export async function runAi(
  request: AiRequest,
  core: AiRunner | null | undefined,
  call: { message: string; allowedTools?: string[]; context?: string }
): Promise<{ text: string } | { refused: string }> {
  const runner = await aiFor(request, core);
  if (runner === null) return { refused: "AI answers are not available on this server." };
  if (typeof runner === "string") return { refused: runner };
  const started = Date.now();
  let ok = false;
  let out = "";
  try {
    const result = await runner.run({ agentId: request.agentId, message: call.message, allowedTools: call.allowedTools ?? [], context: call.context });
    out = result.response ?? "";
    ok = true;
    return { text: out };
  } finally {
    const usage: AiUsage = {
      ...request,
      ok,
      inputChars: call.message.length + (call.context?.length ?? 0),
      outputChars: out.length,
      ms: Date.now() - started,
    };
    for (const ext of registry.map.values()) {
      if (!ext.afterAi) continue;
      try {
        await ext.afterAi(usage);
      } catch {
        // Metering never breaks an answer.
      }
    }
  }
}

/** Credentials for a server's bot: the first extension's, merged over the installation's. */
export function settingsForGuild(base: DiscordSettings, guildId: string | null | undefined): DiscordSettings {
  if (!guildId) return base;
  for (const ext of registry.map.values()) {
    const bot = ext.botFor?.(guildId);
    if (bot) return { ...base, ...Object.fromEntries(Object.entries(bot).filter(([, v]) => v)) };
  }
  return base;
}

/** The application id of a server's own (branded) bot, or null when it answers through the installation's. */
export function brandedApplicationOf(guildId: string): string | null {
  for (const ext of registry.map.values()) {
    const bot = ext.botFor?.(guildId);
    if (bot?.applicationId) return bot.applicationId;
  }
  return null;
}

/**
 * The branded bots whose gateway sessions the API's own worker keeps: every extension's list, the
 * first entry per server winning. null when no extension has the hook (no kon-dc-ee): the worker then
 * opens none, exactly as before.
 */
export async function brandedBotsOf(): Promise<BrandedBot[] | null> {
  let any = false;
  const out = new Map<string, BrandedBot>();
  for (const ext of registry.map.values()) {
    if (!ext.brandedBots) continue;
    any = true;
    for (const bot of (await ext.brandedBots()) ?? []) if (bot?.guildId && !out.has(bot.guildId)) out.set(bot.guildId, bot);
  }
  return any ? [...out.values()] : null;
}

/** Every public key an interaction may be signed with: the installation's, then the extensions'. */
export function publicKeysOf(base: string | null | undefined): string[] {
  const keys = base ? [base] : [];
  for (const ext of registry.map.values()) for (const k of ext.publicKeys?.() ?? []) if (k && !keys.includes(k)) keys.push(k);
  return keys;
}

/**
 * A branded application's key may sign only for the server that registered it: the interaction
 * names that server (guild_id) and that application (application_id). Anything else is refused, so a
 * holder of one branded key cannot speak, with forged permissions, for another server.
 */
export function brandedKeyOwnsInteraction(key: string, body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const { guild_id: guildId, application_id: applicationId } = body as { guild_id?: unknown; application_id?: unknown };
  if (typeof guildId !== "string" || typeof applicationId !== "string") return false;
  for (const ext of registry.map.values()) {
    const bot = ext.botFor?.(guildId);
    if (bot?.publicKey === key && bot.applicationId === applicationId) return true;
  }
  return false;
}

/** "drop" when an extension stops the event before the modules. A hook that throws does not. */
export async function eventVerdict(event: DcEvent, tools: { rest: DiscordRest }, warn: (message: string) => void): Promise<"drop" | null> {
  for (const ext of registry.map.values()) {
    if (!ext.onEvent) continue;
    try {
      if ((await ext.onEvent(event, tools)) === "drop") return "drop";
    } catch (err) {
      warn(`${ext.name} failed on a ${event.type} event: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return null;
}

/** Tells every extension; one that throws does not undo the change (it already happened). */
export async function reportStaffAction(action: StaffAction, warn: (message: string) => void): Promise<void> {
  for (const ext of registry.map.values()) {
    if (!ext.onStaffAction) continue;
    try {
      await ext.onStaffAction(action);
    } catch (err) {
      warn(`${ext.name} failed on a staff action (${action.kind}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function extensionTemplates(): BlueprintTemplate[] {
  return [...registry.map.values()].flatMap((ext) => ext.templates?.() ?? []);
}

/** The first extension's answer, or null to use the kon's own plan table. */
export async function premiumFromExtensions(guildId: string): Promise<boolean | null> {
  for (const ext of registry.map.values()) {
    if (!ext.isPremium) continue;
    const answer = await ext.isPremium(guildId);
    if (answer !== null && answer !== undefined) return answer;
  }
  return null;
}

/**
 * Whether a server may put its own pictures on its cards: true when an extension says so. Without
 * one (no kon-dc-ee) no server may; a hook that throws says no.
 */
export async function cardImagesAllowedOf(guildId: string): Promise<boolean> {
  for (const ext of registry.map.values()) {
    if (!ext.cardImagesAllowed) continue;
    try {
      if ((await ext.cardImagesAllowed(guildId)) === true) return true;
    } catch {
      /* a failing plan check never grants a paid feature */
    }
  }
  return false;
}
