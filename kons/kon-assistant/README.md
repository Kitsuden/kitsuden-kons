# kon-assistant

The conversational face of the agents the Kitsuden core already runs: team assistants that may use one tool
group, public bots on a website (with an embeddable widget) that answer from what you teach them, and
channel bots that answer kon-koe's customers on WhatsApp, Messenger, Instagram and web chat. For site admins
who want a support or team assistant without writing an agent loop.

Until 2.0.0 this kon was **kon-chat**; see [Upgrading from kon-chat](#upgrading-from-kon-chat). It was
renamed because "chat" read as people writing to each other, which is kon-koe's job.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| experimental | content | 2.0.0 | `/api/assistant` (and `/api/chat`, deprecated) | — (core `auth`; the core's agent engine; kon-ingest optional) |

A bot is a channel to one agent identity: the agent brings the model (whatever provider the core is
configured with), its prompt and its permissions; the bot adds who may talk to it, what it knows, which
tools it may touch, what it may spend and its limits.

## Install

```bash
kitsuden kon add assistant --enable
```

Run it inside a Kitsuden project, then restart the API. The kon is off by default (`defaultEnabled: false`),
so pass `--enable` or switch it on in the admin panel (**Kons**).

- The core's agent engine (`ctx.agents`) must be available: without it every question answers 409 and the
  API logs at startup that bots cannot answer.
- For search by meaning the core needs an embeddings provider (`ctx.ai`); without one, knowledge is
  searched by shared words only. With a reranking model in the core (`RERANK_URL`, `ctx.ai.rerank`) the
  passages found are put in order by reading the question and each passage together.
- pgvector is used when the database already has the extension; this kon never creates it.
- PDF, HTML and image attachments are read through kon-ingest, if it is installed next to this kon
  (`packages/kons/kon-ingest`). Without it those attachments answer 422.
- A public bot embedded on another site needs that site in the core's `ALLOWED_ORIGINS`.

## What it adds

- **Bots** (`chat_bots`): slug, name, agent identity, audience (`team`, `public` or `channel`), tool group,
  greeting, members, allowed origins, limits, token prices and daily budget.
- **Knowledge** (`chat_documents`, `chat_chunks`): documents an admin teaches a bot, cut into passages with
  a small overlap, as long as the core's embeddings model reads (`ctx.ai.embeddingModel`: about 320
  characters for a model that reads 128 tokens, at most 800). Each passage records the model that embedded
  it. A document with a `conversation_id` is an attachment that only its conversation searches.
- **Conversations** (`chat_conversations`): one per person (`user_id`) or per visitor (`visitor_key`, the
  SHA-256 hash of a random key the browser keeps; nothing else identifies a visitor).
- **Messages** (`chat_messages`): kept as parts (text, tools called with their input and whether they
  worked, approvals waited for, sources), with tokens, cost and the rating people gave.
- **Channel turns** (`chat_channel_turns`): one row per turn a channel bot answered for another kon, with
  its outcome, tokens, cost, sources and tool names, and no text: that kon keeps the conversation.

Two kinds of question:

- **Text you give it** ("how do refunds work?"): searched before each answer two ways, by meaning when
  the core has embeddings and by words (a product code or a rare name is found by its letters), and the two
  lists merged; in SQL where the database has pgvector. Only passages of the model in use count for meaning
  (older passages without a model, when the size matches). A reranker in the core puts the best twelve in
  order and drops the unrelated ones. Each answer lists the documents it used. Text found in documents
  reaches the model marked as reference material.
- **After the core changes its embeddings model**, run `POST /api/assistant/bots/:id/knowledge/reindex`: the
  bot's passages are cut and embedded again by the model in use. With the core's knowledge the answer also
  carries its `status` (passages, sources, and `stale`: passages made by another model).
- **Live data** ("what stage is the Acme deal in?"): never copied into the bot. A team bot reads it with a
  tool group such as `kon:crm/assistant`, with its agent's access, at the moment of asking.

| | Team bot | Public bot |
| --- | --- | --- |
| Who | Signed-in admins and editors, or only its `members` | Anyone on a website |
| Where | The `/api/assistant/bots/:slug/...` routes, from an app built on top | The widget: `<script src=".../api/assistant/public/widget.js" data-bot="help" defer></script>` |
| Tools | One tool group (`toolset`), within its agent's `allowedTools`; none without it | Never |
| Limits | Per person per day, the bot's daily messages and budget | Per visitor per hour, the bot's daily messages and budget, 30 requests a minute per connection |

### What the core does for every bot

- **Knowledge in the core.** On a host with `ctx.knowledge`, a document is indexed there (collection = the
  bot's id, source = the document's id, scope = the conversation of an attachment) and every search goes there:
  the same passages sized to the model, meaning and words fused, and the reranker, kept per kon by the core.
  `chat_documents` stays the list of what each bot knows, with the original text. Documents taught before
  2.0 are moved in the background after startup (the `knowledge-move` queue, 25 per job,
  `chat_documents.knowledge_indexed_at`). `chat_chunks` is kept for a core without `ctx.knowledge` and is
  dropped in 3.0.
- **Filters for strangers.** Public and channel bots ask the core to redact personal data (emails, phones,
  cards, IBANs) and to block orders hidden in a message (`processors`: `personal-data` redact, `injection`
  block). A blocked run's answer is the filter's refusal; it is stored and sent as it is, with `blocked`
  (`processor`, `reason`, `where`) on the message, the channel turn and the channel reply. Team bots keep
  only their agent's own filters.
- **A held tool continues.** When a team bot's tool waits for a person's approval, the run asks the core to
  continue it after the decision (`resume`). The continued answer arrives on this kon's `resumed` queue
  (`assistant:resumed`), becomes the next message of that conversation (once per proposal), and the person
  hears it in real time as `assistant.message` (`conversationId`, `messageId`, `proposalId`, `decision`,
  `reply`). Channel bots do not ask for it: koe takes one reply per customer message.
- **Long conversations.** The model sees the last 20 messages. Once a conversation passes 30, what came
  before those 20 is summarized by the bot's own agent with no tools (and the bot's filters), kept on the
  conversation (`chat_conversations.summary`), brought up to date every 10 messages, and sent as context
  before the knowledge. Its tokens count in the turn's cost.

### Channel bots (kon-koe)

kon-assistant is the bot, kon-koe is the channel. koe owns the WhatsApp, Messenger, Instagram and web chat
conversations and their messages; a bot with `audience: "channel"` answers them. The two kons never import
each other: they talk through the core's Postgres queue.

- koe puts a job on `assistant:channel-turns` (any kon may: the queue is open to senders; kon-chat's
  `chat-channel-turns` is still drained for one version): `{ botSlug, replyQueue, ref: { conversationId, messageId },
  message, history: [{ role, content }], context, contact: { name, locale } }`. `context` is koe's store
  context (the customer, open payment promises, recent kon-ecommerce orders, the kon-crm record), short
  plain text that reaches the model as reference data.
- kon-assistant runs the bot and puts the answer on `replyQueue`: `{ ref, reply, sources, handoff, summary?,
  costUsd, tokensIn, tokensOut, blocked?, error?, errorCode? }`. `errorCode` is `unavailable` (no active channel bot
  with that slug), `no-engine`, `limit` (daily limit, budget, or the conversation's hourly limit),
  `failed` (the run failed on its last attempt, or answered nothing) or `invalid` (a malformed turn).
- Knowledge is searched exactly as for a public bot (the bot's documents; there are no attachments).
- Memory and brain notes stay off, as for every bot run here.
- Handoff: the run is told to answer exactly `HANDOFF: <one-line summary>` when the customer asks for a
  person or it cannot help. kon-assistant finds that line and answers `handoff: true` with the summary, and no
  reply text.
- Tools: a channel bot may have one tool group, `kon:<id>/<group>` (checked on create and update). Only a
  READ-ONLY group belongs there (`kon:ecommerce/assistant`: look an order up, never refund it): anyone with
  the number talks to the bot. The kon checks the shape of the group, not what its tools do; that is the
  admin's choice. Without a group the bot has no tools.
- Limits: the bot's `dailyLimit` and `dailyBudgetUsd` count channel turns together with its other
  messages. There is no visitor, so `visitorHourlyLimit` is the limit per conversation of the channel per
  hour. A refused turn costs nothing and is not counted.
- Cost: each turn leaves a row in `chat_channel_turns`; `GET /bots/:id/usage` adds them to its days
  (`channelQuestions` says how many were channel turns) and to the last 24 hours. No `chat_conversations`
  row is created.
- At least once: the row is unique per reply queue and message id, so a repeated job finds it and neither
  runs nor pays for the turn again.
- A channel bot is not reachable through the team or public routes (404).

Runs go through the core's agent engine with memory and brain notes off and without caching: one agent
serves many people here, and one must never read what another said.

Streaming: the `/chat/stream` routes answer in the AI SDK's UI message stream protocol (server-sent events,
header `x-vercel-ai-ui-message-stream: v1`), so `useChat` reads it without an adapter. Text arrives as the
model writes it, tool calls as `tool-input-available`/`tool-output-available`, a tool held for a person as
`tool-approval-request` with the proposal id, documents as `source-document`, and a `data-chat` part carries
`conversationId` and `messageId`. The widget reads the same stream by hand.

Conversations: `regenerate: true` answers the last question again and replaces its answer; a fork starts a
new conversation with the messages up to one of them (editing a question is a fork before it plus the new
question). At most 5 attachments per conversation, 200,000 characters of text each. Ratings are `1` or `-1`
with an optional comment, by whoever had the conversation; a new rating replaces the old one.

Spending: each bot has prices per million input and output tokens. Every answer stores its tokens and cost;
`dailyBudgetUsd` stops the bot for the day once spent.

## Limits

- Experimental. The routes and the kon-koe channel contract have unit tests; the **Assistants** admin
  view (`admin-src/`) has none.
- It cannot answer by itself: without the core's agent engine every question is a 409. Prices per
  million tokens default to 0, so cost and `dailyBudgetUsd` count nothing until an admin sets them.
- What the model sees: the last 10 question-and-answer pairs, a summary of what came before once a
  conversation passes 30 messages, and 4 to 8 knowledge passages depending on the embedding model. A
  question is at most 2,000 characters; a channel turn is cut, without error, to 4,000 characters of
  message, 4,000 of store context and the last 40 history items.
- Knowledge lives in the core (`ctx.knowledge`, Kitsuden 0.10 and later). On an older host it stays in
  `chat_chunks`, where a database without pgvector holds at most 5,000 passages per bot and word search
  reads them all on each question. A document cannot be edited: delete it and add it again.
- No route deletes a single conversation and nothing expires them: messages stay until their bot
  is deleted, and deleting a bot deletes its knowledge, conversations and usage history with it.

## HTTP API

Admin (configure):

| Method and path | What it does |
| --- | --- |
| `GET /api/assistant/bots` | Every bot with its settings. |
| `POST /api/assistant/bots` | Create a bot. 409 if the slug is taken; 422 for a public bot with `toolset` or `members`, or a channel bot with `members` or a `toolset` that is not `kon:<id>/<group>`. |
| `PATCH /api/assistant/bots/:id` | Change any setting. Same rules; 404 if missing. |
| `DELETE /api/assistant/bots/:id` | Delete a bot with its knowledge, conversations and messages. |
| `GET /api/assistant/bots/:id/knowledge` | Its documents (not attachments), with chunk counts and whether they have embeddings, newest first. Every one, or a page with `limit` (1-500) and `offset`; `hasMore` says whether another follows. |
| `POST /api/assistant/bots/:id/knowledge` | Teach it a document (`title`, `content`). 400 past 5,000 chunks per bot without pgvector. |
| `POST /api/assistant/bots/:id/knowledge/reindex` | Cut and embed all its documents and attachments again with the core's current model. 400 past 5,000 chunks without pgvector. |
| `DELETE /api/assistant/knowledge/:id` | Forget a document and its chunks. |
| `GET /api/assistant/bots/:id/conversations` | Its conversations, newest first, a page at a time: `limit` (1-200, default 200) and `offset`; `hasMore` says whether another follows. |
| `GET /api/assistant/bots/:id/usage` | Per day for `days` (default 30, max 365): questions, tokens, cost, ratings, with channel turns included (`channelQuestions`); plus the last 24 hours against the limits. |
| `GET /api/assistant/bots/:id/feedback` | Rated answers with the question before each; `rating=up` or `rating=down`; `limit` (1-200, default 200) and `offset`, and `hasMore`. |

Team (use):

| Method and path | What it does |
| --- | --- |
| `GET /api/assistant/conversations/:id` | A conversation with its messages as parts. Yours, or any for an admin; 404 otherwise. |
| `POST /api/assistant/bots/:slug/chat` | Ask a team bot: `reply`, `parts`, `pendingApprovals`, `costUsd`. `conversationId` continues one of yours. |
| `POST /api/assistant/bots/:slug/chat/stream` | The same, streamed. |
| `POST /api/assistant/bots/:slug/attachments` | Attach a file to a conversation (or start one with it). |
| `POST /api/assistant/conversations/:id/fork` | Branch a conversation at `fromMessageId`. |
| `POST /api/assistant/messages/:id/feedback` | Rate an answer in one of your conversations. |

Public (no session; `visitorId` of 20 to 200 characters in every body):

| Method and path | What it does |
| --- | --- |
| `GET /api/assistant/public/bots/:slug` | Name and greeting, for the widget. |
| `POST /api/assistant/public/bots/:slug/chat` | Ask a public bot: `conversationId`, `messageId`, `reply` and source titles only. |
| `POST /api/assistant/public/bots/:slug/chat/stream` | The same, streamed. |
| `POST /api/assistant/public/bots/:slug/attachments` | Attach a file to the visitor's conversation. |
| `POST /api/assistant/public/bots/:slug/conversations/:id/fork` | Branch the visitor's conversation. |
| `POST /api/assistant/public/bots/:slug/messages/:id/feedback` | Rate an answer in the visitor's conversation. |
| `GET /api/assistant/public/widget.js` | The embeddable widget script. |

Errors to expect: 404 for an unknown, inactive or wrong-audience bot (and for a team bot you are not a
member of); 403 when a public bot's `allowedOrigins` does not list the request's `Origin`; 429 past a daily
or hourly limit or the budget; 409 without an agent engine.

## Who can do what

The policy is `chat.policy.ts` (resource `assistant`; `chat` before 2.0):

| Role | Can |
| --- | --- |
| Anonymous | The public routes, for active public bots only. |
| Plain account | The public routes. 403 on team and admin routes. |
| Editor | `use`: talk to team bots (unless a bot lists `members` without them), read and rate their own conversations. |
| Admin | `use` and `configure`: everything above, plus set bots up and read every conversation. |
| Agent | Through scopes; see below. |

Row security (`migrations/0001_agents_in_rls.sql`): bots are written by admins and read by the team;
documents and chunks are admin-only; a person reads only their own conversations and messages, an admin
reads all. Channel turns (`migrations/0003_channel_bots.sql`) are written by the system only (the queue
handler) and read by admins and by an agent with `assistant:configure` or `kon:assistant:get-chatbot-usage`. "Admin" and "team" in those policies are the core's effective ones: the human role, or an agent
whose key opens the whole kon (`assistant:*`, `kon:assistant:*` or `admin`). `migrations/0002_fine_scopes_in_rls.sql` (and `0004`, which adds the reindex operation)
also lets in an agent whose key grants the admin operation that needs the table: `assistant:configure` for all of
them, or one operation's fine scope (`kon:assistant:list-chatbots` reads bots, `kon:assistant:add-chatbot-knowledge`
writes documents and chunks, and so on). Conversations and messages are written by the system, after the
route has authorized the speaker. Every policy names the kon `assistant` since
`migrations/0005_assistant_rename_knowledge_and_summaries.sql`, which created them again after the rename.

What answers 404 instead of 403: a team bot you may not use, a conversation or answer that is not yours, and
a public bot reached from a team route (or the reverse).

## Configuration

Per bot, through the API or the **Assistants** admin view (`<assistant-admin>`): `dailyLimit` (default 500), `userDailyLimit`
(default 200), `visitorHourlyLimit` (default 30; per conversation for a channel bot), `priceInPerMillion`, `priceOutPerMillion`,
`dailyBudgetUsd`, `allowedOrigins`, `members`, `toolset`, `greeting`, `active`.

The kon reads no environment variables of its own. It uses the core's agent engine and embeddings, and the
core's `ALLOWED_ORIGINS` decides which sites a browser may call the API from.

## Agents and MCP

Agents do not chat with bots over MCP: they have the tools directly. The chat, stream, attachment, fork,
rating and public routes are excluded from MCP. The configuration and oversight operations are tools:

| MCP tool | Fine scope | Writes |
| --- | --- | --- |
| `assistant__list-chatbots` | `kon:assistant:list-chatbots` | no |
| `assistant__create-chatbot` | `kon:assistant:create-chatbot` | yes (sensitive) |
| `assistant__update-chatbot` | `kon:assistant:update-chatbot` | yes (sensitive) |
| `assistant__delete-chatbot` | `kon:assistant:delete-chatbot` | yes (sensitive, DELETE) |
| `assistant__list-chatbot-knowledge` | `kon:assistant:list-chatbot-knowledge` | no |
| `assistant__add-chatbot-knowledge` | `kon:assistant:add-chatbot-knowledge` | yes (sensitive) |
| `assistant__delete-chatbot-knowledge` | `kon:assistant:delete-chatbot-knowledge` | yes (sensitive, DELETE) |
| `assistant__reindex-chatbot-knowledge` | `kon:assistant:reindex-chatbot-knowledge` | yes |
| `assistant__list-chatbot-conversations` | `kon:assistant:list-chatbot-conversations` | no |
| `assistant__get-chatbot-usage` | `kon:assistant:get-chatbot-usage` | no |
| `assistant__list-chatbot-feedback` | `kon:assistant:list-chatbot-feedback` | no |
| `assistant__get-chat-conversation` | `kon:assistant:get-chat-conversation` | no |

Sensitive writes may come back `202 KITSUDEN_E_APPROVAL_REQUIRED` when an admin turns on human approval.
An agent may hold `assistant:*` (or `kon:assistant:*`) for everything, `assistant:configure` for every admin operation, or
the fine scope of each operation it needs: the route and the row security accept the same scopes.
`get-chat-conversation` returns the caller's own conversations only (an agent has none) unless the key opens
the whole kon. Details in [AGENTS.md](AGENTS.md).

## Tests

| File | Covers |
| --- | --- |
| `tests/unit/kon-assistant.test.ts` | Setting bots up, public and team turns, streaming, approvals, regenerate, fork, attachments, usage, budget, the widget. |
| `tests/unit/kon-assistant-routes.test.ts` | Who reaches which route (accounts, agents, denials), validation, limits, ownership of conversations, attachments and ratings. |
| `tests/unit/kon-assistant-pagination.test.ts` | Pages of a bot's knowledge, conversations and rated answers (`limit`, `offset`, `hasMore`). |
| `tests/unit/kon-assistant-channel.test.ts` | Channel bots: audience validation, the queue turn (knowledge, store context, handoff, read-only group), limits, budget, cost, usage, repeated jobs. |
| `tests/unit/kon-assistant-knowledge.test.ts` | This kon's own search (no `ctx.knowledge`): passages sized to the model, the model per vector, fused search, reranker, reindex. |
| `tests/unit/kon-assistant-core.test.ts` | With the core's features: knowledge through `ctx.knowledge` (and the fallback), the move of old documents, `resume` and the `resumed` queue, filters for strangers and `blocked`, summaries past 30 messages. |
| `tests/unit/kon-koe-ai.test.ts` | The same contract end to end with kon-koe on one database. |

```bash
pnpm vitest run tests/unit/kon-assistant.test.ts
pnpm vitest run tests/unit/kon-assistant-routes.test.ts
pnpm vitest run tests/unit/kon-assistant-channel.test.ts
pnpm vitest run tests/unit/kon-assistant-knowledge.test.ts tests/unit/kon-assistant-core.test.ts
```

## Upgrading from kon-chat

kon-chat 1.x became kon-assistant 2.0.0. Nothing is lost and nothing has to be done by hand on a Kitsuden
core that knows the rename (core migration `0101_kon_chat_renamed_to_assistant.sql`):

- **Install.** `kitsuden.kons.json` or `KITSUDEN_KONS` may still say `chat`: the core loads kon-assistant in
  its place (a `path` ending in `kon-chat` is tried as `kon-assistant`) and logs a reminder to rename it.
- **Data.** The tables keep their `chat_*` names; migrations 0000–0004 do not run again (the core renames
  their history rows, and `migrations/history.json` declares the same). `0005` recreates the row security
  with the new names and adds the new columns.
- **URLs.** The kon is mounted at `/api/assistant`. The core also serves it at `/api/chat` (kon.json
  `mount.formerPaths`) through the same middleware, with `Deprecation: true` and a `Link` header naming the
  new path, so websites that embed `/api/chat/public/widget.js` keep working. Move `<script>` tags and apps
  to `/api/assistant` before kon-assistant 3.0, which drops the old path.
- **Scopes and tools.** Agents' scopes `kon:chat:<op>`, `chat:configure`, `chat:use` and `chat:*` become
  `kon:assistant:<op>`, `assistant:configure`, `assistant:use` and `assistant:*`; MCP tools `chat__<op>`
  become `assistant__<op>`; toolsets `kon:chat` become `kon:assistant`; approval choices follow. The core
  migration rewrites what it stores (agents, OAuth grants and tokens, short tokens, approval settings).
  Scopes written anywhere else (a script, a grimoire, an agent's prompt) must be renamed by hand.
- **Queues.** Channel turns go to `assistant:channel-turns`; jobs already queued under kon-chat's
  `chat-channel-turns` are moved by the core migration, and the old name is still drained for one version.
  Update kon-koe to 0.1.1 or later, which queues on the new name and opens `koe-bot-replies` to
  kon-assistant.
- **Admin view.** The element is `<assistant-admin>` (`admin/assistant-admin.js`).
- **Not carried over.** A pending proposal keeps the path and operation key it was made with (they are part
  of its hash), so it still runs through `/api/chat`. kon-chat sealed no secrets, so there is nothing to
  re-seal. A core without the rename (before 0.10) does not know `formerPaths` and runs 0000–0004 again
  only if `history.json` is not honored; keep kon-chat 1.x on such a core.

## License

MIT.
