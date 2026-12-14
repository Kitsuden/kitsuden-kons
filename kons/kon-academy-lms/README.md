# kon-academy-lms

A learning management system for Kitsuden: courses with modules, topics, quizzes that explain
their answers and open tasks graded against a rubric, spaced-review flashcards, published course
versions, course assignment to people and groups, progress, learning paths, satisfaction surveys,
certificates that expire or are revoked (with public verification and a signed Open Badges 3.0
credential), and Excel exports. For organisations that train their own staff or members.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| beta | business | 1.4.0 | `/api/academy` | kon-media |

## Install

Inside a Kitsuden project:

```bash
kitsuden kon add academy-lms --enable
```

Kitsuden leaves a specialized kon off until you switch it on, so pass `--enable` (or switch it on
in the admin panel, **Kons**). Restart the API afterwards. `kon.json` lists `kon-media` as a
required kon; it ships with the Kitsuden core, so nothing else is installed.

No environment variables are read. PDF certificates
(`GET /api/academy/certificates/:courseId/pdf`) use `pdfkit` and Excel exports (the three
`/api/academy/export/*` routes) use `exceljs`; both are regular dependencies in `package.json`
and install with the kon. `pdf-lib` stays optional: only the template mode of
`services/pdf.service.ts` imports it.

After installing, a global admin creates the first academy profiles
(`POST /api/academy/profiles`). Setup steps: [SETUP.md](SETUP.md).

## What it adds

| Table | What it holds |
| --- | --- |
| `training_user_profiles` | The academy role of a user (`administrator`, `supervisor`, `student`), department, job title, active flag |
| `courses`, `course_modules`, `topics`, `additional_files` | Course content; topics hold text, video (local, YouTube, external), image and document references to kon-media |
| `quizzes`, `questions`, `question_options` | A quiz per module, its questions and options |
| `assignment_groups`, `group_users`, `group_supervisors` | Groups of learners with a main supervisor and extra supervisors |
| `assignments` | A course assigned to a user or a group |
| `course_progress`, `module_progress`, `topic_progress` | Each learner's progress |
| `user_answers`, `quiz_results` | Quiz attempts and results |
| `learning_paths`, `learning_path_courses`, `learning_path_progress`, `learning_path_assignments` | Ordered sequences of courses and who follows them |
| `feedback` | Ratings of topics |
| `satisfaction_surveys` | The survey a learner sends after finishing a course |
| `certificates` | Certificates with an unpredictable verification code |
| `academy_activity_log` | Activity log |
| `course_versions` | Each published version of a course: its whole content frozen, with a SHA-256 |
| `academy_issuer_keys` | The Ed25519 key that signs credentials; the private half sealed with the installation's secrets key |
| `flashcard_reviews`, `review_days` | Each learner's SM-2 state per card, and the days they reviewed (the streak) |
| `open_tasks`, `task_submissions` | Open-answer tasks with their rubric, and the answers with their grade |
| `grade_appeals` | Appeals of a task grade or a failed quiz result |
| `course_cards` | A course's flashcards and glossary terms, drafts until a manager publishes them |
| `academy_ai_settings` | The core agents the academy's AI runs as, whether learners get AI help, and the daily limits |
| `topic_posts` | Questions about a topic or a whole course and their answers (one level), with moderation |
| `academy_forum_categories` | Forum categories administrators keep |
| `academy_community_settings` | Questions on or off (on); the ranking, levels and challenges on or off (off); level tiers and challenge limits; the break notice on or off (on) and its thresholds |
| `academy_learner_levels` | The last level announced to each learner |
| `academy_diagnostic_attempts` | Each learner's entry exams of a course: the questions served and the result per module |
| `academy_learner_profiles` | A learner's goal, level, language, hours a week and explanation style |
| `academy_challenge_players`, `academy_challenges`, `academy_challenge_answers`, `academy_challenge_reports` | Who plays challenges, the 1-vs-1 challenges, each player's graded answers, and reports to the team |
| `academy_learner_paths` | A learner's personal path through a course: the suggested order of its modules and reinforcement, its revision and last change |
| `academy_learner_wellbeing`, `academy_wellbeing_notices` | A learner's break-notice choices and study clock, and the last notice they chose to share with the team |
| `ranking_entries` | Who chose to appear in the ranking, and under which name |
| `scene_results` | Each learner's replies to the quiz of a scene topic |
| `ai_consents`, `ai_usage`, `ai_learner_items` | Each learner's consent to the AI, model calls per day, and what the AI made for a learner |

A learner sees a course only when it is published and assigned to them, directly or through a
group. A quiz allows a number of attempts per time window (3 per hour by default) and cannot be
retaken once passed; the correct options are never sent before an attempt, and after one the
learner sees, per question, whether they were right and its explanation (unless the quiz says
`feedbackMode: "score"`). A certificate needs the course completed (topics, quizzes and tasks) and
its survey sent. Field values and enums are listed in [API.md](API.md).

**New in 1.4.0: generate with AI, on the academy's own key**

The model is the one of a core agent identity a site administrator chooses
(`PUT /ai/settings`); its key is set in the panel's **Secrets** (`OPENAI_API_KEY`,
`ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY` or `OLLAMA_BASE_URL`), so each academy brings its own.
The kon calls it through the core's agent engine with no tools, so the core's filters, traces and
spend ceiling apply.

- **For authors, drafts marked `origin: "ai"`.** A whole course from a topic or a pasted company
  document; questions with explanations for a topic; flashcards and a glossary; a tallao-stage
  scene for a topic; a translation into another language (a new draft course); a grade proposal
  for an open task. In a published course what is generated is stored inactive; a person
  publishes or activates it. A grade proposal is never a grade.
- **For learners, personalized help.** A tutor that answers from one course's published content,
  practice on the questions they got wrong, and explanations at their level. It reaches them
  without review, marked as AI, only after an administrator turns it on and the learner
  consents (`PUT /ai/consent`). It is kept apart and never counts toward results, progress or a
  certificate.
- **What reaches the model.** For authors, course content only (and, for a grade proposal, the
  submitted answer, never who wrote it). For learners, their answers, scores and questions, with
  the core's personal-data filter on; never their name, email or account id.

**Also new in 1.4.0: community.** Learners of a course ask about a topic and answer each other;
the question's author or the team marks the answer that solved it, and the team hides what should
not be there. A ranking, OFF by default, lists only the learners who joined it, under the name
they chose (100 points per course completed, 10 per quiz passed). The kon now records each
module a learner completes (`module_progress`) and emits `academy-lms:module.completed` once.

**Also new in 1.4.0: badges.** An administrator keeps a catalog of badges; each one is earned by
hand or by a rule on an academy event: `{ event, match, subject }`, for example one badge per
module (`module.completed` with `subject: "moduleId"`) or for one course (`course.completed`
with `match: { "courseId": "…" }`). Awards are made once per badge, person and subject, after the
request that earned them committed, and emit `academy-lms:badge.awarded`. A learner reads their
own; erasing a learner deletes theirs.

**Also new in 1.4.0: levels.** OFF by default. The same points as the ranking, over all time,
make a level; administrators name the tiers and the points each starts at. A learner reads their
own level, the ranking shows the level of who joined it, and each level reached emits
`academy-lms:level.reached` once, which a badge rule may name (`match: { "level": "3" }`).

**Also new in 1.4.0: an initial diagnostic.** A course may offer an entry exam: questions drawn
from each module's quiz, graded on the server per module against that quiz's passing score. A
module passed is marked as known, as placement does. Off per course, with 1 to 5 attempts.

**Also new in 1.4.0: a learner profile.** A goal, a level, a language, hours a week and how one
likes explanations. With the learner's AI consent, the tutor, practice and explanations adapt to
it, without the learner's name; it is in the data export and goes with erasure.

**Also new in 1.4.0: a broader forum.** Questions may be about a whole course, not only a topic,
and name a category administrators keep; moderation and accepted answers work the same.

**Also new in 1.4.0: 1-vs-1 challenges.** OFF by default. Two learners enrolled in the same
course, both of whom chose to play, answer the same questions before a deadline, each in their
own time; the server grades both and says who won, and never sends the answers back. A daily
limit, reports to the team, and `academy-lms:challenge.ended` for badge rules.

**Also new in 1.4.0: personal paths.** A learner asks for their own order of a course's existing
modules. Rules build it, with no AI: modules the diagnostic placed go last as `known`, a module
it failed gets reinforcement before it (`far` or `close` to the passing score, by a threshold the
administrator sets per course). With consent and within the AI quotas, the academy's AI may
propose another order of the same modules, with a note for each reinforcement; an answer that
drops, repeats or invents a module is refused. After each quiz result the rules adjust the path:
a failure adds or deepens reinforcement, a pass removes it, and a pass well above the threshold
moves ahead. Each change emits `academy-lms:path.changed`. A path is advice: it never opens a
module the course keeps hidden, never marks anything as done and never counts toward the
certificate, whose rules stay the course's. The learner resets it to the course's own order at
any time; it is in the data export and goes with erasure.

**Also new in 1.4.0: a break notice.** From time signals only: a long session with no pause,
studying late at night in the learner's time zone, many failed quiz attempts in a short time. It
suggests a break; it reads nothing the learner writes and infers no emotion (the EU AI Act forbids
emotion recognition in education). Administrators set the thresholds or turn it off; a learner
turns it off for themselves, and then nothing about their sessions is recorded. The team sees a
learner's last notice only while that learner chooses to share it.

**Also new in 1.4.0: a person's data.** A learner downloads every academy row of theirs
(`GET /me/data-export`); an administrator downloads or erases anyone's. Erasure keeps certificates
verifiable by code and surveys' ratings, both anonymized, and emits `academy-lms:learner.erased`.
When the core deletes an account (`auth:user.deleted`, a Kitsuden with account deletion), the
academy erases that person's part the same way, on its own.

**Also new in 1.4.0: an open catalog and scene topics**

- **Open catalog.** A course with `enrollment: "open"` is listed in `GET /catalog` once published,
  and anyone signed in may enrol (`POST /courses/:id/enroll`) or leave what they enrolled in. An
  enrolment is an ordinary assignment marked `selfEnrolled`, so progress and certificates work as
  for an assigned course. Courses stay `assigned` by default.
- **Scene topics.** A topic of `kind: "scene"` holds a tallao-stage scene. Learners receive it
  without the answers of its quiz; `POST /topics/:id/scene-answers` grades them on the server, and
  passing (70%) completes the topic and counts toward the course's progress.

**New in 1.3.0**

- **Quizzes that teach.** `explanation` per question, attempts per window (`attemptsPerWindow`,
  `attemptWindowMinutes`; a 429 says when to try again), options in a new order each time
  (`shuffleOptions`), and per-question feedback after an attempt.
- **Flashcards.** The questions of the quizzes you passed come back as cards, scheduled with SM-2;
  a day with a review keeps your streak.
- **Certificates with a state.** `valid`, `revoked` or `expired`. A course can set
  `certificateValidityDays`; an expired certificate is earned again through a recertification.
  Each certificate records the course version it certifies and a SHA-256 of what it states, and
  can be downloaded as an Open Badges 3.0 credential signed with Ed25519 (`did:key`).
- **Course life cycle.** A new course is a draft. Publishing runs a checklist and freezes the
  content as a version; editing afterwards does not change what was published.
- **Events.** Assignments, passed quizzes, completed and published courses, certificates issued,
  revoked or about to expire, learning paths about to be due, task submissions and grades, and
  appeals are announced as `academy-lms:*` events for automation rules and other kons.
- **Open tasks and appeals.** Tasks graded by a person against a rubric; an agent only proposes a
  grade. A learner may appeal a task grade or a failed quiz result once.
- **Placement.** With `allowPlacement` on a course, passing a module's quiz first completes the
  module's topics.

**Upgrading from 1.2.** Courses that existed before are published; a course created from now on
starts as a draft and learners see it once it is published (`POST /courses/:id/publish`).
Certificates issued before keep working and verify as `valid`; they carry no hash, so they cannot
be downloaded as a signed credential until they are issued anew.

## Limits

- Maturity is `beta`. Over HTTP the suites check access and refusals; the content of the Excel
  files and the certificate PDF is only checked by the Bun service tests, not through the routes.
- One satisfaction survey per learner and course (a second answers 409). One recertification
  per expiry: a second call answers 409 until the course is completed again, so it cannot be
  used to reset the attempt window.
- Bulk assignment takes at most 100 courses, 1,000 users and 100 groups per request; a
  learning-path assignment at most 1,000 users and 100 groups. Repeated ids count once.
- A certificate renders the learner's name and the course title up to 120 characters, then an
  ellipsis; the name is stored up to 200.
- Quizzes are single choice: one option per question. A quiz's `timeLimitMinutes` is stored but
  not enforced.
- Per-question feedback helps a learner memorise the right options across attempts. The attempt
  window slows it down; for a quiz where that matters, set `feedbackMode: "score"`.
- No email of its own: the kon emits events (`academy-lms:*`, listed in `kon.json`), and an
  automation rule or a messaging kon decides whether to send something. The daily reminders
  (certificate about to expire, learning path due in 3 days) need the core's kon schedules; a
  missed day is not caught up. An assignment's `dueDate` triggers nothing.
- Signed credentials need the installation's secrets key (`KITSUDEN_SECRETS_KEY` in the core):
  without it `GET /credentials/:code` answers 503. The issuer is a `did:key`, so a verifier needs
  no request to this server, but nothing ties that key to your domain either; publish its id
  (`GET /credentials/issuer`) where your learners' verifiers can compare it.
- Revoking a certificate is shown by `verify`; a signed credential already downloaded stays
  validly signed (there is no status list yet), so a verifier must also call `verify`.
- Grading open tasks is manual: an agent, or the academy's AI, may propose a grade; a person makes it
  final. There is no plagiarism check.
- The AI needs the core's agent engine and an agent chosen by an administrator; without them every
  AI route answers 409. Learner features are off until turned on. Daily limits: 20 calls per
  learner and 500 for the academy by default (429 past them). A model answer that is not the
  JSON asked for is a 502 and nothing is written; a filter that stops a call is a 422.
- The kon checks a generated scene's required keys, size (200 KB) and that it points nowhere
  outside; the full scene check is the tallao-stage player's. A course draft takes a pasted
  source of at most 100,000 characters, and at most 60,000 characters of any material reach the
  model in one call.
- A scene topic with questions is completed only by passing them (`POST /topics/:id/complete` answers
  409 before). The kon grades the scene's quiz; the tallao-stage player only shows it.
- Generated cards and glossary terms are listed for learners once published; they are not part of
  the spaced review, which stays on quiz questions.
- User sync cannot create accounts: it writes academy profiles of existing accounts only, and
  `deactivateMissing` is accepted but not applied.
- No file storage of its own: topic files are kon-media references or external video URLs, and the
  media helper routes only check and parse, they upload nothing.
- Levels are counted from points each time; there is no history of levels beyond the last one
  announced. A level once announced is not taken back if points drop or tiers change.
- The diagnostic draws only from single-choice quiz questions with a right option; a module
  without a quiz is not in it. It marks topics as known; it does not pass the module's quiz.
- Challenges are turn-based, not live. A challenge past its deadline settles the next time
  someone reads it; nothing runs on a timer. Questions come from the course's quizzes, so a
  learner who studied the quizzes has an edge.
- The learner profile is free text the learner writes (the goal); it reaches the model as data,
  through the core's filters, only with the learner's AI consent.
- A personal path suggests an order; it does not enforce one. Recalibration only adjusts a path
  the learner built, and only on quiz results; the AI's order is rebuilt from the diagnostic, not
  from later results.
- The break notice knows only what the learning page reports (`POST /me/study-activity`) and the
  quiz results: time spent elsewhere is not seen, and a page that does not call it gets no
  long-session or late-night signal.
- Certificates use one built-in PDF layout; the template mode of `services/pdf.service.ts` is not
  reachable from any route.

## HTTP API

All routes need a session except `GET /api/academy/certificates/verify/:code` and
`GET /api/academy/credentials/issuer`. "Signed in" =
any account; "manager" = global admin, academy administrator or academy supervisor;
"administrator" = global admin or academy administrator. Bodies are validated with the old
`zValidator` behaviour: an invalid body is a 400 with the zod result, unknown fields are dropped.

**Pages (since 1.2.0).** `GET /courses`, `/assignments`, `/profiles` and `/surveys` take `limit`
(1-500) and `offset`. Without `limit` they return every row, as before; with it, one page. They
keep their item key and `total` (every row that matches, not only the page) and add `hasMore`:
while it is `true`, ask again with `offset` + `limit`. `/courses` is ordered oldest first. The
other lists (`/courses/:id/modules`, `/learning-paths`, `/learning-paths/mine`, `/groups`) are
bounded and read whole.

### Learning (any signed-in account)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/courses` | signed in | Active, published courses assigned to me, oldest first, with progress; filter `status`; pages `limit`, `offset`, `hasMore` |
| `GET /api/academy/courses/:id` | signed in | A course with modules, topics, files and quiz, and my progress (404 if not assigned) |
| `GET /api/academy/courses/:id/modules` | signed in | Modules of a course |
| `GET /api/academy/modules/:id` | signed in | A module with topics and quiz |
| `GET /api/academy/topics/:id` | signed in | A topic with my progress |
| `POST /api/academy/topics/:id/complete` | signed in | Mark a topic completed; recalculates course progress |
| `GET /api/academy/quizzes/:id` | signed in | A quiz with questions (correct options only for managers) |
| `POST /api/academy/quizzes/:id/answer` | signed in | Answer a quiz; returns score, per-question feedback and attempts left in the window (429 with `Retry-After` when the window is spent, 409 if passed) |
| `POST /api/academy/feedback` | signed in | Rate a topic of an assigned course |
| `POST /api/academy/surveys` | signed in | Send the satisfaction survey of a completed course |
| `GET /api/academy/certificates/:courseId` | signed in | Issue or return my certificate with its state, version and SHA-256 (403 until course and survey are done, or when revoked) |
| `GET /api/academy/certificates/:courseId/pdf` | signed in | My certificate as a PDF (`X-Certificate-SHA256` header) |
| `GET /api/academy/certificates/verify/:code` | public | Verify a certificate code: `valid` and `status` (`valid`, `revoked`, `expired`, `replaced`); 400 invalid, 404 unknown |
| `POST /api/academy/certificates/:courseId/recertify` | signed in | Start again an expired certificate: sets the course's quiz results aside (a manager may pass `userId`) |
| `GET /api/academy/credentials/:code` | signed in | My certificate as a signed Open Badges 3.0 credential (410 if not valid, 503 without a secrets key) |
| `GET /api/academy/credentials/issuer` | public | The `did:key` and public key that sign credentials |
| `GET /api/academy/flashcards/due` | signed in | Cards due for review from the quizzes I passed, with my streak (`limit`, `offset`, `hasMore`) |
| `GET /api/academy/flashcards/streak` | signed in | My review streak (current, longest, reviewed today) |
| `POST /api/academy/flashcards/:id/review` | signed in | Grade a card 0-5; SM-2 schedules its next review |
| `GET /api/academy/tasks/:id` | signed in | An open task and my submissions with their grades |
| `POST /api/academy/tasks/:id/submissions` | signed in | Submit an answer (409 while one waits for a grade, or once passed) |
| `POST /api/academy/appeals` | signed in | Appeal a graded submission or a failed quiz result, once per item |
| `GET /api/academy/appeals/mine` | signed in | My appeals and their answers (pages: `limit`, `offset`) |
| `GET /api/academy/dashboard/my-progress` | signed in | My progress |
| `GET /api/academy/learning-paths` | signed in | Active learning paths; filter `category` |
| `GET /api/academy/learning-paths/mine` | signed in | Learning paths assigned to me |
| `GET /api/academy/learning-paths/:id` | signed in | A learning path with its courses and my progress |
| `GET /api/academy/groups` | signed in | Managers: all groups with members; others: their groups without members |
| `GET /api/academy/groups/:id` | signed in | Managers: with members and supervisors; a member: without them; others: 404 |
| `POST /api/academy/media/validate` | signed in | Check a file's size and MIME type; uploads nothing |
| `POST /api/academy/media/youtube-info` | signed in | Parse a YouTube URL (id, embed and thumbnail URLs) |
| `POST /api/academy/media/normalize-video` | signed in | Normalize a YouTube, Vimeo or direct video URL |

### Generate with AI (since 1.4.0)

Every AI route answers 409 with no agent engine or no agent chosen, 429 past a daily limit, 502
when the model's answer is not usable (nothing written) and 422 when a core filter stopped it.

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/ai/settings` | administrator | The chosen agents, learner features on or off, daily limits, and whether there is an agent engine |
| `PUT /api/academy/ai/settings` | administrator | Choose `authorAgentId` and `tutorAgentId` (site administrator only), turn `learnerFeatures` on, set `learnerDailyLimit` and `academyDailyLimit` |
| `POST /api/academy/ai/course-drafts` | administrator | A whole draft course from `topic` or `sourceText` (≤ 100,000 characters), in `language` |
| `POST /api/academy/ai/topics/:id/questions` | administrator | Questions with explanations for a topic, into its module's quiz (inactive in a published course) |
| `POST /api/academy/ai/courses/:id/cards` | administrator | Draft flashcards, or glossary terms with `kind: "term"` |
| `POST /api/academy/ai/topics/:id/scene` | administrator | A tallao-stage scene as a new inactive `scene` topic after the topic |
| `POST /api/academy/ai/courses/:id/translation` | administrator | The course's active content in another `language`, as a new draft course (409 if too large; scene topics are skipped and counted) |
| `POST /api/academy/ai/submissions/:id/grade-proposal` | manager | A grade proposal for a task submission (`proposedOrigin: "ai"`), never final |
| `GET /api/academy/courses/:id/cards` | signed in | A course's cards and glossary: published ones for learners, all for managers (pages: `limit`, `offset`) |
| `POST /api/academy/courses/:id/cards` | administrator | Add a card or term by hand (draft) |
| `PUT /api/academy/cards/:id` | administrator | Edit a card, or publish it (`status: "published"`) |
| `DELETE /api/academy/cards/:id` | administrator | Delete a card |
| `GET /api/academy/ai/consent` | signed in | My consent, whether the academy offers AI help, and what it sends |
| `PUT /api/academy/ai/consent` | signed in | Give or withdraw my consent (`granted`) |
| `POST /api/academy/ai/courses/:id/tutor` | signed in | Ask a course's tutor (`message`); answers from the published course only and remembers my last 3 questions on it |
| `POST /api/academy/ai/quizzes/:id/practice` | signed in | New practice questions on the ideas I got wrong in my last attempt, from the module's lessons (409 before an attempt, and for a quiz that shows only the score) |
| `POST /api/academy/ai/topics/:id/explanation` | signed in | The topic explained again, `simpler` or `deeper` |
| `GET /api/academy/ai/my-items` | signed in | What the AI made for me (filter `courseId`; 100 per page, `offset` and `hasMore`) |
| `DELETE /api/academy/ai/my-items` | signed in | Delete it all; consent stays as it is |

### Catalog and scenes (since 1.4.0)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/catalog` | signed in | Open, published, active courses with `enrolled`; `q`, `limit` (≤ 100), `offset` |
| `POST /api/academy/courses/:id/enroll` | signed in | Enrol in an open course (404 if not open; `already: true` if it is yours) |
| `DELETE /api/academy/courses/:id/enroll` | signed in | Leave a course you enrolled in (409 if it was assigned to you) |
| `POST /api/academy/topics/:id/scene-answers` | signed in | Grade my answers to a scene topic's quiz; passing completes the topic |

### Community (since 1.4.0)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/community/settings` | signed in | `questionsEnabled` (on by default), `rankingEnabled`, `levelsEnabled`, `challengesEnabled` (off by default) and challenge limits |
| `PUT /api/academy/community/settings` | administrator | Turn questions, the ranking or challenges on or off; challenge limits |
| `GET /api/academy/topics/:id/questions` | signed in | A topic's questions with their answers (`limit`, `offset`); hidden posts without text for learners |
| `POST /api/academy/topics/:id/questions` | signed in | Ask about a topic you can read (≤ 5,000 characters; 20 posts an hour), optionally in a `categoryId` |
| `GET /api/academy/courses/:id/questions` | signed in | Questions about the whole course with their answers (`limit`, `offset`, `categoryId`) |
| `POST /api/academy/courses/:id/questions` | signed in | Ask about a course you can read, optionally in a `categoryId` |
| `GET /api/academy/forum/categories` | signed in | The active categories (the team also sees switched-off ones) |
| `POST /api/academy/forum/categories` | administrator | Create a category |
| `PUT /api/academy/forum/categories/:id` | administrator | Rename, move or switch it off |
| `DELETE /api/academy/forum/categories/:id` | administrator | Delete it; its questions stay without one |
| `POST /api/academy/topic-posts/:id/answers` | signed in | Answer a question (one level) |
| `PUT /api/academy/topic-posts/:id` | the author | Edit your post |
| `DELETE /api/academy/topic-posts/:id` | the author, the team | Delete it; a question others answered is hidden instead |
| `POST /api/academy/topic-posts/:id/moderate` | manager | `status` `hidden` or `visible` (a supervisor only for their groups' learners) |
| `POST /api/academy/topic-posts/:id/accept` | question's author, the team | Mark the answer that solved it |
| `GET /api/academy/ranking` | signed in | Top 20 of who joined, plus your place (`period` 30/90/365/all, `groupId`); 409 while off |
| `PUT /api/academy/ranking/me` | signed in | Join under `displayName`, or rename |
| `DELETE /api/academy/ranking/me` | signed in | Leave the ranking |

### Levels, diagnostic and learner profile (since 1.4.0)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/levels` | signed in | Whether levels are on, the tiers and the points per course and quiz |
| `PUT /api/academy/levels` | administrator | Turn levels on or off, set the tiers (`null`: the default ones) |
| `GET /api/academy/me/level` | signed in | My points, level and the next one; 409 while off |
| `PUT /api/academy/courses/:id/diagnostic-settings` | administrator | Offer the course's diagnostic, its attempts (1-5) and questions per module (1-10) |
| `GET /api/academy/courses/:id/diagnostic` | signed in | Whether it is offered, my attempts and my last result per module |
| `POST /api/academy/courses/:id/diagnostic` | signed in | Start it (or get my open attempt): questions without their solution |
| `POST /api/academy/diagnostic-attempts/:id/answers` | signed in | Hand it in; modules passed are marked as known |
| `GET /api/academy/me/learner-profile` | signed in | My learner profile |
| `PUT /api/academy/me/learner-profile` | signed in | Fill it in; `useForAi` decides whether the AI tutor reads it |
| `DELETE /api/academy/me/learner-profile` | signed in | Delete it |

### Challenges (since 1.4.0)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/challenges/me` | signed in | Whether challenges are on and whether I play |
| `PUT /api/academy/challenges/me` | signed in | Play, under a `displayName`; 409 while off |
| `DELETE /api/academy/challenges/me` | signed in | Stop playing; my open challenges are cancelled |
| `GET /api/academy/courses/:id/challengers` | signed in | Players enrolled in the course I can challenge (`limit`, `offset`) |
| `POST /api/academy/courses/:id/challenges` | signed in | Challenge a player of the course; daily limit (429), one open per pair (409) |
| `GET /api/academy/challenges` | signed in | My challenges, newest first (pages: `limit`, `offset`) |
| `GET /api/academy/challenges/:id` | a participant | One challenge: status, my score, the other's once ended |
| `POST /api/academy/challenges/:id/accept` | the invited player | Accept: both get the answering time |
| `POST /api/academy/challenges/:id/decline` | the invited player | Decline |
| `POST /api/academy/challenges/:id/cancel` | the challenger | Take it back while pending |
| `GET /api/academy/challenges/:id/questions` | a participant | The questions, without their solution, while active and before I answer |
| `POST /api/academy/challenges/:id/answers` | a participant | Answer once; graded on the server, never sent back |
| `POST /api/academy/challenges/:id/report` | a participant | Report the other player to the team, once |
| `GET /api/academy/challenge-reports` | manager | Reports, open first (a supervisor only for their groups' learners) |
| `POST /api/academy/challenge-reports/:id/resolve` | manager | `dismiss`, `cancel` the challenge, or `remove` the reported player |

### Personal paths and the break notice (since 1.4.0)

| Route | Who | What |
| --- | --- | --- |
| `GET /api/academy/courses/:id/path` | signed in | My path through the course, or its own order (`personal: false`) |
| `POST /api/academy/courses/:id/path` | signed in | Build my path by rules from my diagnostic and profile; 409 while paths are off |
| `POST /api/academy/ai/courses/:id/path` | signed in | Have the AI order my modules, with notes; needs AI help and consent |
| `DELETE /api/academy/courses/:id/path` | signed in | Back to the course's own order |
| `PUT /api/academy/courses/:id/path-settings` | administrator | Paths on or off in the course, `farGap` and `aheadMargin` |
| `GET /api/academy/me/wellbeing` | signed in | My break-notice choices, study clock and the suggestions that apply now |
| `PUT /api/academy/me/wellbeing` | signed in | Notices on or off, share with the team, my time zone |
| `POST /api/academy/me/study-activity` | signed in | The learning page says I am studying; returns any break suggestion |
| `GET /api/academy/wellbeing-settings` | signed in | The academy's break-notice thresholds |
| `PUT /api/academy/wellbeing-settings` | administrator | Turn the break notice on or off and set its thresholds |
| `GET /api/academy/wellbeing-notices` | manager | The last notice of learners who chose to share it (a supervisor only for their groups) |

### Badges (since 1.4.0)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/badges` | anyone | The active badges, without their rules |
| `GET /api/academy/badges/all` | administrator | Every badge with its rule and how many earned it |
| `POST /api/academy/badges` | administrator | Create a badge, with or without a rule; 409 if the key exists |
| `PUT /api/academy/badges/:id` | administrator | Change it by key, or switch it off (`active: false`) |
| `DELETE /api/academy/badges/:id` | administrator | Delete it and its awards |
| `GET /api/academy/me/badges` | signed in | My badges, newest first (pages: `limit`, `offset`) |
| `GET /api/academy/people/:id/badges` | administrator | A person's badges (pages: `limit`, `offset`) |
| `POST /api/academy/badge-awards` | administrator | Award by hand, once per `subject`; 200 with `already: true` if it was |
| `DELETE /api/academy/badge-awards/:id` | administrator | Revoke an award |

### A person's data (since 1.4.0)

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/me/data-export` | signed in | Every academy row of mine, by table, as JSON |
| `GET /api/academy/people/:id/data-export` | administrator | The same, for any account id |
| `DELETE /api/academy/people/:id/data?confirm=<id>` | administrator | Erase a person's academy data: certificates stay verifiable without owner or name, survey ratings stay without owner or free text; not your own |

### Content (administrator)

| Route | Who | What it does |
| --- | --- | --- |
| `POST /api/academy/courses` | administrator | Create a course (a draft) |
| `PUT /api/academy/courses/:id` | administrator | Update a course |
| `GET /api/academy/courses/:id/checklist` | manager | What blocks publishing the course, and what only warns |
| `POST /api/academy/courses/:id/publish` | administrator | Publish: runs the checklist (422) and freezes a new version when the content changed |
| `POST /api/academy/courses/:id/unpublish` | administrator | Back to draft; learners stop seeing it |
| `GET /api/academy/courses/:id/versions` | manager | Published versions, and whether the course changed since the last |
| `GET /api/academy/courses/:id/versions/:version` | manager | One version as it was published |
| `DELETE /api/academy/courses/:id` | administrator | Deactivate a course |
| `POST /api/academy/modules` | administrator | Create a module |
| `PUT /api/academy/modules/:id` | administrator | Update a module |
| `DELETE /api/academy/modules/:id` | administrator | Delete a module |
| `POST /api/academy/modules/reorder` | administrator | Reorder modules |
| `POST /api/academy/topics` | administrator | Create a topic |
| `PUT /api/academy/topics/:id` | administrator | Update a topic |
| `DELETE /api/academy/topics/:id` | administrator | Delete a topic |
| `POST /api/academy/topics/reorder` | administrator | Reorder topics |
| `POST /api/academy/topics/:id/files` | administrator | Attach a file to a topic |
| `DELETE /api/academy/files/:id` | administrator | Remove a topic file |
| `POST /api/academy/quizzes` | administrator | Create a quiz |
| `PUT /api/academy/quizzes/:id` | administrator | Update a quiz |
| `DELETE /api/academy/quizzes/:id` | administrator | Delete a quiz |
| `POST /api/academy/quizzes/:id/questions` | administrator | Add a question |
| `PUT /api/academy/questions/:id` | administrator | Update a question |
| `DELETE /api/academy/questions/:id` | administrator | Delete a question |
| `POST /api/academy/questions/:id/options` | administrator | Add an option |
| `PUT /api/academy/options/:id` | administrator | Update an option |
| `DELETE /api/academy/options/:id` | administrator | Delete an option |
| `POST /api/academy/tasks` | administrator | Create an open task with its rubric |
| `PUT /api/academy/tasks/:id` | administrator | Update a task |
| `DELETE /api/academy/tasks/:id` | administrator | Delete a task with its submissions |
| `POST /api/academy/learning-paths` | administrator | Create a learning path |
| `PUT /api/academy/learning-paths/:id` | administrator | Update a learning path |
| `DELETE /api/academy/learning-paths/:id` | administrator | Deactivate a learning path |
| `POST /api/academy/learning-paths/:id/courses` | administrator | Add a course to a path |
| `PUT /api/academy/learning-paths/:id/courses/:courseId` | administrator | Update a course in a path |
| `DELETE /api/academy/learning-paths/:id/courses/:courseId` | administrator | Remove a course from a path |

### People, assignments and reports

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/academy/profiles` | manager | Academy profiles; filter by role; pages `limit`, `offset`, `hasMore` |
| `POST /api/academy/profiles` | administrator | Create a profile or update its role and notes |
| `PUT /api/academy/profiles/:id/role` | administrator | Change a user's academy role |
| `POST /api/academy/groups` | administrator | Create a group |
| `PUT /api/academy/groups/:id` | administrator | Update a group |
| `DELETE /api/academy/groups/:id` | administrator | Delete a group |
| `POST /api/academy/groups/:id/members` | administrator | Add members |
| `DELETE /api/academy/groups/:id/members/:userId` | administrator | Remove a member |
| `POST /api/academy/groups/:id/supervisors` | administrator | Add an extra supervisor |
| `DELETE /api/academy/groups/:id/supervisors/:supervisorId` | administrator | Remove an extra supervisor |
| `GET /api/academy/assignments` | manager | List assignments; pages `limit`, `offset`, `hasMore` |
| `GET /api/academy/assignments/:id` | manager | Assignment detail |
| `POST /api/academy/assignments` | manager | Assign a course to a user or group (a supervisor only within their groups) |
| `POST /api/academy/assignments/multiple` | manager | Assign several courses in bulk |
| `PUT /api/academy/assignments/:id` | manager | Update an assignment |
| `DELETE /api/academy/assignments/:id` | administrator | Delete an assignment |
| `POST /api/academy/learning-paths/:id/assign` | manager | Assign a learning path |
| `GET /api/academy/learning-paths/:id/stats` | manager | Learning path statistics |
| `GET /api/academy/courses/:id/stats` | manager | Course statistics |
| `GET /api/academy/surveys` | manager | List surveys; pages `limit`, `offset`, `hasMore` |
| `GET /api/academy/surveys/stats` | manager | Survey statistics |
| `GET /api/academy/surveys/:id` | manager | Survey detail |
| `GET /api/academy/dashboard` | manager | Totals, hours, completion rate, alerts |
| `GET /api/academy/reports/courses` | manager | Course report |
| `GET /api/academy/reports/users/:id` | manager | Report of one learner |
| `GET /api/academy/reports/progress` | manager | Progress report |
| `GET /api/academy/export/assignments` | manager | Assignments as .xlsx (`courseId`, `groupId`) |
| `GET /api/academy/export/progress` | manager | Progress as .xlsx (`courseId`, `groupId`) |
| `GET /api/academy/export/surveys` | manager | Surveys as .xlsx (`courseId`) |
| `POST /api/academy/sync/users` | administrator | Create or update the academy profiles of a JSON list of existing accounts |
| `POST /api/academy/sync/users/csv` | administrator | The same with a raw CSV body |
| `GET /api/academy/sync/role-mapping` | administrator | Example mapping from external roles to academy roles |
| `POST /api/academy/certificates/:code/revoke` | administrator | Revoke a certificate with a reason |
| `GET /api/academy/submissions` | manager | Task submissions of the learners I manage, to grade |
| `POST /api/academy/submissions/:id/grade` | manager | Grade against the rubric; from an agent it is only a proposal |
| `GET /api/academy/appeals` | manager | Appeals of the learners I manage (pages: `limit`, `offset`) |
| `POST /api/academy/appeals/:id/resolve` | manager | Accept (with new points for a task) or reject; people only, not agents |

## Who can do what

The policy is `academy.policy.ts` (resources `academy` and `academy-course`). The role that counts
is the academy role in `training_user_profiles`, and only while the profile is active; a site
`editor` has no academy rights by being one. Nobody gives themselves a profile: an administrator
creates it.

| Actor | What it may do |
| --- | --- |
| Anonymous | Verify a certificate code, read the credential issuer and the badge catalog only (401 elsewhere) |
| Account without a profile, or `student` | Its assigned courses, progress, quizzes, surveys, certificates; groups it belongs to |
| `supervisor` | Manager routes: assignments, reports, exports, profiles list; only the learners and groups it supervises |
| `administrator`, or global `admin` account | Everything, including content, groups, profiles and deletes |
| Agent | Signed-in routes with `user:act`, `admin` or an `academy-lms:` / `kon:academy-lms:` scope; manager routes with `academy:manage`, administrator routes with `academy:administer` (`academy:*`, `academy-lms:*`, `kon:academy-lms:*` or `admin` open both). A managing agent manages every learner, not a set of groups |

Row security (migrations `0003` to `0009`, plus the core's owner policies) isolates the personal
tables by `user_id`; an academy administrator sees all rows, a supervisor the rows of learners in
the groups it supervises. Agents are recognised through the core's `kitsuden_agent_can_in_kon`
(migration `0009`): `academy:manage` reads and writes the personal tables of every learner (and
reads the profiles), `academy:administer` also writes the profiles; a denial (`!academy:*`,
`!academy-lms:*`) wins. A fine operation scope alone (`kon:academy-lms:<operation>`) passes the
route but row security still limits the agent to its own rows.

Since 1.4.0: `academy_learner_profiles` and `academy_challenge_players` are their owner's only;
`academy_learner_levels`, `academy_diagnostic_attempts` and `academy_challenge_answers` are read
by their owner and written only by the system context (the routes, after their checks), so a
learner cannot rewrite a result; `academy_challenges` are read by their two participants and the
team; `academy_challenge_reports` by their author and the team; forum categories are written by
academy administrators (migrations `0015` to `0019`). `academy_learner_paths` and
`academy_learner_wellbeing` are their owner's only; `academy_wellbeing_notices` is written by its
owner only while they share it, and read by the team then (migration `0020`).

**404 instead of 403.** A course, topic or group a learner is not assigned to or not a member of
answers 404. So does a draft course, for a learner.

**The AI follows the same rules.** Authors' AI routes are for academy administrators, like the
content routes; a supervisor proposes a grade only for learners of their groups. Only a site
administrator chooses which core agents the academy runs as (each runs on its own key and budget).
Everything a learner wrote (a tutor question, the tutor's memory, a task answer to grade) goes in
the message, where the core's personal-data and injection filters run. Practice never sends the
model the quiz's right answers or explanations, only the text of the missed questions and the
module's lessons. Generated scenes may not point to any outside address. The daily count is taken
in its own short transaction, so no call holds it while the model answers. Learners' AI needs the administrator's switch and the
learner's own consent, checked on every call. `ai_consents` and `ai_learner_items` are read by
their owner (and the system context) only, not by supervisors; `ai_usage` by the system context
only, so a learner cannot reset their count; `academy_ai_settings` by administrators.

**People decide grades.** An agent's grade of a task submission is stored as a proposal; an agent
cannot resolve an appeal. Nobody grades their own submission or resolves their own appeal, and a
supervisor grades and resolves only for learners of the groups it supervises (in the routes and in
row security, migration `0010`). The signing key's table is readable only by the system context.

## Configuration

No environment variables. The academy's AI is set with `PUT /ai/settings` (agents, learner
features, daily limits); its key lives in the core's Secrets. The certificate color comes from the course's
`coverColor` (default `#009c3c`).

## Agents and MCP

Every route is a kon SDK operation with the fine scope `kon:academy-lms:<operation>` and an MCP
tool `academy-lms__<operation>` (ids in `academy-lms.routes.ts`), except five that are REST only:
`download-certificate-pdf` (PDF bytes), `export-assignments`, `export-progress`,
`export-surveys` (Excel files) and `sync-users-csv` (raw CSV body).

Writes marked sensitive, which an admin can hold for human approval
(`202 KITSUDEN_E_APPROVAL_REQUIRED`): `assign-courses-in-bulk`, `assign-learning-path`,
`reorder-modules`, `reorder-topics`, `create-profile`, `change-profile-role`,
`revoke-certificate`, and every DELETE.

Events (all private: automation rules hear them, other kons only if `kon.json` lists them):
`academy-lms:assignment.created`, `quiz.passed`, `course.completed`, `course.published`,
`certificate.issued`, `certificate.revoked`, `certificate.expiring`, `learning-path.due-soon`,
`task.submitted`, `task.graded`, `appeal.opened`, `appeal.resolved`. Payloads in `kon.json`.
Details for agents: [AGENTS.md](AGENTS.md).

## Tests

| File | Covers |
| --- | --- |
| `tests/unit/security-academy.test.ts` | Course access by assignment, hidden answers, quiz limits, own progress, groups, academy roles, certificates |
| `tests/unit/kon-academy-lms-agents-and-sync.test.ts` | Agent scopes in row security (forced RLS, non-superuser role) and user sync writing profiles |
| `tests/unit/academy-without-relational-api.test.ts` | A course end to end: build, study, quiz, survey, certificate, learning path, management views |
| `tests/unit/kon-academy-lms-pagination.test.ts` | Pages of my courses, assignments and profiles (`limit`, `offset`, `hasMore`, `total`) |
| `tests/unit/kon-academy-lms-ai.test.ts` | 1.4.0 AI with a double of the core's agent engine: settings, drafts and their origin, inactive in published courses, 502 on unusable answers, scene check, translation, grade proposals, consent, what reaches the model, quotas, row security of the new tables |
| `tests/unit/kon-academy-lms-community.test.ts` | 1.4.0 questions per topic and moderation, module completion once, the opt-in ranking, row security of 0013, erasure in threads |
| `tests/unit/kon-academy-lms-levels.test.ts` | 1.4.0 levels: tiers, my level, the ranking's levels, `level.reached` once and as a badge rule, row security of 0015 |
| `tests/unit/kon-academy-lms-diagnostic.test.ts` | 1.4.0 diagnostic: settings, questions without solution, grading per module, placement, attempts, row security of 0016 |
| `tests/unit/kon-academy-lms-profile-forum.test.ts` | 1.4.0 learner profile (owner only, AI only with consent, export and erasure) and the forum (course questions, categories, moderation) |
| `tests/unit/kon-academy-lms-challenges.test.ts` | 1.4.0 challenges: opt-in, enrolment, daily limit, grading, answers never sent, expiry, reports, `challenge.ended`, erasure, row security of 0019 |
| `tests/unit/kon-academy-lms-paths.test.ts` | 1.4.0 personal paths: rules from the diagnostic and profile, recalibration after quiz results, `path.changed`, the course's hidden modules, the AI's order and its refusal, reset, export and erasure, row security of 0020 |
| `tests/unit/kon-academy-lms-wellbeing.test.ts` | 1.4.0 break notice: thresholds, long session, pauses, late night by time zone, failed attempts, opt-out, sharing with the team, export and erasure, row security of 0020 |
| `tests/unit/kon-academy-lms-badges.test.ts` | 1.4.0 badge catalog, rules on academy events once per subject, awards by hand, owner-only reads, erasure |
| `tests/unit/kon-academy-lms-privacy.test.ts` | 1.4.0 export of one's own data and anyone's by an administrator, erasure with anonymized certificates and surveys |
| `tests/unit/kon-academy-lms-catalog.test.ts` | 1.4.0 open catalog, enrol and leave, scene topics without answers for learners, scene grading and completion, row security of `scene_results` |
| `tests/unit/kon-academy-lms-learning.test.ts` | 1.3.0 end to end: quiz window and feedback, flashcards, drafts and versions, certificate states and signed credentials, tasks, grades and appeals, placement, reminders, row security of the new tables; SM-2 and credential services |
| `kons/kon-academy-lms/tests/academy-lms.test.ts` | Services (PDF, Excel, media, user sync); runs on Bun |
| `kons/kon-academy-lms/tests/run-tests.sh` | Manual smoke test against a running API with a session cookie |

```bash
pnpm vitest run tests/unit/security-academy.test.ts
pnpm vitest run tests/unit/academy-without-relational-api.test.ts
pnpm test:bun   # bun suites, academy-lms included (sets a placeholder DATABASE_URL)
```

## License

MIT
