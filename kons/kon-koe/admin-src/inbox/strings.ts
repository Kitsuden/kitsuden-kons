/**
 * Every word the inbox shows, in one place: translating the inbox is translating this file.
 * Functions take what changes (a name, a count); nothing else in the inbox writes visible English.
 *
 * `EN` is the source. Another language is a file with the same shape (`strings.es.ts`), listed in
 * `LANGUAGES` at the end. `T` is what the inbox reads: English, replaced once at load by the language
 * of the browser (or the one saved under `koe.lang`), before anything is drawn.
 */

import { ES } from "./strings.es";

const EN = {
  appTitle: "Inbox",
  loading: "Loading",
  retry: "Retry",
  reload: "Reload",
  cancel: "Cancel",
  close: "Close",
  save: "Save",
  back: "Back",
  more: "More",
  now: "now",
  today: "Today",
  yesterday: "Yesterday",

  // Who may be here
  signedOutTitle: "Sign in to use the inbox",
  signedOutBody: "Sign in to Kitsuden in this browser, then reload this page.",
  notMemberTitle: "You are not on the koe team",
  notMemberBody: "Ask a koe admin to add you as a member.",
  failedTitle: "The inbox could not load",

  // Header
  available: "Available",
  away: "Away",
  live: "Live",
  connecting: "Connecting",
  offline: "Updating every few seconds",
  notices: "Notices",
  noNotices: "No notices",
  markAllRead: "Mark all read",
  pushOn: "Notifications on",
  pushOff: "Turn on notifications",
  pushTurnOff: "Turn off notifications",
  pushDenied: "Notifications are blocked in this browser",
  pushUnsupported: "This browser cannot show notifications",
  pushFailed: "Could not turn on notifications",
  pushReady: "Notifications are on for this browser",
  theme: "Theme",
  themeSystem: "System theme",
  themeLight: "Light theme",
  themeDark: "Dark theme",
  language: "Language",
  webchat: "Web chat",
  shortcuts: "Keyboard shortcuts",
  shortcutList: [
    ["j", "Next conversation"],
    ["k", "Previous conversation"],
    ["r", "Reply"],
    ["e", "Resolve"],
    ["/", "Search"],
    ["Esc", "Back to the list"],
  ] as Array<[string, string]>,
  account: "Account and settings",

  // The list
  filters: { mine: "Mine", unassigned: "Unassigned", queued: "Queued", bot: "Bot", snoozed: "Snoozed", open: "All open", resolved: "Resolved" },
  conversations: "Conversations",
  search: "Search name, phone or email",
  allTeams: "All teams",
  allChannels: "All channels",
  label: "Label",
  noConversations: "No conversations here",
  noMatches: "No conversation matches",
  loadMore: "Load more",
  unread: (n: number) => (n === 1 ? "1 unread message" : `${n} unread messages`),
  slaBreached: "SLA breached",
  slaSoon: "SLA due soon",
  windowLeft: (left: string) => `Window closes in ${left}`,
  windowClosed: "Window closed",
  noContactName: "Unknown contact",
  assignedTo: (name: string) => `Assigned to ${name}`,
  priority: { low: "Low", normal: "Normal", high: "High", urgent: "Urgent" } as Record<string, string>,

  // States
  states: { bot: "Bot", queued: "Queued", human: "With a person", snoozed: "Snoozed", resolved: "Resolved" } as Record<string, string>,

  // The thread
  pickConversation: "Pick a conversation",
  pickConversationBody: "Its messages, notes and history show here.",
  loadEarlier: "Load earlier messages",
  take: "Take",
  assign: "Assign",
  assignTo: "Assign to",
  release: "Release",
  snooze: "Snooze",
  snoozeOptions: { "1h": "For 1 hour", "3h": "For 3 hours", tomorrow: "Until tomorrow 9:00", week: "Until Monday 9:00" } as Record<string, string>,
  resolve: "Resolve",
  reopenHint: "A new message from the contact opens it again.",
  transfer: "Transfer",
  transferTo: "Transfer to team",
  noTeam: "No team",
  returnToBot: "Return to bot",
  contactDetails: "Contact details",
  hideDetails: "Hide details",
  showDetails: "Show details",
  showHistory: "Show history",
  someoneTyping: (name: string) => `${name} is typing in this conversation`,
  assignedElsewhere: (name: string) => `${name} has this conversation`,
  you: "You",
  done: {
    take: "You have it",
    assign: (name: string) => `Assigned to ${name}`,
    release: "Back in the queue",
    snooze: "Snoozed",
    resolve: "Resolved",
    transfer: (team: string) => `Moved to ${team}`,
    returnToBot: "The bot answers again",
  },
  actionFailed: "That did not work",

  // Messages
  authors: { contact: "Contact", bot: "Bot", ai: "AI", agent: "Agent", rule: "Automation", campaign: "Campaign", system: "System" } as Record<string, string>,
  status: { queued: "Queued", sent: "Sent", delivered: "Delivered", read: "Read", failed: "Not delivered", received: "Received" } as Record<string, string>,
  mediaPending: "Downloading the file",
  mediaFailed: "The file is not available",
  openFile: "Open file",
  download: "Download",
  play: "Play voice note",
  pause: "Pause",
  transcript: "Transcript",
  sticker: "Sticker",
  location: "Location",
  contactCard: "Contact card",
  template: (name: string) => `Template ${name}`,
  buttonReply: "Chose",
  replyTo: "Reply",
  react: "React",
  replyingTo: "Replying to",
  cancelReply: "Cancel reply",
  note: "Note",
  notes: "Notes",
  event: (e: { what: "assigned" | "moved" | "state"; who: string; target?: string; state?: string; reason?: string | null }): string => {
    // The trigger's own name ("taken", "assign"…) says nothing the sentence does not.
    const plain = ["taken", "assign", "reassign", "released", "release", "resolved", "resolve", "transfer", "snooze", "replied", "handoff", "returned"];
    const why = e.reason && !plain.includes(e.reason) ? ` (${e.reason.replace(/_/g, " ")})` : "";
    if (e.what === "moved") return `${e.who} moved it to ${e.target ?? "no team"}${why}`;
    if (e.what === "assigned") return e.who === e.target ? `${e.who} took it${why}` : `${e.who} gave it to ${e.target ?? "someone"}${why}`;
    return `${e.who}: ${T.states[e.state ?? ""] ?? e.state ?? "changed"}${why}`;
  },
  system: "koe",

  // Composer
  reply: "Reply",
  writeNote: "Note",
  replyPlaceholder: "Write a reply. / for quick replies",
  notePlaceholder: "Write a note for the team. @ to mention",
  send: "Send",
  addNote: "Add note",
  attach: "Attach files",
  attachments: (n: number) => `${n} ${n === 1 ? "attachment" : "attachments"}`,
  record: "Record a voice note",
  stopRecording: "Stop and send",
  cancelRecording: "Discard recording",
  recording: (s: string) => `Recording ${s}`,
  micDenied: "The microphone is blocked in this browser",
  stickers: "Stickers",
  noStickers: "No stickers in the library yet",
  emoji: "Emoji",
  quickReplies: "Quick replies",
  noQuickReplies: "No quick reply starts like that",
  uploading: (name: string) => `Uploading ${name}`,
  uploadFailed: (name: string) => `Could not upload ${name}`,
  sendFailed: "Not sent",
  copilot: "Copilot",
  draft: "Suggest a reply",
  summary: "Summarize",
  translate: "Translate",
  translateTo: "Translate into",
  translateIncoming: "Translate their last messages",
  translateMine: "Translate my reply",
  copilotOff: "The copilot is not set up",
  copilotWorking: "Asking the copilot",
  summaryTitle: "Summary",
  translationTitle: "Translation",
  useText: "Use it",
  windowHumanAgent: (until: string) => `The 24-hour window is closed. Only a person may still answer, until ${until} (human agent tag).`,
  windowClosedMeta: "The window to answer is closed. You can write again when the contact does.",
  windowClosedWhatsApp: "The 24-hour window is closed: only an approved template can be sent.",
  noTemplates: "There are no approved templates for this number.",
  pickTemplate: "Template",
  headerMedia: "Header file",
  preview: "Preview",
  missingValues: "Fill in every value to see the preview",
  sendTemplate: "Send template",
  sendErrors: {
    WINDOW_CLOSED: "The window is closed: this message cannot go out now.",
    TAG_NOT_ALLOWED: "The window is closed. Only a person may answer now.",
    TEMPLATE_NOT_SUPPORTED: "This channel has no templates.",
    OPTED_OUT: "The contact opted out of messages on this channel.",
    BLOCKED: "The contact is blocked.",
    NOT_YOURS: "Someone else has this conversation.",
    TEMPLATE_NOT_APPROVED: "That template is not approved.",
    UNSUPPORTED: "This channel cannot send that kind of message.",
    TOO_LARGE: "The file is too large for this channel.",
    BOT_SILENCED: "The bot cannot speak in this conversation.",
  } as Record<string, string>,

  // Contact pane
  contact: "Contact",
  conversation: "Conversation",
  name: "Name",
  phone: "Phone",
  email: "Email",
  locale: "Language",
  channel: "Channel",
  team: "Team",
  assignee: "Assignee",
  nobody: "Nobody",
  labels: "Labels",
  addLabel: "Add label",
  removeLabel: (l: string) => `Remove label ${l}`,
  priorityLabel: "Priority",
  edit: "Edit",
  blocked: "Blocked",
  block: "Block contact",
  unblock: "Unblock contact",
  consents: "Consent to messages",
  optedIn: "Opted in",
  optedOut: "Opted out",
  noConsent: "Not recorded",
  optIn: "Record opt-in",
  optOut: "Record opt-out",
  otherConversations: "Other conversations",
  none: "None",
  handoffSummary: "Summary from the bot",
  saved: "Saved",
  saveFailed: "Could not save",
  mention: "Mention",
  noNotes: "No notes yet",
};

export type Strings = typeof EN;

const LANGUAGES: Record<string, Strings> = { en: EN, es: ES };

/** The language for a tag such as `es-PE`: its own, or English. */
export function stringsFor(tag: string | null | undefined): Strings {
  const lang = String(tag ?? "").toLowerCase().split(/[-_]/)[0] ?? "";
  return Object.hasOwn(LANGUAGES, lang) ? LANGUAGES[lang]! : EN;
}

function preferred(): string {
  try {
    return globalThis.localStorage?.getItem("koe.lang") || globalThis.navigator?.language || "en";
  } catch {
    return "en";
  }
}

export const T: Strings = { ...stringsFor(preferred()) };

/** The languages the inbox has, each under its own name, for the picker. */
export const LANGUAGE_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["en", "English"],
  ["es", "Español"],
];

/** The language in use: `en` or `es`. */
export function currentLanguage(): string {
  const lang = preferred().toLowerCase().split(/[-_]/)[0] ?? "";
  return Object.hasOwn(LANGUAGES, lang) ? lang : "en";
}

/** Switch language (tests). What is already drawn keeps its words until it is drawn again. */
export function setLanguage(tag: string): void {
  Object.assign(T, stringsFor(tag));
}

/** The picker: remember the choice for this browser and draw the inbox again in it. */
export function chooseLanguage(tag: string): void {
  try {
    globalThis.localStorage?.setItem("koe.lang", tag);
  } catch {
    /* private mode: the choice lasts until the page is loaded again */
  }
  globalThis.location?.reload();
}
