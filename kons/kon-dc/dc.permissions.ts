/**
 * kon-dc — command permissions (per-command rules, like Wick's)
 * ============================================================================
 *
 *   command-permissions  per command (a built-in module's or a blueprint's, slash or context menu):
 *                        roles allowed and denied, channels allowed and denied, and an optional
 *                        refusal message. The engine asks `commandRefusal` before it runs a command
 *                        (dc.engine.ts, `command`); a refused member gets a private answer that
 *                        names the reason, and the command does not run.
 *
 * It only RESTRICTS. A module's own checks (moderator roles, Manage Messages…), a blueprint's
 * `access` and Discord's `default_member_permissions` still apply after it: an override can never
 * let someone run what the module would refuse. Members with Administrator and the server's owner
 * are never refused, so a server cannot lock itself out. An override for a command the server does
 * not have is ignored. Without this module, or without an override, nothing changes.
 *
 * Buttons, selects and modals are not covered: their custom ids name a module and a local id, not
 * the command that posted them (a role menu, a drama-channel button), so they cannot be tied to a
 * command cleanly. A modal a refused command would open never opens: the check comes first.
 */

import { z } from "@kitsuden/kon-sdk/zod";

import { Snowflake } from "./dc.contract";
import { defineDcModule, hasPermissions, registerDcModule, type DcModule, type ModuleRuntime } from "./dc.modules";
import { translate, type Lang } from "./dc.i18n";

export const COMMAND_PERMISSIONS_ID = "command-permissions";

/** A command's name as members see it, an optional "/" before it: 1–32 characters, none invisible. */
export function isCommandName(value: string): boolean {
  const name = value.startsWith("/") ? value.slice(1) : value;
  return name.length >= 1 && name.length <= 32 && name.trim() === name && !/[\p{C}]/u.test(name);
}

/** What overrides are matched on: no "/", lower case. */
export const commandKey = (value: string) => (value.startsWith("/") ? value.slice(1) : value).toLowerCase();

const Override = z
  .object({
    command: z
      .string()
      .min(1)
      .max(33)
      .refine(isCommandName, { message: "A command's name: 1–32 characters, no spaces at the ends" })
      .meta({ title: "Command", description: "Its name as members type it, without the slash (warn, rank, a blueprint's command), or a context menu's name" }),
    allowedRoleIds: z.array(Snowflake).max(50).default([]).meta({ title: "Allowed role ids", description: "Only members with one of these roles may use it; empty = everyone" }),
    deniedRoleIds: z.array(Snowflake).max(50).default([]).meta({ title: "Denied role ids", description: "Members with any of these roles may not use it, even with an allowed role" }),
    allowedChannelIds: z.array(Snowflake).max(50).default([]).meta({
      title: "Allowed channel ids",
      description: "It works only in these channels; empty = every channel. A category's id covers its channels, a channel's id its threads",
    }),
    deniedChannelIds: z.array(Snowflake).max(50).default([]).meta({
      title: "Denied channel ids",
      description: "It never works in these channels, even if they are allowed. A category's id covers its channels, a channel's id its threads",
    }),
    message: z.string().max(300).optional().meta({ title: "Refusal message", description: "Said instead of the default answer; empty = the default, in the member's language" }),
  })
  .strict();

const CommandPermissionsConfig = z
  .object({
    overrides: z
      .array(Override)
      .max(100)
      .default([])
      .meta({ title: "Command overrides", description: "One per command, at most 100. A command without an override works as before" }),
  })
  .strict()
  .superRefine((config, issue) => {
    const seen = new Set<string>();
    config.overrides.forEach((o, index) => {
      const key = commandKey(o.command);
      if (seen.has(key)) issue.addIssue({ code: "custom", path: ["overrides", index, "command"], message: `"${o.command}" has two overrides` });
      seen.add(key);
    });
  });
export type CommandPermissionsConfig = z.output<typeof CommandPermissionsConfig>;

export interface CommandUse {
  /** The command's name as Discord sent it. */
  name: string;
  /** 1 slash command, 2 user context menu, 3 message context menu. */
  type: number;
  roles: string[];
  permissions: string | null;
  /** The channel it was used in, and that channel's parent (a thread's channel, a channel's category). */
  channelId: string | null;
  parentId: string | null;
}

export type Refusal = { reason: "role" | "channel"; message: string | null };

/** Which rule refuses this use, or null. Administrators are never refused; the owner is checked by the caller. */
export function overrideRefusal(config: CommandPermissionsConfig, use: CommandUse): Refusal | null {
  if (hasPermissions(use.permissions, ["administrator"])) return null;
  const key = use.name.toLowerCase();
  const o = config.overrides.find((x) => commandKey(x.command) === key);
  if (!o) return null;
  const message = o.message?.trim() ? o.message.trim() : null;
  // Roles first: telling someone who may never use it to change channel would send them round.
  if (o.deniedRoleIds.some((r) => use.roles.includes(r))) return { reason: "role", message };
  if (o.allowedRoleIds.length && !o.allowedRoleIds.some((r) => use.roles.includes(r))) return { reason: "role", message };
  const where = [use.channelId, use.parentId].filter((c): c is string => !!c);
  if (o.deniedChannelIds.some((c) => where.includes(c))) return { reason: "channel", message };
  if (o.allowedChannelIds.length && !o.allowedChannelIds.some((c) => where.includes(c))) return { reason: "channel", message };
  return null;
}

/** What the refused member reads: the server's own message as written, or the reason in their language. */
export function refusalText(refusal: Refusal, use: Pick<CommandUse, "name" | "type">, lang: Lang): string {
  if (refusal.message) return refusal.message;
  const command = use.type === 1 ? `/${use.name}` : `**${use.name}**`;
  return refusal.reason === "role"
    ? translate(lang, "Your roles do not let you use {command} here.", { command })
    : translate(lang, "{command} cannot be used in this channel.", { command });
}

const OWNER_TTL_MS = 6 * 3_600_000;

/** Is this member the server's owner? Read from Discord at most every six hours. */
export async function isGuildOwner(rt: Pick<ModuleRuntime, "guildId" | "kv" | "rest" | "now">, userId: string): Promise<boolean> {
  // Kept as "<owner id>@<epoch ms>": the state holds plain values.
  const cached = await rt.kv.get("owner");
  const now = rt.now().getTime();
  const [id, at] = typeof cached === "string" ? cached.split("@") : [];
  if (id && Number(at) > 0 && now - Number(at) < OWNER_TTL_MS) return id === userId;
  const owner = await rt.rest.getGuildOwner(rt.guildId);
  if (!owner) return false;
  await rt.kv.set("owner", `${owner}@${now}`);
  return owner === userId;
}

export const commandPermissionsModule = defineDcModule({
  id: COMMAND_PERMISSIONS_ID,
  name: "Command permissions",
  description:
    "Who may use each command, and where: roles and channels allowed or denied per command, with an optional refusal message. Works for every module's commands and for blueprint commands. Discord's own Server Settings → Integrations can also hide commands per role and channel; these are the bot's own rules on top (a custom message, blueprint commands, the same rules on every client). It only restricts: a module's own permission checks still apply, and Administrators and the server owner are never blocked.",
  config: CommandPermissionsConfig,
  intents: 0,
  events: [],
});

registerDcModule(commandPermissionsModule as DcModule);
