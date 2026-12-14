/**
 * Academy LMS - Schema
 *
 * Models a complete learning management system with:
 * - Courses, modules and topics
 * - Quiz and assessment system
 * - Progress tracking
 * - Assignment groups
 * - Learning Paths
 * - Satisfaction surveys
 */

import { createId } from "@paralleldrive/cuid2";
import {
  pgTable,
  text,
  timestamp,
  decimal,
  integer,
  boolean,
  jsonb,
  pgEnum,
  real,
  date,
  primaryKey,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/** What made an AI row: the core agent identity, the model and the trace of the run. */
export interface GeneratedBy {
  agentId: string;
  provider: string;
  model: string;
  traceId: string;
  at: string;
}

// ============================================
// ENUMS
// ============================================

export const trainingRoleEnum = pgEnum("training_role", [
  "administrator",
  "supervisor",
  "student",
]);

export const courseTypeEnum = pgEnum("course_type", [
  "ONBOARDING",
  "MANAGEMENT",
  "TECHNICAL",
  "TOOLS",
  "DEVELOPMENT",
]);

export const assignmentMethodEnum = pgEnum("assignment_method", ["manual", "group", "automatic"]);

export const departmentEnum = pgEnum("department", [
  "ACCOUNTING",
  "FINANCE",
  "EXECUTIVE",
  "LEGAL",
  "BUSINESS",
  "OPERATIONS",
  "HUMAN_RESOURCES",
  "TECHNOLOGY",
  "OTHER",
]);

export const jobTitleEnum = pgEnum("job_title", [
  "Assistant",
  "Analyst",
  "Professional",
  "Coordinator",
  "Supervisor",
  "Head",
  "Manager",
]);

export const placeEnum = pgEnum("place", ["OFFICE", "HOME", "TRANSIT"]);

export const surveyRoleEnum = pgEnum("survey_role", [
  "Participant",
  "Speaker",
  "Organizer",
  "Other",
]);

// ============================================
// MAIN TABLES
// ============================================

/**
 * User profile specific to the training system
 * Extends the base Kitsuden user with specific roles
 */
export const userProfileTable = pgTable("training_user_profiles", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull().unique(), // Reference to kitsuden-core-users
  trainingRole: trainingRoleEnum("training_role").notNull().default("student"),
  active: boolean("active").notNull().default(true),
  roleAssignedAt: timestamp("role_assigned_at").defaultNow(),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Courses available in the system
 */
export const courseTable = pgTable("courses", {
  id: text("id").primaryKey().$defaultFn(createId),
  title: text("title").notNull(),
  description: text("description").notNull(),
  startDate: timestamp("start_date"),
  endDate: timestamp("end_date"),
  durationHours: decimal("duration_hours", { precision: 5, scale: 1 }),
  mediaId: text("media_id"), // Reference to kon-media (for the course cover)
  coverColor: text("cover_color").notNull().default("#009c3c"),
  courseType: courseTypeEnum("course_type"),
  active: boolean("active").notNull().default(true),
  /** `draft` (no learner sees it) or `published` (migration 0010). */
  status: text("status").notNull().default("draft"),
  /** The last published version (0: published before versions existed). */
  version: integer("version").notNull().default(0),
  publishedAt: timestamp("published_at"),
  /** Days a certificate of this course is valid; null: it does not expire. */
  certificateValidityDays: integer("certificate_validity_days"),
  /** Passing a module's quiz first completes the module's topics (placement). */
  allowPlacement: boolean("allow_placement").notNull().default(false),
  /** 'person' or 'ai' (migration 0011); `generated`: agent, model and trace of an AI row. */
  origin: text("origin").notNull().default("person"),
  generated: jsonb("generated").$type<GeneratedBy>(),
  /** Language of the course (BCP 47), when known; a translation points to its original. */
  language: text("language"),
  translatedFrom: text("translated_from"),
  /** 'assigned' (as before) or 'open': anyone signed in may enrol (migration 0012). */
  enrollment: text("enrollment").notNull().default("assigned"),
  /** An entry exam from the module quizzes' questions (migration 0016): on, attempts, questions per module. */
  diagnosticEnabled: boolean("diagnostic_enabled").notNull().default(false),
  diagnosticAttempts: integer("diagnostic_attempts").notNull().default(1),
  diagnosticQuestions: integer("diagnostic_questions").notNull().default(3),
  /** Personal paths (migration 0020): on by default; points below the passing score that count as far, above it to move ahead. */
  personalPaths: boolean("personal_paths").notNull().default(true),
  pathFarGap: integer("path_far_gap").notNull().default(20),
  pathAheadMargin: integer("path_ahead_margin").notNull().default(20),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Assignment groups to organize students
 */
export const assignmentGroupTable = pgTable("assignment_groups", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull(),
  supervisorPrincipalId: text("supervisor_principal_id"), // Reference to userProfileTable
  description: text("description"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Many-to-many relation: Groups - Users
 */
export const groupUserTable = pgTable("group_users", {
  id: text("id").primaryKey().$defaultFn(createId),
  groupId: text("group_id")
    .notNull()
    .references(() => assignmentGroupTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  assignedAt: timestamp("assigned_at").defaultNow(),
});

/**
 * Many-to-many relation: Groups - Additional supervisors
 */
export const groupSupervisorTable = pgTable("group_supervisors", {
  id: text("id").primaryKey().$defaultFn(createId),
  groupId: text("group_id")
    .notNull()
    .references(() => assignmentGroupTable.id, { onDelete: "cascade" }),
  supervisorId: text("supervisor_id").notNull(), // Reference to userProfileTable
  assignedAt: timestamp("assigned_at").defaultNow(),
});

/**
 * Modules within a course
 */
export const moduleTable = pgTable("course_modules", {
  id: text("id").primaryKey().$defaultFn(createId),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description"),
  /** 'person' or 'ai' (migration 0011); `generated`: agent, model and trace of an AI row. */
  origin: text("origin").notNull().default("person"),
  generated: jsonb("generated").$type<GeneratedBy>(),
  position: integer("position").notNull().default(1),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Topics within a module
 */
export const topicTable = pgTable("topics", {
  id: text("id").primaryKey().$defaultFn(createId),
  moduleId: text("module_id")
    .notNull()
    .references(() => moduleTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  content: text("content").notNull(),
  position: integer("position").notNull().default(1),
  // Multimedia
  videoLocal: text("video_local"), // Reference to kon-media
  videoYoutube: text("video_youtube"), // YouTube embed URL
  externalVideo: text("external_video"), // iframe or external link
  imageId: text("image_id"), // Reference to kon-media
  documentId: text("document_id"), // Reference to kon-media
  /** 'person' or 'ai' (migration 0011); `generated`: agent, model and trace of an AI row. */
  origin: text("origin").notNull().default("person"),
  generated: jsonb("generated").$type<GeneratedBy>(),
  /** 'text' (the `content`) or 'scene': a tallao-stage scene in `scene` (migration 0011). */
  kind: text("kind").notNull().default("text"),
  scene: jsonb("scene"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Additional files attached to topics
 */
export const additionalFileTable = pgTable("additional_files", {
  id: text("id").primaryKey().$defaultFn(createId),
  topicId: text("topic_id")
    .notNull()
    .references(() => topicTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  file: text("file").notNull(), // Reference to kon-media
  position: integer("position").notNull().default(1),
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================
// QUIZ SYSTEM
// ============================================

/**
 * Quiz associated with a module
 */
export const quizTable = pgTable("quizzes", {
  id: text("id").primaryKey().$defaultFn(createId),
  moduleId: text("module_id")
    .notNull()
    .unique()
    .references(() => moduleTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  instructions: text("instructions"),
  mediaId: text("media_id"), // Reference to kon-media (for the quiz cover)
  minPassingScore: integer("min_passing_score").notNull().default(70), // Percentage
  timeLimitMinutes: integer("time_limit_minutes"), // Optional
  /** Attempts allowed in every window of `attemptWindowMinutes` (migration 0010). */
  attemptsPerWindow: integer("attempts_per_window").notNull().default(3),
  attemptWindowMinutes: integer("attempt_window_minutes").notNull().default(60),
  /** 'person' or 'ai' (migration 0011); `generated`: agent, model and trace of an AI row. */
  origin: text("origin").notNull().default("person"),
  generated: jsonb("generated").$type<GeneratedBy>(),
  /** `questions`: right or wrong per question, with its explanation. `score`: the score only. */
  feedbackMode: text("feedback_mode").notNull().default("questions"),
  shuffleOptions: boolean("shuffle_options").notNull().default(true),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Questions of a quiz
 */
export const questionTable = pgTable("questions", {
  id: text("id").primaryKey().$defaultFn(createId),
  quizId: text("quiz_id")
    .notNull()
    .references(() => quizTable.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  score: integer("score").notNull().default(10),
  position: integer("position").notNull().default(1),
  fileId: text("file_id"), // Reference to kon-media (image/audio)
  /** Why the right answer is right (migration 0010). */
  explanation: text("explanation"),
  /** 'person' or 'ai' (migration 0011); `generated`: agent, model and trace of an AI row. */
  origin: text("origin").notNull().default("person"),
  generated: jsonb("generated").$type<GeneratedBy>(),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * Answer options for questions
 */
export const optionTable = pgTable("question_options", {
  id: text("id").primaryKey().$defaultFn(createId),
  questionId: text("question_id")
    .notNull()
    .references(() => questionTable.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  isCorrect: boolean("is_correct").notNull().default(false),
  position: integer("position").notNull().default(1),
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================
// PROGRESS TRACKING
// ============================================

/**
 * A user's progress in a course
 */
export const courseProgressTable = pgTable("course_progress", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  completed: boolean("completed").notNull().default(false),
  completedAt: timestamp("completed_at"),
  surveyCompleted: boolean("survey_completed").notNull().default(false),
  certificateDownloaded: boolean("certificate_downloaded").notNull().default(false),
  certificateDownloadedAt: timestamp("certificate_downloaded_at"),
  progressPercent: integer("progress_percent").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Relation: Modules completed by user in a course
 */
export const moduleProgressTable = pgTable("module_progress", {
  id: text("id").primaryKey().$defaultFn(createId),
  courseProgressId: text("course_progress_id")
    .notNull()
    .references(() => courseProgressTable.id, { onDelete: "cascade" }),
  moduleId: text("module_id")
    .notNull()
    .references(() => moduleTable.id, { onDelete: "cascade" }),
  completedAt: timestamp("completed_at").defaultNow(),
});

/**
 * A user's progress in a specific topic
 */
export const topicProgressTable = pgTable("topic_progress", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  topicId: text("topic_id")
    .notNull()
    .references(() => topicTable.id, { onDelete: "cascade" }),
  completed: boolean("completed").notNull().default(false),
  completedAt: timestamp("completed_at"),
  /** Completed by passing the module's quiz first, not by reading it (migration 0010). */
  viaPlacement: boolean("via_placement").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Users' answers to quiz questions
 */
export const userAnswerTable = pgTable("user_answers", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  questionId: text("question_id")
    .notNull()
    .references(() => questionTable.id, { onDelete: "cascade" }),
  selectedOptionId: text("selected_option_id")
    .notNull()
    .references(() => optionTable.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * Final quiz results per user
 */
export const quizResultTable = pgTable("quiz_results", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  quizId: text("quiz_id")
    .notNull()
    .references(() => quizTable.id, { onDelete: "cascade" }),
  score: integer("score").notNull(),
  scorePercent: integer("score_percent").notNull(),
  passed: boolean("passed").notNull().default(false),
  answersJson: jsonb("answers_json"), // { questionId: optionId, ... }
  takenAt: timestamp("taken_at").defaultNow(),
  timeSpentSeconds: integer("time_spent_seconds"),
  /** Set aside by a recertification: no longer passed, no longer an attempt (migration 0010). */
  supersededAt: timestamp("superseded_at"),
});

// ============================================
// LEARNING PATHS
// ============================================

/**
 * Learning Paths - Predefined learning routes
 * They group multiple courses into an ordered sequence
 */
export const learningPathTable = pgTable("learning_paths", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull(),
  description: text("description"),
  category: text("category"), // e.g. "Onboarding", "Development", "Technical"
  estimatedHours: decimal("estimated_hours", { precision: 6, scale: 1 }),
  mediaId: text("media_id"), // Reference to kon-media (for the learning path image)
  active: boolean("active").notNull().default(true),
  requiresSequentialApproval: boolean("requires_sequential_approval").notNull().default(false), // true = must complete course N to access N+1
  createdById: text("created_by_id"), // User who created the path
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Relation: Courses within a Learning Path
 * Defines the sequential order of the courses
 */
export const learningPathCourseTable = pgTable("learning_path_courses", {
  id: text("id").primaryKey().$defaultFn(createId),
  learningPathId: text("learning_path_id")
    .notNull()
    .references(() => learningPathTable.id, { onDelete: "cascade" }),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(1),
  required: boolean("required").notNull().default(true), // true = must be completed to finish the path
  estimatedDays: integer("estimated_days"), // Suggested days to complete
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * A user's progress in a whole Learning Path
 */
export const learningPathProgressTable = pgTable("learning_path_progress", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  learningPathId: text("learning_path_id")
    .notNull()
    .references(() => learningPathTable.id, { onDelete: "cascade" }),
  completionPercent: integer("completion_percent").notNull().default(0),
  completedCourses: integer("completed_courses").notNull().default(0),
  totalCourses: integer("total_courses").notNull().default(0),
  completed: boolean("completed").notNull().default(false),
  completedAt: timestamp("completed_at"),
  startDate: timestamp("start_date").defaultNow(),
  dueDate: timestamp("due_date"), // Deadline to complete the whole path
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/**
 * Learning Path assignments
 * Records who assigned the whole path
 */
export const learningPathAssignmentTable = pgTable("learning_path_assignments", {
  id: text("id").primaryKey().$defaultFn(createId),
  learningPathId: text("learning_path_id")
    .notNull()
    .references(() => learningPathTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  assignedById: text("assigned_by_id"), // Who made the assignment
  dueDate: timestamp("due_date"), // Custom deadline
  priority: text("priority").default("normal"), // low, normal, high, urgent
  notes: text("notes"),
  date: timestamp("date").defaultNow(),
});

// ============================================
// ASSIGNMENTS
// ============================================

/**
 * History of course assignments to users/groups
 */
export const assignmentTable = pgTable("assignments", {
  id: text("id").primaryKey().$defaultFn(createId),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  userId: text("user_id"), // Reference to kitsuden-core-users (nullable if it is a group assignment)
  groupId: text("group_id").references(() => assignmentGroupTable.id, { onDelete: "cascade" }),
  method: assignmentMethodEnum("method").notNull().default("manual"),
  assignedById: text("assigned_by_id"), // Reference to kitsuden-core-users
  date: timestamp("date").defaultNow(),
  notes: text("notes"),
  /** Made by the learner enrolling in an open course: only these can be undone by them. */
  selfEnrolled: boolean("self_enrolled").notNull().default(false),
});

// ============================================
// FEEDBACK AND SURVEYS
// ============================================

/**
 * User feedback about topics
 */
export const feedbackTable = pgTable("feedback", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  topicId: text("topic_id")
    .notNull()
    .references(() => topicTable.id, { onDelete: "cascade" }),
  rating: integer("rating").notNull(), // 1-5 stars
  comment: text("comment"),
  createdAt: timestamp("created_at").defaultNow(),
});

/**
 * Post-course satisfaction surveys
 */
export const satisfactionSurveyTable = pgTable("satisfaction_surveys", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id"), // Reference to kitsuden-core-users
  courseId: text("course_id").references(() => courseTable.id, { onDelete: "set null" }),

  // Demographic information
  department: departmentEnum("department").notNull(),
  jobTitle: jobTitleEnum("job_title").notNull(),

  // Course evaluation
  presenter: integer("presenter").notNull(), // 1-5
  usefulness: boolean("usefulness").notNull(), // true = yes, false = no
  satisfaction: integer("satisfaction").notNull(), // 1-5
  learned: text("learned").notNull(), // Max 300 chars
  place: placeEnum("place").notNull(),
  role: surveyRoleEnum("role").notNull(),
  recommendation: text("recommendation"), // Max 200 chars
  courseComments: text("course_comments").notNull(), // Max 500 chars

  date: timestamp("date").defaultNow(),
});

// ============================================
// CERTIFICATES
// ============================================

/**
 * Certificates generated for users
 */
export const certificateTable = pgTable("certificates", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(), // Reference to kitsuden-core-users
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  code: text("code").notNull().unique(), // Unique verification code
  file: text("file"), // Reference to kon-media (generated PDF)
  generatedAt: timestamp("generated_at").defaultNow(),
  downloadedAt: timestamp("downloaded_at"),
  dataJson: jsonb("data_json"), // { userName, courseName, completedAt, etc. }
  /** `valid`, `revoked` or `expired` (migration 0010). Past `expiresAt` it is expired too. */
  status: text("status").notNull().default("valid"),
  issuedAt: timestamp("issued_at"),
  expiresAt: timestamp("expires_at"),
  revokedAt: timestamp("revoked_at"),
  revokedReason: text("revoked_reason"),
  revokedBy: text("revoked_by"),
  /** SHA-256 of the certified facts (services/credential.ts), hex. */
  contentHash: text("content_hash"),
  /** The course version the learner was certified on (course_versions). */
  courseVersion: integer("course_version"),
  /** Codes replaced by a recertification: they verify as no longer valid. */
  previousCodes: text("previous_codes").array().notNull().default([]),
});

// ============================================
// NOTIFICATIONS AND ACTIVITY
// ============================================

/**
 * System activity log
 */
export const activityLogTable = pgTable("academy_activity_log", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id"), // Reference to kitsuden-core-users
  type: text("type").notNull(), // course_completed, quiz_passed, certificate_downloaded, etc.
  entityType: text("entity_type"), // course, module, topic, quiz, etc.
  entityId: text("entity_id"),
  description: text("description").notNull(),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================
// INFERRED TYPES
// ============================================

export type UserProfile = typeof userProfileTable.$inferSelect;
export type Course = typeof courseTable.$inferSelect;
export type AssignmentGroup = typeof assignmentGroupTable.$inferSelect;
export type GroupUser = typeof groupUserTable.$inferSelect;
export type GroupSupervisor = typeof groupSupervisorTable.$inferSelect;
export type Module = typeof moduleTable.$inferSelect;
export type Topic = typeof topicTable.$inferSelect;
export type AdditionalFile = typeof additionalFileTable.$inferSelect;
export type Quiz = typeof quizTable.$inferSelect;
export type Question = typeof questionTable.$inferSelect;
export type Option = typeof optionTable.$inferSelect;
export type CourseProgress = typeof courseProgressTable.$inferSelect;
export type ModuleProgress = typeof moduleProgressTable.$inferSelect;
export type TopicProgress = typeof topicProgressTable.$inferSelect;
export type UserAnswer = typeof userAnswerTable.$inferSelect;
export type QuizResult = typeof quizResultTable.$inferSelect;
export type Assignment = typeof assignmentTable.$inferSelect;
export type Feedback = typeof feedbackTable.$inferSelect;
export type SatisfactionSurvey = typeof satisfactionSurveyTable.$inferSelect;
export type Certificate = typeof certificateTable.$inferSelect;
export type ActivityLog = typeof activityLogTable.$inferSelect;
export type LearningPath = typeof learningPathTable.$inferSelect;
export type LearningPathCourse = typeof learningPathCourseTable.$inferSelect;
export type LearningPathProgress = typeof learningPathProgressTable.$inferSelect;
export type LearningPathAssignment = typeof learningPathAssignmentTable.$inferSelect;

// Enum types
export type TrainingRole = (typeof trainingRoleEnum.enumValues)[number];
export type CourseType = (typeof courseTypeEnum.enumValues)[number];
export type AssignmentMethod = (typeof assignmentMethodEnum.enumValues)[number];
export type Department = (typeof departmentEnum.enumValues)[number];
export type JobTitle = (typeof jobTitleEnum.enumValues)[number];
export type Place = (typeof placeEnum.enumValues)[number];
export type SurveyRole = (typeof surveyRoleEnum.enumValues)[number];

// ============================================
// LEARNING (migration 0010)
// ============================================

/** A published course, frozen: what a certificate of that version certified. */
export const courseVersionTable = pgTable("course_versions", {
  id: text("id").primaryKey().$defaultFn(createId),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  contentHash: text("content_hash").notNull(),
  publishedBy: text("published_by"),
  publishedAt: timestamp("published_at").defaultNow(),
});

/** The key that signs credentials; the private half sealed by ctx.secrets. */
export const issuerKeyTable = pgTable("academy_issuer_keys", {
  id: text("id").primaryKey().$defaultFn(createId),
  publicKeyMultibase: text("public_key_multibase").notNull(),
  privateKey: jsonb("private_key").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

/** A learner's spaced-review state of one question (SM-2). */
export const flashcardReviewTable = pgTable("flashcard_reviews", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(),
  questionId: text("question_id")
    .notNull()
    .references(() => questionTable.id, { onDelete: "cascade" }),
  easeFactor: real("ease_factor").notNull().default(2.5),
  intervalDays: integer("interval_days").notNull().default(0),
  repetitions: integer("repetitions").notNull().default(0),
  dueAt: timestamp("due_at").notNull().defaultNow(),
  lastQuality: integer("last_quality"),
  lastReviewedAt: timestamp("last_reviewed_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

/** A day on which the learner reviewed at least one card: the streak. */
export const reviewDayTable = pgTable(
  "review_days",
  {
    userId: text("user_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    reviews: integer("reviews").notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })]
);

/** A criterion of a rubric: what is looked at and how many points it is worth. */
export interface RubricCriterion {
  id: string;
  title: string;
  description?: string;
  maxPoints: number;
}

/** An open-answer task of a module, graded by a person against a rubric. */
export const openTaskTable = pgTable("open_tasks", {
  id: text("id").primaryKey().$defaultFn(createId),
  moduleId: text("module_id")
    .notNull()
    .references(() => moduleTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  prompt: text("prompt").notNull(),
  rubric: jsonb("rubric").$type<RubricCriterion[]>().notNull(),
  minPassingScore: integer("min_passing_score").notNull().default(70),
  position: integer("position").notNull().default(1),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** A learner's answer to a task; a grade only a person (not an agent) makes final. */
export const taskSubmissionTable = pgTable("task_submissions", {
  id: text("id").primaryKey().$defaultFn(createId),
  taskId: text("task_id")
    .notNull()
    .references(() => openTaskTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  answer: text("answer").notNull(),
  /** `submitted` or `graded`. */
  status: text("status").notNull().default("submitted"),
  score: integer("score"),
  passed: boolean("passed"),
  criteriaScores: jsonb("criteria_scores").$type<Record<string, number>>(),
  feedback: text("feedback"),
  gradedBy: text("graded_by"),
  gradedAt: timestamp("graded_at"),
  proposedScores: jsonb("proposed_scores").$type<Record<string, number>>(),
  proposedFeedback: text("proposed_feedback"),
  proposedBy: text("proposed_by"),
  proposedAt: timestamp("proposed_at"),
  /** Who made the proposal: 'person' or 'ai' (the academy's AI), and how (migration 0011). */
  proposedOrigin: text("proposed_origin"),
  proposedGenerated: jsonb("proposed_generated").$type<GeneratedBy>(),
  submittedAt: timestamp("submitted_at").defaultNow(),
});

/** A learner asking a person to review a grade: a task submission or a quiz result. */
export const gradeAppealTable = pgTable("grade_appeals", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(),
  submissionId: text("submission_id").references(() => taskSubmissionTable.id, {
    onDelete: "cascade",
  }),
  quizResultId: text("quiz_result_id").references(() => quizResultTable.id, {
    onDelete: "cascade",
  }),
  reason: text("reason").notNull(),
  /** `open`, `accepted` or `rejected`. */
  status: text("status").notNull().default("open"),
  resolution: text("resolution"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export type CourseVersion = typeof courseVersionTable.$inferSelect;
export type FlashcardReview = typeof flashcardReviewTable.$inferSelect;
export type OpenTask = typeof openTaskTable.$inferSelect;
export type TaskSubmission = typeof taskSubmissionTable.$inferSelect;
export type GradeAppeal = typeof gradeAppealTable.$inferSelect;

// ── Generate with AI (migration 0011) ─────────────────────────────────────────

/** A course's cards and glossary terms: drafts until a manager publishes them. */
export const courseCardTable = pgTable("course_cards", {
  id: text("id").primaryKey().$defaultFn(createId),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  /** 'card' (question and answer) or 'term' (term and definition). */
  kind: text("kind").notNull().default("card"),
  front: text("front").notNull(),
  back: text("back").notNull(),
  /** 'draft' or 'published': learners see published ones only. */
  status: text("status").notNull().default("draft"),
  position: integer("position").notNull().default(1),
  origin: text("origin").notNull().default("person"),
  generated: jsonb("generated").$type<GeneratedBy>(),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** The academy's AI settings: one row, id 'academy'. */
export const aiSettingsTable = pgTable("academy_ai_settings", {
  id: text("id").primaryKey().default("academy"),
  authorAgentId: text("author_agent_id"),
  tutorAgentId: text("tutor_agent_id"),
  learnerFeatures: boolean("learner_features").notNull().default(false),
  learnerDailyLimit: integer("learner_daily_limit").notNull().default(20),
  academyDailyLimit: integer("academy_daily_limit").notNull().default(500),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** A learner's consent to send what they did in the academy to the model. */
export const aiConsentTable = pgTable("ai_consents", {
  userId: text("user_id").primaryKey(),
  granted: boolean("granted").notNull(),
  grantedAt: timestamp("granted_at"),
  withdrawnAt: timestamp("withdrawn_at"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Model calls per day: per learner, and '*academy*' for the whole academy. */
export const aiUsageTable = pgTable(
  "ai_usage",
  {
    day: date("day").notNull(),
    subject: text("subject").notNull(),
    uses: integer("uses").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.subject] })]
);

/** What the AI made for one learner: tutor answers, practice, explanations. Never graded. */
export const aiLearnerItemTable = pgTable("ai_learner_items", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(),
  courseId: text("course_id").references(() => courseTable.id, { onDelete: "cascade" }),
  /** 'tutor', 'practice' or 'explanation'. */
  kind: text("kind").notNull(),
  sourceId: text("source_id"),
  content: jsonb("content").notNull(),
  generated: jsonb("generated").$type<GeneratedBy>(),
  createdAt: timestamp("created_at").defaultNow(),
});

export type CourseCard = typeof courseCardTable.$inferSelect;
export type AiSettings = typeof aiSettingsTable.$inferSelect;
export type AiLearnerItem = typeof aiLearnerItemTable.$inferSelect;

/** A learner's replies to the quiz of a scene topic (migration 0012). */
export const sceneResultTable = pgTable("scene_results", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(),
  topicId: text("topic_id")
    .notNull()
    .references(() => topicTable.id, { onDelete: "cascade" }),
  scorePercent: integer("score_percent").notNull(),
  passed: boolean("passed").notNull(),
  answers: jsonb("answers").notNull(),
  takenAt: timestamp("taken_at").defaultNow(),
});

/**
 * A question about a topic (`parentId` null) or an answer to one (1.4.0). Learners of the course
 * read and write them; the academy's team moderates. `authorName` is a copy from the session.
 */
export const topicPostTable = pgTable("topic_posts", {
  id: text("id").primaryKey().$defaultFn(createId),
  /** The topic it is about; null for a question about the whole course (migration 0018). */
  topicId: text("topic_id").references(() => topicTable.id, { onDelete: "cascade" }),
  /** The course of a course question and of its answers (migration 0018). */
  courseId: text("course_id").references(() => courseTable.id, { onDelete: "cascade" }),
  categoryId: text("category_id").references((): AnyPgColumn => forumCategoryTable.id, { onDelete: "set null" }),
  parentId: text("parent_id").references((): AnyPgColumn => topicPostTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  authorName: text("author_name"),
  byTeam: boolean("by_team").notNull().default(false),
  body: text("body").notNull(),
  status: text("status").notNull().default("visible"),
  accepted: boolean("accepted").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Questions on or off (on) and the ranking on or off (OFF): one row, `id = 'academy'` (1.4.0). */
export const communitySettingsTable = pgTable("academy_community_settings", {
  id: text("id").primaryKey().default("academy"),
  questionsEnabled: boolean("questions_enabled").notNull().default(true),
  rankingEnabled: boolean("ranking_enabled").notNull().default(false),
  /** Levels from community points: off by default; null tiers: `DEFAULT_TIERS` (migration 0015). */
  levelsEnabled: boolean("levels_enabled").notNull().default(false),
  levelTiers: jsonb("level_tiers").$type<Array<{ name: string; minPoints: number }> | null>(),
  /** 1-vs-1 challenges: off by default, a daily limit, questions and hours (migration 0019). */
  challengesEnabled: boolean("challenges_enabled").notNull().default(false),
  challengesPerDay: integer("challenges_per_day").notNull().default(5),
  challengeQuestions: integer("challenge_questions").notNull().default(5),
  challengeHours: integer("challenge_hours").notNull().default(48),
  /** The break notice (migration 0020): on by default, and its time thresholds. */
  wellbeingEnabled: boolean("wellbeing_enabled").notNull().default(true),
  sessionMinutes: integer("session_minutes").notNull().default(120),
  breakMinutes: integer("break_minutes").notNull().default(15),
  lateStartHour: integer("late_start_hour").notNull().default(23),
  lateEndHour: integer("late_end_hour").notNull().default(5),
  failedAttempts: integer("failed_attempts").notNull().default(5),
  failedWindowMinutes: integer("failed_window_minutes").notNull().default(30),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Who chose to appear in the ranking, and under which name (1.4.0). */
export const rankingEntryTable = pgTable("ranking_entries", {
  userId: text("user_id").primaryKey(),
  displayName: text("display_name").notNull(),
  joinedAt: timestamp("joined_at").defaultNow(),
});

export type TopicPost = typeof topicPostTable.$inferSelect;

/**
 * Badges (1.4.0, migration 0014). The catalog is public; a badge's `rule` names an academy event
 * that earns it (`services/badges.ts`). Awards are personal: the owner reads their own.
 */
export const badgeTable = pgTable("academy_badges", {
  id: text("id").primaryKey().$defaultFn(createId),
  key: text("key").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  image: text("image"),
  color: text("color"),
  rule: jsonb("rule").$type<{ event: string; match?: Record<string, string>; subject?: string } | null>(),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const badgeAwardTable = pgTable("academy_badge_awards", {
  id: text("id").primaryKey().$defaultFn(createId),
  badgeId: text("badge_id")
    .notNull()
    .references(() => badgeTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  subject: text("subject").notNull().default(""),
  source: text("source").notNull(),
  event: text("event"),
  reason: text("reason"),
  awardedBy: text("awarded_by"),
  awardedAt: timestamp("awarded_at").defaultNow(),
});

export type Badge = typeof badgeTable.$inferSelect;
export type BadgeAward = typeof badgeAwardTable.$inferSelect;

// ============================================
// 1.4.0 (continued): levels, diagnostic, learner profile, forum, challenges
// ============================================

/** The last level announced to a learner (migration 0015), so `level.reached` is said once. */
export const learnerLevelTable = pgTable("academy_learner_levels", {
  userId: text("user_id").primaryKey(),
  level: integer("level").notNull(),
  points: integer("points").notNull(),
  reachedAt: timestamp("reached_at").defaultNow(),
});

/** A learner's entry exam of a course (migration 0016). The questions served, the result per module. */
export const diagnosticAttemptTable = pgTable("academy_diagnostic_attempts", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull(),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  questionIds: jsonb("question_ids").$type<string[]>().notNull(),
  startedAt: timestamp("started_at").defaultNow(),
  submittedAt: timestamp("submitted_at"),
  results: jsonb("results").$type<Array<{ moduleId: string; percent: number; passed: boolean }> | null>(),
  placedModules: integer("placed_modules").notNull().default(0),
});

/** What a learner says about how they learn (migration 0017). Personal; the AI reads it only with consent. */
export const learnerProfileTable = pgTable("academy_learner_profiles", {
  userId: text("user_id").primaryKey(),
  goal: text("goal"),
  level: text("level"),
  language: text("language"),
  hoursPerWeek: integer("hours_per_week"),
  explanationStyle: text("explanation_style"),
  useForAi: boolean("use_for_ai").notNull().default(true),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Forum categories the academy's administrators keep (migration 0018). */
export const forumCategoryTable = pgTable("academy_forum_categories", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  position: integer("position").notNull().default(1),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** Who plays challenges, under which name (migration 0019). Nobody is challenged without joining. */
export const challengePlayerTable = pgTable("academy_challenge_players", {
  id: text("id").primaryKey().$defaultFn(createId),
  userId: text("user_id").notNull().unique(),
  displayName: text("display_name").notNull(),
  joinedAt: timestamp("joined_at").defaultNow(),
});

/** A 1-vs-1 challenge on a course's questions, turn-based (migration 0019). */
export const challengeTable = pgTable("academy_challenges", {
  id: text("id").primaryKey().$defaultFn(createId),
  courseId: text("course_id")
    .notNull()
    .references(() => courseTable.id, { onDelete: "cascade" }),
  challengerId: text("challenger_id").notNull(),
  opponentId: text("opponent_id").notNull(),
  /** pending, declined, active, finished, expired or cancelled. */
  status: text("status").notNull().default("pending"),
  questionIds: jsonb("question_ids").$type<string[]>().notNull(),
  maxScore: integer("max_score").notNull(),
  deadline: timestamp("deadline").notNull(),
  challengerScore: integer("challenger_score"),
  opponentScore: integer("opponent_score"),
  /** Null when it ended in a tie or did not end. */
  winnerId: text("winner_id"),
  createdAt: timestamp("created_at").defaultNow(),
  acceptedAt: timestamp("accepted_at"),
  finishedAt: timestamp("finished_at"),
});

/** One participant's answers to a challenge: theirs only, never sent back (migration 0019). */
export const challengeAnswerTable = pgTable("academy_challenge_answers", {
  id: text("id").primaryKey().$defaultFn(createId),
  challengeId: text("challenge_id")
    .notNull()
    .references(() => challengeTable.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull(),
  answers: jsonb("answers").$type<Record<string, string>>().notNull(),
  score: integer("score").notNull(),
  answeredAt: timestamp("answered_at").defaultNow(),
});

/** A participant reports a challenge (its opponent's name, behaviour) to the academy's team. */
export const challengeReportTable = pgTable("academy_challenge_reports", {
  id: text("id").primaryKey().$defaultFn(createId),
  challengeId: text("challenge_id")
    .notNull()
    .references(() => challengeTable.id, { onDelete: "cascade" }),
  reporterId: text("reporter_id").notNull(),
  reportedId: text("reported_id").notNull(),
  reason: text("reason").notNull(),
  /** open, dismissed, cancelled (the challenge) or removed (the reported player). */
  status: text("status").notNull().default("open"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export type DiagnosticAttempt = typeof diagnosticAttemptTable.$inferSelect;
export type LearnerProfile = typeof learnerProfileTable.$inferSelect;
export type ForumCategory = typeof forumCategoryTable.$inferSelect;
export type Challenge = typeof challengeTable.$inferSelect;

/**
 * A step of a personal path: a module of the course, or reinforcement before one. `status` of a
 * module: `todo`, or `known` when the diagnostic placed it. Advisory: nothing reads it for access.
 */
export interface PathStep {
  kind: "module" | "reinforce";
  moduleId: string;
  status?: "todo" | "known";
  /** Reinforcement: how far below the passing score the last result was. */
  gap?: "close" | "far";
  /** Why the step is there: 'diagnostic', 'quiz', 'ai'. */
  reason?: string;
  /** Reinforcement suggested by the AI (with consent): at most 500 characters. */
  note?: string | null;
}

/** One learner's suggested order of a course's modules (migration 0020). Their own. */
export const learnerPathTable = pgTable(
  "academy_learner_paths",
  {
    userId: text("user_id").notNull(),
    courseId: text("course_id")
      .notNull()
      .references(() => courseTable.id, { onDelete: "cascade" }),
    steps: jsonb("steps").$type<PathStep[]>().notNull(),
    source: text("source").notNull().default("rules"),
    generated: jsonb("generated").$type<GeneratedBy | null>(),
    revision: integer("revision").notNull().default(1),
    lastChange: jsonb("last_change").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.courseId] })]
);

/** A learner's break-notice choices and study clock (migration 0020). Their own. */
export const learnerWellbeingTable = pgTable("academy_learner_wellbeing", {
  userId: text("user_id").primaryKey(),
  notices: boolean("notices").notNull().default(true),
  shareWithTeam: boolean("share_with_team").notNull().default(false),
  timeZone: text("time_zone"),
  sessionStartedAt: timestamp("session_started_at"),
  lastActivityAt: timestamp("last_activity_at"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

/** The last break notice, kept only while the learner shares it with the team (migration 0020). */
export const wellbeingNoticeTable = pgTable("academy_wellbeing_notices", {
  userId: text("user_id").primaryKey(),
  signals: jsonb("signals").$type<Array<Record<string, unknown>>>().notNull(),
  noticedAt: timestamp("noticed_at").notNull().defaultNow(),
});

export type LearnerPath = typeof learnerPathTable.$inferSelect;
