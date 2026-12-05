# AGENTS.md — kon-assistant

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

Assistants over the core's agent identities, mounted at `/api/assistant` (and, deprecated until 3.0, at
`/api/chat`: until 2.0.0 this kon was kon-chat; see "Upgrading from kon-chat" in the README). Team bots (admins and editors, optionally
only named members) may use one tool group; public bots answer anyone on a website from taught knowledge
only, never with tools; channel bots answer kon-koe's customers through the `assistant:channel-turns` queue, with
at most one read-only tool group. The kon stores bots, knowledge chunks, conversations and messages, and,
for channel turns, only their cost (`chat_channel_turns`). The tables keep their `chat_*` names. On a core
with `ctx.knowledge` the bots' passages live in the core's knowledge (collection = bot id); public and
channel bots run with the core's filters (`STRANGER_FILTERS`); a team bot's held tool continues on the
`resumed` queue; conversations past 30 messages carry a summary.

## Calling it

- Agents manage bots; they do not chat with them over MCP. The 12 MCP tools are the configuration and
  oversight operations (`assistant__list-chatbots`, `assistant__create-chatbot`, `assistant__update-chatbot`,
  `assistant__delete-chatbot`, `assistant__list-chatbot-knowledge`, `assistant__add-chatbot-knowledge`,
  `assistant__delete-chatbot-knowledge`, `assistant__reindex-chatbot-knowledge`, `assistant__list-chatbot-conversations`, `assistant__get-chatbot-usage`,
  `assistant__list-chatbot-feedback`, `assistant__get-chat-conversation`). Each returns `{ data: ... }`.
- `assistant__list-chatbot-conversations` and `assistant__list-chatbot-feedback` take `limit` (1-200, default 200) and
  `offset`; `assistant__list-chatbot-knowledge` takes an optional `limit` (1-500; without it, every document) and
  `offset`. They answer `hasMore` next to `data`: ask for the next page while it is true.
- Scopes: the kon-wide `assistant:*` (or `kon:assistant:*`) for everything, the policy scope `assistant:configure` for
  every admin operation, or one operation's fine scope (`kon:assistant:list-chatbots`). The route and the tables'
  row security accept the same scopes (`migrations/0002_fine_scopes_in_rls.sql`, `0004` for reindex). `get-chat-conversation`
  shows only the caller's own conversations unless the key opens the whole kon. A denial
  (`!kon:assistant:delete-chatbot`, `!assistant:*`) beats everything, `admin` included.
- Sensitive operations (create, update, delete, add knowledge, delete knowledge) may come back
  `202 KITSUDEN_E_APPROVAL_REQUIRED` when human approval is on. Report the proposal; do not retry.
- 404 means missing, or not yours: a conversation of someone else, a team bot whose `members` exclude the
  caller, an inactive bot, or a bot of the other audience. The API never says which.
- Writes are POST/PATCH/DELETE without natural idempotency except DELETE; pass `idempotency_key` (MCP) or
  `Idempotency-Key` (REST) on create or add-knowledge if you may retry.
- Refused on purpose: a public bot with `toolset` or `members` (422), turning a team bot with tools public
  without clearing them first (422), unknown body fields (422), a `visitorId` shorter than 20 characters,
  more than 5 attachments per conversation, a slug already taken (409).
- Whatever is taught to a public bot is readable by any visitor. Never add private material to one. The
  same holds for a channel bot: anyone with the WhatsApp number talks to it.
- A channel bot's `toolset` must be one `kon:<id>/<group>` (422 otherwise) and must be a READ-ONLY group;
  the kon cannot tell reading tools from writing ones. It has no members (422).

## Map of the code

| File | Responsibility |
| --- | --- |
| `index.ts` | `defineKonSdk` definition, router, per-connection rate limit on `/public/bots/*`, admin view. |
| `operations.ts` | Router-shaped registry of SDK operations; the `USE` and `CONFIGURE` permissions. |
| `chat.operations.ts` | Every route: bots, knowledge, oversight, team chat, public chat, widget, attachments. |
| `chat.service.ts` | One turn: limits, history, knowledge search, the agent run with or without tools, parts, cost; fork and rate. `spentSince`/`checkBotLimits` count channel turns too. |
| `chat.channel.ts` | The `assistant:channel-turns` queue handler (and the legacy `chat-channel-turns`, drained until 3.0): a channel bot's turn for kon-koe (knowledge, store context, handoff rule, read-only group, limits, cost row, reply on the caller's queue). |
| `chat.knowledge.ts` | Passages sized to the core's embeddings model, the model stored per passage, search by meaning and by words merged (pgvector and full text in SQL, or in memory), the core's optional reranker, reindexing, attachment text through kon-ingest. |
| `chat.stream.ts` | The AI SDK UI message stream (SSE) around a turn. |
| `chat.widget.ts` | The embeddable widget script served at `/public/widget.js`. |
| `chat.policy.ts` | The `assistant` policy: `use` (admin, editor), `configure` (admin). |
| `chat.schema.ts` | Drizzle tables and the `MessagePart` type. |
| `kon.json` | Manifest: id, version, tables, mount, admin view. |
| `migrations/0000_initial.sql` | Tables, indexes, the optional pgvector column, row security. |
| `migrations/0001_agents_in_rls.sql` | Row security policies that admit agents opening the whole kon. |
| `migrations/0002_fine_scopes_in_rls.sql` | Row security policies that admit agents with `assistant:configure` or the fine scope of the operation that needs the table. |
| `migrations/0005_assistant_rename_knowledge_and_summaries.sql` | Every row security policy again with the new short id `assistant`; `knowledge_indexed_at`, `summary`, `summary_through`, `blocked`. |
| `migrations/history.json` | 0000–0004 were applied as `kon-chat/<file>`: the runner adopts those rows instead of running them again. |
| `migrations/0003_channel_bots.sql` | The `channel` audience and `chat_channel_turns` (cost of channel turns, unique per reply queue and message id), with its row security. |
| `admin/assistant-admin.js` | The built admin view (custom element `assistant-admin`). Generated; do not edit. |
| `admin-src/AssistantAdmin.svelte` | Entry of the admin view. |
| `admin-src/sections/Bots.svelte`, `admin-src/sections/BotDetail.svelte` | The bot list (with the dialog that creates one) and one opened bot: how to embed it, what it knows, a try, its conversations. |
| `admin-src/api.ts`, `admin-src/types.ts` | REST calls with the browser's cookies, and their types. |
| `admin-src/ui/*` | The frame shared by every kon view, copied from kon-crm and kept identical: `ui/View.svelte`, `ui/Panel.svelte`, `ui/Loadable.svelte`, `ui/load.svelte.ts`, `ui/RowMenu.svelte`, `ui/FormGrid.svelte`, `ui/notify.ts`, `ui/labels.ts`. |
| `admin-src/tallao/*` | Copied tallao components. Generated by `pnpm sync:tallao`; do not edit. |
| `admin-src/tallao.json`, `admin-src/views.json`, `admin-src/tsconfig.json` | Which tallao components to copy, what to build, TypeScript settings. |

## Rules that must hold

- A public bot never gets tools: `converse` passes `allowedTools: []` unless the bot is a team bot with a
  `toolset` (`chat.service.ts`; `tests/unit/kon-assistant-routes.test.ts`, "gets no tools at all").
- A bot's tools are the intersection of its agent's `allowedTools` and its group; the kon never widens them.
- A visitor is stored only as the SHA-256 of `visitorId` (`chat.operations.ts`; `tests/unit/kon-assistant.test.ts`).
- A conversation is used only by its speaker (`speakersConversation` in `chat.service.ts`), also for
  regenerate, fork, attach and rate (`tests/unit/kon-assistant-routes.test.ts`).
- Limits are checked before the engine is called, and a refused turn is not counted. The bot's daily
  limit and budget include channel turns; a channel conversation has the hourly limit
  (`visitorHourlyLimit`).
- A channel turn never creates a `chat_conversations` row and stores no text; it is unique per reply queue
  and message id, so a repeated job does not run twice (`tests/unit/kon-assistant-channel.test.ts`).
- A channel bot runs with `allowedTools: []` unless it has a `toolset`; the reply carries `handoff: true`
  when the answer has a `HANDOFF:` line (`chat.channel.ts`).
- The queue contract with kon-koe (`assistant:channel-turns` in, the caller's `replyQueue` out) is shared by two
  kons: change its fields only together with `kons/kon-koe/koe.bot.ts`.
- Visitors get `reply` and source titles only: no parts, tools, cost or internal ids (`forVisitor`).
- Widget text from the server is set with `textContent`, never as HTML (`tests/unit/kon-assistant.test.ts`).
- Row security: conversations and messages are written only by the system, after the route authorizes.
- Public and channel bots always run with `STRANGER_FILTERS` (personal-data redact, injection block); a
  blocked answer is stored with `blocked` and a channel bot never hands off on it
  (`tests/unit/kon-assistant-core.test.ts`).
- Only team bots ask for `resume`; `appendResumed` appends a continued answer once per proposal
  (`resumed-<proposalId>`), and only to a conversation of the bot named in the job.
- With `ctx.knowledge` every search goes to the core; `chat_chunks` is only the fallback for an older core.
  Deleting a bot or a document also forgets it in the core.
- No `Promise.all` over the request transaction; turns run with `asSystem` after authorization.

## Changing it

- New migration: next number in `migrations/` (`0006_...sql`). Never edit an applied one.
  `migrations/history.json` maps 0000–0004 to their `kon-chat/` history rows; keep those entries.
- New file at the root: run `pnpm kon:sync` (it updates `package.json` `files` and `kon.json`).
- Behaviour change: bump `version` in `package.json` and run `pnpm kon:sync`, which copies it to `kon.json`.
- Admin view: edit `admin-src/`, then `pnpm build:admin kon-assistant` and commit the rebuilt
  `admin/assistant-admin.js`; `pnpm check:admin` checks it. To refresh tallao components, change tallao and run
  `pnpm sync:tallao kon-assistant`.
- Operation ids are contract (MCP tool names, fine scopes); do not rename them. The kon id is contract too:
  renaming it again needs a core migration like `0101_kon_chat_renamed_to_assistant.sql`.

## Tests

```bash
pnpm vitest run tests/unit/kon-assistant.test.ts
pnpm vitest run tests/unit/kon-assistant-routes.test.ts
pnpm vitest run tests/unit/kon-assistant-channel.test.ts
pnpm vitest run tests/unit/kon-assistant-pagination.test.ts
pnpm vitest run tests/unit/kon-assistant-knowledge.test.ts tests/unit/kon-assistant-core.test.ts
pnpm vitest run tests/unit/kon-koe-ai.test.ts
pnpm vitest run tests/guards/kon-docs.test.ts -t "kon-assistant"
```

Run the unit files after touching `chat.operations.ts`, `chat.service.ts` or the policy, and
`kon-assistant-channel` and `kon-koe-ai` after `chat.channel.ts`; `kon-assistant.test.ts`
after `chat.knowledge.ts`, `chat.stream.ts` or `chat.widget.ts`; `kon-assistant-knowledge` and
`kon-assistant-core` after `chat.knowledge.ts`, the summary, filters or `resume` in `chat.service.ts`, or `index.ts`'s queues.
