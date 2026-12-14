/**
 * Personal paths and their recalibration (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A personal path is one learner's suggested order of a course's EXISTING active modules, with
 * reinforcement steps before the ones they struggle with. It is advice and nothing else:
 *
 *   · It never opens a module (a module the course keeps inactive is never in it), never marks a
 *     topic, module or quiz as done, and the certificate rules never read it: they stay the
 *     course's own. Nothing outside this file and its routes reads `academy_learner_paths`.
 *   · The rules decide it, with no AI: modules the diagnostic placed go to the end as `known`;
 *     a module the diagnostic failed gets reinforcement, `far` when the score was `path_far_gap`
 *     points or more below the passing score, else `close` (a learner who says they are
 *     `advanced` gets only the far ones). The AI may propose another order of the same steps
 *     (routes/ai.ts), only with the learner's consent and within the quotas.
 *   · After each quiz result the rules adjust it (`recalibratePath`): a failure adds or updates
 *     the module's reinforcement; a pass removes it, and a pass `path_ahead_margin` points above
 *     the passing score moves ahead: the next module's `close` reinforcement goes too. Each change
 *     raises the revision and is announced as `academy-lms:path.changed` by the caller.
 */
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";

import {
  courseTable,
  diagnosticAttemptTable,
  learnerPathTable,
  learnerProfileTable,
  moduleTable,
  quizTable,
  type LearnerPath,
  type PathStep,
} from "../academy-lms.schema";
import type { AcademyDb } from "../academy.db";

export interface PathModule {
  moduleId: string;
  title: string;
  quizId: string | null;
  minPassingScore: number | null;
}

export interface PathChange {
  type: "built" | "reset" | "reinforce" | "reinforced" | "ahead";
  moduleId?: string;
  gap?: "close" | "far";
}

/** The course's active modules in its own order, with their active quiz if they have one. */
export async function pathModules(db: AcademyDb, courseId: string): Promise<PathModule[]> {
  const rows = (await db
    .select({
      moduleId: moduleTable.id,
      title: moduleTable.title,
      quizId: quizTable.id,
      quizActive: quizTable.active,
      minPassingScore: quizTable.minPassingScore,
    })
    .from(moduleTable)
    .leftJoin(quizTable, eq(quizTable.moduleId, moduleTable.id))
    .where(and(eq(moduleTable.courseId, courseId), eq(moduleTable.active, true)))
    .orderBy(asc(moduleTable.position), asc(moduleTable.id))) as Array<{
    moduleId: string;
    title: string;
    quizId: string | null;
    quizActive: boolean | null;
    minPassingScore: number | null;
  }>;
  return rows.map((r) => ({
    moduleId: r.moduleId,
    title: r.title,
    quizId: r.quizActive ? r.quizId : null,
    minPassingScore: r.quizActive ? r.minPassingScore : null,
  }));
}

/** Points below the passing score from which a result counts as far. */
export const gapOf = (percent: number, minPassingScore: number, farGap: number): "close" | "far" =>
  minPassingScore - percent >= farGap ? "far" : "close";

/** The rules' path: from the learner's last diagnostic handed in and their profile's level. */
export async function rulesPath(
  db: AcademyDb,
  userId: string,
  course: { id: string; pathFarGap: number }
): Promise<PathStep[]> {
  const modules = await pathModules(db, course.id);
  const [attempt] = (await db
    .select({ results: diagnosticAttemptTable.results })
    .from(diagnosticAttemptTable)
    .where(
      and(
        eq(diagnosticAttemptTable.userId, userId),
        eq(diagnosticAttemptTable.courseId, course.id),
        isNotNull(diagnosticAttemptTable.submittedAt)
      )
    )
    .orderBy(desc(diagnosticAttemptTable.submittedAt))
    .limit(1)) as Array<{ results: Array<{ moduleId: string; percent: number; passed: boolean }> | null }>;
  const results = new Map((attempt?.results ?? []).map((r) => [r.moduleId, r]));
  const [profile] = (await db
    .select({ level: learnerProfileTable.level })
    .from(learnerProfileTable)
    .where(eq(learnerProfileTable.userId, userId))
    .limit(1)) as Array<{ level: string | null }>;

  const todo: PathStep[] = [];
  const known: PathStep[] = [];
  for (const m of modules) {
    const r = results.get(m.moduleId);
    if (r?.passed) {
      known.push({ kind: "module", moduleId: m.moduleId, status: "known", reason: "diagnostic" });
      continue;
    }
    if (r && m.minPassingScore != null) {
      const gap = gapOf(r.percent, m.minPassingScore, course.pathFarGap);
      if (gap === "far" || profile?.level !== "advanced") {
        todo.push({ kind: "reinforce", moduleId: m.moduleId, gap, reason: "diagnostic" });
      }
    }
    todo.push({ kind: "module", moduleId: m.moduleId, status: "todo" });
  }
  return [...todo, ...known];
}

/**
 * Keeps only steps of modules still active in the course, adds the ones the course gained since
 * (todo, at the end of what is left to do), and drops reinforcement of a module no longer there.
 */
export function inStepWith(steps: PathStep[], modules: PathModule[]): PathStep[] {
  const active = new Set(modules.map((m) => m.moduleId));
  const kept = steps.filter((s) => active.has(s.moduleId));
  const present = new Set(kept.filter((s) => s.kind === "module").map((s) => s.moduleId));
  const added = modules
    .filter((m) => !present.has(m.moduleId))
    .map((m): PathStep => ({ kind: "module", moduleId: m.moduleId, status: "todo" }));
  const firstKnown = kept.findIndex((s) => s.kind === "module" && s.status === "known");
  if (firstKnown < 0) return [...kept, ...added];
  return [...kept.slice(0, firstKnown), ...added, ...kept.slice(firstKnown)];
}

/** Writes a path (as its owner), raising the revision. */
export async function savePath(
  db: AcademyDb,
  userId: string,
  courseId: string,
  steps: PathStep[],
  change: PathChange,
  origin: { source: "rules" | "ai"; generated?: unknown } = { source: "rules" }
): Promise<LearnerPath> {
  const lastChange = { ...change, at: new Date().toISOString() };
  const [row] = (await db
    .insert(learnerPathTable)
    .values({
      userId,
      courseId,
      steps,
      source: origin.source,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- GeneratedBy from the AI run
      generated: (origin.generated ?? null) as any,
      lastChange,
    })
    .onConflictDoUpdate({
      target: [learnerPathTable.userId, learnerPathTable.courseId],
      set: {
        steps,
        source: origin.source,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- GeneratedBy from the AI run
        generated: (origin.generated ?? null) as any,
        lastChange,
        revision: sql`${learnerPathTable.revision} + 1`,
        updatedAt: new Date(),
      },
    })
    .returning()) as LearnerPath[];
  return row;
}

/** Serializes the writes on one learner's path until the request transaction ends. */
export const lockPath = (db: AcademyDb, userId: string, courseId: string) =>
  db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`academy:path:${userId}:${courseId}`}))`);

/**
 * Adjusts a learner's personal path after a quiz result, by the course's thresholds. Does nothing
 * without a path (the learner never asked for one, or reset it), with personal paths off, or for a
 * module that is not in it. Returns the change, or null when nothing changed.
 */
export async function recalibratePath(
  db: AcademyDb,
  result: { userId: string; courseId: string; moduleId: string; percent: number; passed: boolean; minPassingScore: number }
): Promise<{ revision: number; change: PathChange } | null> {
  const [course] = (await db
    .select({ personalPaths: courseTable.personalPaths, farGap: courseTable.pathFarGap, aheadMargin: courseTable.pathAheadMargin })
    .from(courseTable)
    .where(eq(courseTable.id, result.courseId))
    .limit(1)) as Array<{ personalPaths: boolean; farGap: number; aheadMargin: number }>;
  if (!course?.personalPaths) return null;
  await lockPath(db, result.userId, result.courseId);
  const [path] = (await db
    .select()
    .from(learnerPathTable)
    .where(and(eq(learnerPathTable.userId, result.userId), eq(learnerPathTable.courseId, result.courseId)))
    .limit(1)) as LearnerPath[];
  if (!path) return null;
  const steps = path.steps.map((s) => ({ ...s }));
  const at = steps.findIndex((s) => s.kind === "module" && s.moduleId === result.moduleId);
  if (at < 0) return null;
  const reinforcement = (moduleId: string) => steps.findIndex((s) => s.kind === "reinforce" && s.moduleId === moduleId);

  let change: PathChange | null = null;
  if (!result.passed) {
    const gap = gapOf(result.percent, result.minPassingScore, course.farGap);
    const r = reinforcement(result.moduleId);
    if (r < 0) {
      steps.splice(at, 0, { kind: "reinforce", moduleId: result.moduleId, gap, reason: "quiz" });
      change = { type: "reinforce", moduleId: result.moduleId, gap };
    } else if (steps[r].gap !== gap) {
      steps[r] = { ...steps[r], gap, reason: "quiz" };
      change = { type: "reinforce", moduleId: result.moduleId, gap };
    }
  } else {
    const r = reinforcement(result.moduleId);
    if (r >= 0) {
      steps.splice(r, 1);
      change = { type: "reinforced", moduleId: result.moduleId };
    }
    if (result.percent >= result.minPassingScore + course.aheadMargin) {
      // Moving ahead: the next module still to do loses a close reinforcement.
      const from = steps.findIndex((s) => s.kind === "module" && s.moduleId === result.moduleId);
      const next = steps.slice(from + 1).find((s) => s.kind === "module" && s.status === "todo");
      const nr = next ? reinforcement(next.moduleId) : -1;
      if (nr >= 0 && steps[nr].gap === "close") {
        steps.splice(nr, 1);
        change = { type: "ahead", moduleId: result.moduleId };
      }
    }
  }
  if (!change) return null;
  const saved = await savePath(db, result.userId, result.courseId, steps, change, {
    source: path.source as "rules" | "ai",
    generated: path.generated,
  });
  return { revision: saved.revision, change };
}
