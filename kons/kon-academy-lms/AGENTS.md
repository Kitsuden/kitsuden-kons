# AGENTS.md — kon-academy-lms

Notes for AI agents: coding agents changing this kon, and agents that call it through Kitsuden.
Repository-wide rules: [../../AGENTS.md](../../AGENTS.md).

## What it is

A learning management system mounted at `/api/academy`: courses (draft or published, with frozen
versions), modules, topics, quizzes, open tasks with a rubric, flashcards, assignments to users and
groups, progress, learning paths, surveys, certificates (valid, revoked or expired, with signed
credentials) and grade appeals. Who manages
is decided by the academy role in `training_user_profiles`, not the site role. Human docs:
[README.md](README.md), [SETUP.md](SETUP.md), [API.md](API.md).

## Calling it

- **Short name** `academy-lms`: MCP tools are `academy-lms__<operation>`, fine scopes
  `kon:academy-lms:<operation>`.
- **Learner routes** (my courses, topics, quizzes, surveys, certificates, groups, media helpers):
  the key must act as a user, with `user:act`, `admin`, or a scope starting with `academy-lms:` or
  `kon:academy-lms:`. The agent then acts as itself: it sees the courses assigned to its own id.
- **Manager routes** (assignments, reports, dashboard, profiles list, surveys list): the policy
  action `manage`, granted to an agent by `academy:manage`, `admin`, or the operation's fine
  scope. **Administrator routes** (content, groups, profiles, learning paths, deletes, sync):
  `academy:administer`, `admin`, or the fine scope. Note the policy resource is `academy`, not
  `academy-lms`. `academy:*`, `academy-lms:*` and `kon:academy-lms:*` open both.
- **Row security knows agent scopes** (migration `0009`, `kitsuden_agent_can_in_kon`): an agent
  with `academy:manage` (or administering) reads and writes the personal tables (progress,
  results, assignments, surveys, certificates, feedback) of every learner and reads the profiles;
  `academy:administer` also writes profiles. A managing agent is not limited to groups. A fine
  operation scope alone passes the route, but row security then shows the agent only its own rows.
- **Responses** are `{ <key>: [rows], total }` for lists, `{ success: true, <key>: row }` for
  writes, `{ success: true, message }` for writes without a row.
- **Pages.** `list-my-courses`, `list-assignments`, `list-profiles` and `list-surveys` take
  `limit` (1-500) and `offset` and add `hasMore`; `total` still counts every matching row. Without
  `limit` they return everything, as before. `list-course-modules`, `list-learning-paths`,
  `list-my-learning-paths` and `list-groups` are read whole (`unpaginated`).
- **Validation** keeps the old `zValidator` behaviour: an invalid body is a **400** (not 422)
  with `{ success: false, error }`, and unknown fields are dropped silently.
- **404** means not found or not visible to you (a course not assigned to you, a group you are not
  in). 403 means you can see it but the action needs a role you lack, or a certificate you are not
  yet eligible for.
- **Approval.** Sensitive: `assign-courses-in-bulk`, `assign-learning-path`, `reorder-modules`,
  `reorder-topics`, `create-profile`, `change-profile-role`, and every DELETE. With human
  approval on they may come back `202 KITSUDEN_E_APPROVAL_REQUIRED`: report it, do not retry.
- **Idempotency.** POSTs are not idempotent: send `idempotency_key` / `Idempotency-Key` when
  retrying an assignment or a quiz answer (each answer spends an attempt).
- **Events.** The kon emits `academy-lms:*` events (names and payloads in `kon.json`
  `events.emits`, constants in `academy.kit.ts` `ACADEMY_EVENTS`). They are private: automation
  rules hear them; another kon needs `events.subscribers` in `kon.json`.
- **Refused on purpose:**
  - More quiz attempts than the window allows (429 with `Retry-After` and `retryAfterSeconds`);
    retaking a passed quiz (409).
  - A learner opening a draft course, its modules, topics, quizzes or tasks (404).
  - An agent making a grade final: `grade-task-submission` from an agent stores a proposal
    (`proposal: true`); `resolve-appeal` from an agent is a 403. Grading your own submission or
    resolving your own appeal is a 403.
  - Flashcards of a quiz not passed yet (404): they would hand out its answers.
  - A signed credential of a revoked, expired or replaced certificate (410).
  - Reading correct options as a learner; they are returned only to managers.
  - Completing topics, rating topics or answering quizzes of courses not assigned to you (404).
  - Giving yourself an academy role; an inactive profile has no role.
  - A supervisor assigning outside the groups it supervises (403).
  - `sync-users` and `sync-users-csv` create or update academy profiles only for EXISTING
    accounts (`userId`, or `externalId` when it is the account id); they never create accounts.
    A row whose account does not exist is reported in `result.errors`.
  - PDF certificates and Excel exports are not MCP tools (binary output); `sync-users-csv` is not
    either (raw CSV body).

## Map of the code

| File | Responsibility |
| --- | --- |
| `index.ts` | Re-exports `src/index.ts` |
| `src/index.ts` | `defineKonSdk` definition (tables and version from `kon.json`, startup table check, admin views) and re-exports of schema and services |
| `kon.json` | Manifest: id, version, mount, tables, admin views (the only list; `src/index.ts` reads it), `dependencies.kons` (kon-media) |
| `operations.ts` | `KON_ID`, `registry()`, permissions `ANY_ACCOUNT`, `MANAGE`, `ADMINISTER`, `inSeries`, `validatedAsBefore` |
| `schemas.ts` | Shared path parameters and output shapes |
| `academy-lms.routes.ts` | The operations up to 1.2 (`academyOperations`), which also registers the files in `routes/` |
| `academy.kit.ts` | Shared helpers of every route file: academy role lookup, course visibility, course tree, progress, issuing certificates, `ACADEMY_EVENTS` |
| `academy.schedules.ts` | The daily reminders (certificate expiring, learning path due soon) |
| `routes/flashcards.ts` | Flashcards and the review streak (SM-2) |
| `routes/versions.ts` | Publication checklist, publish and unpublish, course versions |
| `routes/certificate-state.ts` | Revoke, recertify, signed credential and its issuer key |
| `routes/tasks.ts` | Open tasks, submissions, grading, appeals |
| `routes/ai.ts` | Generate with AI: settings, consent, author drafts, cards and glossary, tutor, practice, explanations; `sceneProblem` |
| `routes/community.ts` | Questions per topic or course, forum categories, moderation, the opt-in ranking |
| `routes/levels.ts`, `services/points.ts`, `services/levels.ts` | Levels from community points; `level.reached` after the commit (`listenToLevelEvents`, started in `onStartup`) |
| `routes/diagnostic.ts` | A course's initial diagnostic: draw, grade per module, placement |
| `routes/learner-profile.ts` | The learner profile and `learnerProfileHint`, what the AI may read of it |
| `routes/challenges.ts` | 1-vs-1 turn-based challenges, reports and their moderation |
| `routes/badges.ts`, `services/badges.ts` | The badge catalog and awards; rules on the academy's own events (`listenToBadgeEvents`, started in `onStartup`) |
| `routes/privacy.ts` | A person's data: export (own and by an administrator) and erasure (`eraseLearner`); `OWNED` lists every per-person table; `listenToAccountDeletion` erases on the core's `auth:user.deleted` |
| `routes/catalog.ts` | Open catalog, enrol and leave, scene answers |
| `services/scene.ts` | `sceneProblem`, `sceneForLearner`, `gradeScene` |
| `services/ai.ts` | The one door to the model: `aiRun` (core agent engine, no tools, filters), `parseJsonAnswer`, `useQuota` |
| `services/sm2.ts` | SM-2 scheduling and streaks |
| `services/credential.ts` | Canonical JSON, certificate SHA-256, Ed25519 keys, `did:key`, Open Badges 3.0 credential, sign and verify |
| `academy-lms.schema.ts` | Drizzle tables and enums |
| `academy.policy.ts` | Policies `academy` (`manage`, `administer`, `actAsUser`) and `academy-course` (`view`); `agentManagesAcademy` / `agentAdministersAcademy` |
| `academy.queries.ts` | Reads without Drizzle's relational API (the host's instance does not carry the kon's relations) |
| `academy.db.ts` | `AcademyDb` type |
| `academy-lms.admin.ts`, `academy.admin.ts` | Admin view configuration objects; nothing in the kon imports them |
| `services/pdf.service.ts` | Certificate PDFs (`pdfkit`, or the optional `pdf-lib` over a template) and certificate codes |
| `services/excel.service.ts` | `.xlsx` exports with `exceljs` |
| `services/media.service.ts` | File validation, YouTube and video URL helpers, kon-media URLs |
| `services/user-sync.service.ts` | External user validation, CSV parsing, role mapping, `syncUsers` (writes profiles through a `SyncStore`) |
| `migrations/` | SQL 0000-0020 and `history.json` |
| `tests/academy-lms.test.ts` | Bun tests of the services |
| `tests/run-tests.sh`, `tests/youtube-examples.md` | Manual smoke test and YouTube examples |
| `README.md`, `SETUP.md`, `API.md` | Human docs |

## Rules that must hold

- **The academy role comes from `training_user_profiles`, active profiles only**, read per request;
  never from the body. Guard: `tests/unit/security-academy.test.ts` ("management: the role that
  counts is the academy's", "nobody promotes themselves", "a deactivated profile does not keep the
  role").
- **Course content only for assigned learners or managers** (`academy-course` policy). Guard:
  "content of a course: only whoever has it assigned".
- **Correct answers never reach a learner**, before or after answering. Guard: "correct answers do
  not come out before answering".
- **Quiz limits:** attempts per window (set-aside results do not count), no retake after passing,
  options must belong to their question. Explanations and correct options are sent only after an
  attempt, and only with `feedbackMode: "questions"`. Guards: "quizzes: no shortcuts" and
  `tests/unit/kon-academy-lms-learning.test.ts`.
- **Drafts are invisible to learners**: every learner read passes `published` to the
  `academy-course` policy, and a learning path lists drafts and inactive courses only to whoever
  manages the academy. Guard: `tests/unit/kon-academy-lms-learning.test.ts`.
- **Recertify once per expiry** (409 after): it sets attempts aside, so repeating it would reset
  the attempt window. One survey per learner and course (409).
- **A grade is final only from a person**, never from an agent, never on one's own submission,
  and a supervisor only for learners of its groups (routes and row security of `0010`). Same guard.
- **The signing key** lives in `academy_issuer_keys`, readable only in the system context, its
  private half sealed with `ctx.secrets` (`secretColumns` in `src/index.ts`). It is opened only to
  sign a credential, and never returned.
- **Progress is per person**; feedback does not reveal its author. Guard: "progress: each one
  their own".
- **Supervisors see only their groups' learners**, in the routes and in row security
  (`migrations/0004_supervisor_by_groups.sql`, functions in `0007_english_rls.sql`). A group
  assignment is read only by its group's members, its supervisors and administrators (`0010`).
- **Only whoever administers the academy writes academy roles.** The profile routes check
  `administersAcademy` themselves (a fine-scoped agent passes the route policy), and RESTRICTIVE
  policies in `0010` refuse any other write, even to one's own row: the core's
  `rls-owned-tables.sql` recreates the owner policy as FOR ALL after the kons' migrations, so a
  permissive policy of the kon could not stop it. Supervisors read profiles and write none.
- **The API-wide body limit applies** to every route: the kon declares no `http.ownBodyLimit`
  (its `/media` routes take small JSON and upload nothing).
- **Agents in row security use the core's rule**, never a copy: `academy_agent_manages()` /
  `academy_agent_administers()` call `kitsuden_agent_can_in_kon` and match `agentManagesAcademy`
  / `agentAdministersAcademy`. Guard: `tests/unit/kon-academy-lms-agents-and-sync.test.ts`.
- **A sync never creates accounts** and only writes profiles of ids `ctx.auth.usersById` knows.
  Guard: the same file.
- **Certificate codes are unpredictable** and pass `validateCertificateCode`; an unknown course is
  404, not 403. Guard: "certificates".
- **Every model call goes through `services/ai.ts`** (`aiRun`): the core's agent engine, the agent
  chosen in `academy_ai_settings`, `allowedTools: []`. No provider client or key in the kon.
  Learner calls carry the `personal-data: redact` and `injection: block` processors. Guard:
  `tests/unit/kon-academy-lms-ai.test.ts`.
- **Generated content is marked and reviewed.** Rows written from a model answer have
  `origin: "ai"` and `generated` (agent, model, trace). In a published course they are stored
  inactive (questions, scenes) or as draft (cards); a whole course or a translation is a draft
  course. A grade proposal fills only the `proposed*` columns. Same guard.
- **Nothing reaches the model that names a learner.** Author material is course content (and the
  submitted answer for a grade proposal); learner material is answers, scores and questions. Never
  a user id, email or name. Learner calls need `learnerFeatures` and a granted consent, checked on
  every call before anything is sent. Same guard.
- **What the AI made for a learner never feeds progress, results or certificates**: it lives in
  `ai_learner_items`, readable by its owner only.
- **A model answer is parsed, never trusted**: `parseJsonAnswer` with a zod shape; anything else is
  a 502 before any write. A scene passes `sceneProblem` before it is stored.
- **A learner never receives a scene's answers.** Every learner read of a topic goes through
  `courseTree(…, false)` or the topic route, which apply `sceneForLearner`; the quiz is graded by
  `gradeScene` on the server. Guard: `tests/unit/kon-academy-lms-catalog.test.ts`.
- **Self-enrolment only in open, published, active courses**, and a learner removes only an
  assignment marked `selfEnrolled`. Same guard.
- **Nobody is ranked without joining.** The ranking reads only `ranking_entries` and is off by
  default. Guard: `tests/unit/kon-academy-lms-community.test.ts`.
- **`module.completed` is said once**: `module_progress` (unique per course progress and module)
  records it. Same guard.
- **A new per-person table goes in `OWNED` of `routes/privacy.ts`**, or export and erasure miss
  it. Guard: `tests/unit/kon-academy-lms-privacy.test.ts`.
- **Badges are awarded after the commit, once.** Rules run in `listenToBadgeEvents` on the
  delivered event (never inside the request), and `academy_badge_awards` is unique per badge,
  person and subject. A rule names only `BADGE_EVENTS`. Guard: `tests/unit/kon-academy-lms-badges.test.ts`.
- **Levels are said once, after the commit.** `listenToLevelEvents` runs on the delivered
  `course.completed` and `quiz.passed`, under a lock per learner, and `academy_learner_levels`
  records the last level announced. Points are counted by `services/points.ts` only, for the
  ranking and levels alike. Guard: `tests/unit/kon-academy-lms-levels.test.ts`.
- **The diagnostic and challenges never send a right answer.** Their questions go through
  `withoutSolution`; grading is on the server against the questions stored with the attempt or
  the challenge; answers are never returned, not even to their author. Guards:
  `tests/unit/kon-academy-lms-diagnostic.test.ts`, `tests/unit/kon-academy-lms-challenges.test.ts`.
- **Attempts, challenges and their answers are written only as the system**, after the route's
  checks (row security of 0016 and 0019 gives learners read access only).
- **Nobody is challenged without joining**, only by a player enrolled in the same course, and
  challenges are off by default. Same guard.
- **The learner profile reaches the model only after `learnerGate`** (the AI consent), only while
  `useForAi` is on, and through `learnerProfileHint`, which carries no name or id. Guard:
  `tests/unit/kon-academy-lms-profile-forum.test.ts`.
- **A personal path is advice and nothing else.** Nothing reads `academy_learner_paths` for access,
  completion or certificates; the path holds only active modules of its course; recalibration
  (`recalibratePath`, called by the quiz route) only adds, deepens or removes reinforcement and
  never writes progress or results. The AI may only reorder the modules the rules found (else
  502, nothing written), after `learnerGate`. Guard: `tests/unit/kon-academy-lms-paths.test.ts`.
- **The break notice reads times and counts only**: the study clock and failed quiz results.
  Never text, never an inferred emotion (EU AI Act). Nothing is recorded with the learner's
  notices off; `academy_wellbeing_notices` holds a row only while the learner shares it (row
  security of 0020 refuses it otherwise). Guard: `tests/unit/kon-academy-lms-wellbeing.test.ts`.
- **No `Promise.all` on the request transaction**; use `inSeries`.
- **No relational `db.query.*` reads**: the host's Drizzle instance does not know this kon's
  relations. Guard: `tests/unit/academy-without-relational-api.test.ts`.
- **Tables come only from migrations**; `onStartup` only checks them.

## Changing it

- New migration: the next number in `migrations/` (now `0011_...sql`). Never edit an applied one.
  `migrations/history.json` records renamed files and earlier checksums; touch it only when
  renaming or rewording an applied migration. Personal tables need row security matching
  `0007_english_rls.sql`.
- Keep `validatesHandler: true` with `validatedAsBefore` on existing bodies unless you mean to
  change the 400 contract for clients.
- New file at the kon's root: run `pnpm kon:sync` (it updates package.json `files` and kon.json).
- Behaviour change: bump `version` in `package.json` and run `pnpm kon:sync`, which copies it to `kon.json`.
- Operation ids are part of the contract (MCP tool names and fine scopes).
- New routes go in a file of `routes/` registered from `academyOperations`, using `academyKit`
  helpers; do not add more to `academy-lms.routes.ts`.
- A new event: add it to `ACADEMY_EVENTS` and to `kon.json` `events.emits` with its payload.
- `pdfkit` and `exceljs` are regular dependencies in `package.json`; `pdf-lib` is optional (template
  certificates only).
- Admin views are declared once, in `kon.json`.

## Tests

```bash
pnpm vitest run tests/unit/security-academy.test.ts                # after touching routes, policy or RLS
pnpm vitest run tests/unit/kon-academy-lms-agents-and-sync.test.ts # agents in RLS, user sync
pnpm vitest run tests/unit/academy-without-relational-api.test.ts  # after touching reads or academy.queries.ts
pnpm vitest run tests/unit/kon-academy-lms-pagination.test.ts      # pages of the lists
pnpm vitest run tests/unit/kon-academy-lms-learning.test.ts        # 1.3.0 features and RLS of 0010
pnpm vitest run tests/unit/kon-academy-lms-ai.test.ts              # 1.4.0 AI, consent, quotas and RLS of 0011
pnpm vitest run tests/unit/kon-academy-lms-community.test.ts       # 1.4.0 questions, ranking, module completion, RLS of 0013
pnpm vitest run tests/unit/kon-academy-lms-badges.test.ts          # 1.4.0 badges: catalog, rules, awards, RLS of 0014
pnpm vitest run tests/unit/kon-academy-lms-levels.test.ts          # 1.4.0 levels, level.reached, RLS of 0015
pnpm vitest run tests/unit/kon-academy-lms-diagnostic.test.ts      # 1.4.0 diagnostic, placement, RLS of 0016
pnpm vitest run tests/unit/kon-academy-lms-profile-forum.test.ts   # 1.4.0 learner profile and forum, RLS of 0017-0018
pnpm vitest run tests/unit/kon-academy-lms-challenges.test.ts      # 1.4.0 challenges, reports, RLS of 0019
pnpm vitest run tests/unit/kon-academy-lms-paths.test.ts           # 1.4.0 personal paths, recalibration, RLS of 0020
pnpm vitest run tests/unit/kon-academy-lms-wellbeing.test.ts       # 1.4.0 break notice, sharing, RLS of 0020
pnpm vitest run tests/unit/kon-academy-lms-privacy.test.ts         # 1.4.0 export and erasure of a person's data
pnpm vitest run tests/unit/kon-academy-lms-catalog.test.ts         # 1.4.0 catalog, enrolment, scene topics, RLS of 0012
pnpm test:bun                                                      # after touching services/
```
