# kon-academy-lms: data reference

Values, formats and responses the API uses. The full list of routes, with who may call each one,
is in [README.md](README.md#http-api).

## Enums

| Enum | Values |
| --- | --- |
| `training_role` | `administrator`, `supervisor`, `student` |
| `course_type` | `ONBOARDING`, `MANAGEMENT`, `TECHNICAL`, `TOOLS`, `DEVELOPMENT` |
| `assignment_method` | `manual`, `group`, `automatic` |
| `department` | `ACCOUNTING`, `FINANCE`, `EXECUTIVE`, `LEGAL`, `BUSINESS`, `OPERATIONS`, `HUMAN_RESOURCES`, `TECHNOLOGY`, `OTHER` |
| `job_title` | `Assistant`, `Analyst`, `Professional`, `Coordinator`, `Supervisor`, `Head`, `Manager` |
| `place` | `OFFICE`, `HOME`, `TRANSIT` |
| `survey_role` | `Participant`, `Speaker`, `Organizer`, `Other` |

## Tables

| Table | Holds |
| --- | --- |
| `training_user_profiles` | Academy role and data of a user |
| `courses` | Courses; `diagnostic_enabled`, `diagnostic_attempts` (1), `diagnostic_questions` (3 per module) since 1.4.0; `personal_paths` (on), `path_far_gap` (20), `path_ahead_margin` (20) since migration 0020 |
| `course_modules` | Modules of a course |
| `topics` | Topics of a module |
| `additional_files` | Files attached to a topic |
| `quizzes` | Quiz of a module |
| `questions` | Quiz questions |
| `question_options` | Options of a question |
| `assignment_groups` | Groups of learners |
| `group_users` | Group members |
| `group_supervisors` | Extra supervisors of a group |
| `assignments` | Course assignments to a user or group |
| `course_progress`, `module_progress`, `topic_progress` | Progress |
| `user_answers`, `quiz_results` | Quiz answers and results |
| `learning_paths`, `learning_path_courses` | Learning paths and their courses |
| `learning_path_progress`, `learning_path_assignments` | Path progress and assignments |
| `feedback` | Topic ratings |
| `satisfaction_surveys` | Course surveys (`presenter` rating 1-5, `recommendation` text) |
| `certificates` | Issued certificates |
| `academy_activity_log` | Activity log |
| `course_versions` | Published versions of a course (`snapshot` jsonb, `content_hash`) |
| `academy_issuer_keys` | Credential signing key (public Multikey, sealed private key) |
| `flashcard_reviews` | SM-2 state per learner and question (`ease_factor`, `interval_days`, `repetitions`, `due_at`) |
| `review_days` | Days (UTC) a learner reviewed flashcards |
| `open_tasks` | Open-answer tasks of a module (`prompt`, `rubric`, `min_passing_score`) |
| `task_submissions` | Answers to a task, their grade and any agent proposal |
| `grade_appeals` | Appeals of a submission or a quiz result |
| `course_cards` | Cards (`kind: card`) and glossary terms (`term`) of a course: `front`, `back`, `status` (`draft`, `published`), `origin` |
| `academy_ai_settings` | One row (`id = 'academy'`): `author_agent_id`, `tutor_agent_id`, `learner_features`, `learner_daily_limit` (20), `academy_daily_limit` (500) |
| `topic_posts` | Questions (`parent_id` null) and answers about a topic (`topic_id`) or a whole course (`topic_id` null, `course_id`): `category_id`, `author_name` (copy), `by_team`, `status` (`visible`/`hidden`), `accepted` |
| `academy_forum_categories` | `name`, `description`, `position`, `active` |
| `academy_community_settings` | One row (`id = 'academy'`): `questions_enabled`, `ranking_enabled`, `levels_enabled`, `level_tiers` (`[{ name, minPoints }]`, null: the defaults), `challenges_enabled`, `challenges_per_day` (5), `challenge_questions` (5), `challenge_hours` (48), `wellbeing_enabled` (on), `session_minutes` (120), `break_minutes` (15), `late_start_hour` (23), `late_end_hour` (5), `failed_attempts` (5), `failed_window_minutes` (30) |
| `academy_learner_levels` | `user_id`, `level`, `points`: the last level announced |
| `academy_diagnostic_attempts` | `user_id`, `course_id`, `question_ids`, `submitted_at`, `results` (`[{ moduleId, percent, passed }]`), `placed_modules` |
| `academy_learner_profiles` | `user_id`, `goal`, `level` (`beginner`/`intermediate`/`advanced`), `language`, `hours_per_week`, `explanation_style` (`brief`/`detailed`/`examples`/`step-by-step`), `use_for_ai` |
| `academy_challenge_players` | `user_id`, `display_name`: who plays challenges |
| `academy_challenges` | `course_id`, `challenger_id`, `opponent_id`, `status` (`pending`, `declined`, `active`, `finished`, `expired`, `cancelled`), `question_ids`, `max_score`, `deadline`, scores, `winner_id` (null: a tie) |
| `academy_challenge_answers` | One player's answers to a challenge (`answers`, `score`); never returned by a route |
| `academy_challenge_reports` | `reporter_id`, `reported_id`, `reason`, `status` (`open`, `dismissed`, `cancelled`, `removed`) |
| `academy_learner_paths` | Key (`user_id`, `course_id`); `steps` (`[{ kind: module or reinforce, moduleId, status: todo or known, gap: close or far, reason, note }]`), `source` (`rules` or `ai`), `generated`, `revision`, `last_change` |
| `academy_learner_wellbeing` | Key `user_id`; `notices` (on), `share_with_team` (off), `time_zone` (IANA), `session_started_at`, `last_activity_at` |
| `academy_wellbeing_notices` | Key `user_id`; `signals` (`[{ signal: long-session, late-night or failed-attempts, ... }]`), `noticed_at`; only while the learner shares |
| `ranking_entries` | `user_id`, `display_name`: who joined the ranking |
| `academy_badges` | The badge catalog: `key`, `name`, `description`, `image`, `color`, `rule` (`{ event, match, subject }`), `active` |
| `academy_badge_awards` | Who earned what: `badge_id`, `user_id`, `subject`, `source` (`rule` or `manual`), `event`, `reason`, `awarded_by` |
| `scene_results` | Replies to a scene topic's quiz: `score_percent`, `passed`, `answers` (indexes) |
| `ai_consents` | A learner's consent: `granted`, `granted_at`, `withdrawn_at` |
| `ai_usage` | Model calls per `day` and `subject` (a learner id, or `*academy*`) |
| `ai_learner_items` | What the AI made for a learner: `kind` (`tutor`, `practice`, `explanation`), `content` jsonb |

**Origin (since 1.4.0).** `courses`, `course_modules`, `topics`, `quizzes`, `questions` and
`course_cards` carry `origin` (`person`, `ai`) and `generated` (`agentId`, `provider`, `model`,
`traceId`, `at`) for AI rows. `courses` adds `language` (BCP 47) and `translated_from`; `topics` adds
`kind` (`text`, `scene`) and `scene` (a tallao-stage scene, format v1); `task_submissions` adds
`proposed_origin` and `proposed_generated`.

**Catalog (since 1.4.0).** `courses.enrollment` is `assigned` (default) or `open`; `assignments.self_enrolled`
marks an enrolment the learner made. A scene's `quiz` is a list of `{question, options[], answer, explain?}`
(`answer` is the index of the right option); learners receive it without `answer` and `explain`.

## Topic body

`POST /api/academy/topics` takes `moduleId`, `title`, `content`, `position` (default 1) and
optionally `videoLocal`, `imageId`, `documentId` (kon-media references), `videoYoutube` and
`externalVideo`. Examples with YouTube: [tests/youtube-examples.md](tests/youtube-examples.md).

## Courses

`status` is `draft` or `published`. `POST /courses` creates a draft; it also takes
`certificateValidityDays` (1-36500, or null: never expires) and `allowPlacement`.
`POST /courses/:id/publish` answers 422 with `{ checklist: { ready, blockers, warnings } }` when
something blocks, else `{ version, newVersion, contentHash, checklist }`. Blockers: no title or
description, the course deactivated, no active module, an empty module, a topic with no content, a
quiz with no question, a question without two options or without exactly one correct option, a
task whose rubric has no points.

## Quizzes

Quiz fields: `attemptsPerWindow` (1-20, default 3), `attemptWindowMinutes` (1-10080, default 60),
`feedbackMode` (`questions`, default, or `score`), `shuffleOptions` (default true). Question
field: `explanation` (up to 5000 characters).

`POST /api/academy/quizzes/:id/answer` takes `{ "answers": { "<questionId>": "<optionId>" } }` and
returns `result`: `id`, `score`, `maxScore`, `percent`, `passed`, `minScore`, `attemptsLeft` in
the current window, `attemptWindowMinutes`, `questions` (per question `questionId`, `correct` and
`explanation`, never which option is right; absent with `feedbackMode: "score"`) and, when
placement completed topics, `placedTopics`. When the window is spent: 429 with `Retry-After` and `retryAfterSeconds`. A passed quiz
cannot be retaken (409). An option of another question does not score.

## Flashcards

A card is a question of a quiz you passed: `{ questionId, quizId, courseId, front, back: { answer,
explanation }, state }`. `POST /flashcards/:id/review` takes `{ "quality": 0-5 }`: below 3 the
card starts again tomorrow; otherwise the interval grows (1 day, 6 days, then times the ease
factor, at most 3650 days). The streak counts consecutive UTC days with a review.

## Open tasks and appeals

A rubric is a list of 1-20 criteria `{ id, title, description?, maxPoints }`. A grade gives points
for every criterion: `{ "scores": { "<criterion id>": points }, "feedback"? }`; the score is the
percentage of the total, and the submission passes at the task's `minPassingScore`. An appeal takes
either `submissionId` or `quizResultId`, and a `reason`. Resolving takes `decision` (`accepted` or
`rejected`), `resolution`, and for an accepted task appeal the new `scores`; an accepted quiz
appeal passes the result.

## Certificates

Codes have the form `CERT-XXXXXXXX-XXXXXXXX-XXXXXXXXXXXX` and are not predictable.
`GET /api/academy/certificates/verify/:code` needs no session: 400 for a malformed code, 404 for
an unknown one, else `{ valid, status, certificate }` with `status` `valid`, `revoked`, `expired`
or `replaced` (an old code of a certificate issued anew). The PDF is generated with `pdfkit`,
colored with the course's `coverColor`, and its response carries `X-Certificate-SHA256`.

`contentHash` is the SHA-256 of the canonical JSON (RFC 8785) of
`{ code, userId, userName, courseId, courseName, courseVersion, completedAt, issuedAt, expiresAt }`.

`GET /api/academy/credentials/:code` returns an Open Badges 3.0 `OpenBadgeCredential` with a
`DataIntegrityProof` (`cryptosuite: "eddsa-jcs-2022"`). The issuer id is a `did:key` of the
academy's Ed25519 key; the proof's `verificationMethod` is that DID with its fragment. The
credential's `evidence` carries the `contentHash`.

## Excel exports

`GET /api/academy/export/assignments` and `GET /api/academy/export/progress` filter by `courseId`
and `groupId`; `GET /api/academy/export/surveys` by `courseId`. They return an `.xlsx` attachment
built with `exceljs`.

## User sync

`POST /api/academy/sync/users` takes
`{ "users": [{ "externalId", "userId"?, "email", "name", "role"?, "active"?, ... }], "config"? }`;
`POST /api/academy/sync/users/csv` takes a raw CSV body with a header row:

```csv
externalId,userId,email,name,lastName,department,jobTitle,role
EMP001,<account id>,jane@example.com,Jane,Doe,TECHNOLOGY,Analyst,supervisor
```

Both create or update the academy profile (role, active flag, notes) of each row's account. A kon
cannot create accounts or look them up by email, so each row names an existing account by
`userId` (or by `externalId` when the external system already uses the account id); a row whose
account does not exist is counted in `result.failed` with its reason in `result.errors`. The role
is the row's `role` when it is an academy role (`administrator`, `supervisor`, `student`), else
`config.roleMapping` maps it, else `student`. `config.createNewUsers: false` skips accounts
without a profile and `config.updateExisting: false` skips those with one. The JSON route answers
400 and writes nothing if any row is invalid; the CSV route skips invalid rows and reports them.
The CSV follows RFC 4180: a field in double quotes may hold commas, line breaks and doubled
quotes. A row with more fields than the header, or an unclosed quote, rejects the whole file
(400), so a value never lands in another column.
The response carries `result: { successful, failed, created, updated, errors }`.
`GET /api/academy/sync/role-mapping` returns the example mapping (`exampleRoleMapping` in
`services/user-sync.service.ts`) and the academy roles.

## Media helpers

`POST /api/academy/media/youtube-info` with `{ "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }`:

```json
{
  "valid": true,
  "videoId": "dQw4w9WgXcQ",
  "embedUrl": "https://www.youtube.com/embed/dQw4w9WgXcQ",
  "thumbnailUrl": "https://img.youtube.com/vi/dQw4w9WgXcQ/maxresdefault.jpg"
}
```

`POST /api/academy/media/normalize-video` turns YouTube and Vimeo links into embed URLs.
`POST /api/academy/media/validate` checks a file's size and MIME type for its kind (image, video,
document, audio, any) and uploads nothing.
