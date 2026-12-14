/**
 * tallao-stage scenes as topics (kon-academy-lms 1.4.0)
 * ============================================================================
 *
 * A topic of kind `scene` holds a tallao-stage scene (format v1). The player draws it in the
 * browser; its optional `quiz` (questions with the index of the right option) is graded HERE, so a
 * learner never receives the answers: `sceneForLearner` strips them, `gradeScene` checks a reply.
 */

export interface SceneQuizItem {
  question: string;
  options: string[];
  answer: number;
  explain?: string;
  see?: number;
}

const SCENE_MAX_BYTES = 200_000;
const SCENE_REQUIRED = ["version", "size", "duration", "actors", "steps"] as const;
/** Share of the scene's questions to get right for it to count as passed. */
export const SCENE_PASS_PERCENT = 70;

/**
 * The checks the kon can do without the player: the scene's required keys, its size, no address
 * that reaches outside (any `http:` or `https:` link, a `//host` one, `url(`, `javascript:`, an
 * HTML data address: the player would fetch an outside audio file from every learner's browser),
 * its duration, and a quiz the kon can grade. The player checks the whole scene again.
 */
export function sceneProblem(scene: unknown): string | null {
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) return "a scene is a JSON object";
  const s = scene as Record<string, unknown>;
  for (const key of SCENE_REQUIRED) if (!(key in s)) return `the scene has no "${key}"`;
  const json = JSON.stringify(s);
  if (json.length > SCENE_MAX_BYTES) return "the scene is larger than 200 KB";
  if (/url\s*\(|javascript:|data:text\/html|https?:\/\/|"\s*\/\//i.test(json)) {
    return "the scene points outside (an http or https link, //, url(), javascript: or an HTML data address)";
  }
  const d = s.duration;
  if (typeof d !== "number" || !(d > 0 && d <= 3600)) {
    return "the scene's duration must be more than 0 and at most 3600 seconds";
  }
  if (s.quiz !== undefined) {
    if (!Array.isArray(s.quiz) || s.quiz.length > 20) return "the scene's quiz is a list of at most 20 questions";
    for (const [i, q] of (s.quiz as unknown[]).entries()) {
      const item = q as Partial<SceneQuizItem> | null;
      if (
        !item ||
        typeof item.question !== "string" ||
        !Array.isArray(item.options) ||
        item.options.length < 2 ||
        item.options.length > 6 ||
        !item.options.every((o) => typeof o === "string") ||
        !Number.isInteger(item.answer) ||
        (item.answer as number) < 0 ||
        (item.answer as number) >= item.options.length
      ) {
        return `the scene's quiz question ${i + 1} needs "question", 2 to 6 "options" and the index of the right one in "answer"`;
      }
    }
  }
  return null;
}

export const sceneQuizOf = (scene: unknown): SceneQuizItem[] => {
  const quiz = (scene as { quiz?: unknown } | null)?.quiz;
  return Array.isArray(quiz) ? (quiz as SceneQuizItem[]) : [];
};

/** The scene as a learner receives it: its quiz without the answers or their explanations. */
export function sceneForLearner(scene: unknown): unknown {
  if (!scene || typeof scene !== "object") return scene;
  const quiz = sceneQuizOf(scene);
  if (quiz.length === 0) return scene;
  return {
    ...(scene as Record<string, unknown>),
    quiz: quiz.map(({ question, options, see }) => (see === undefined ? { question, options } : { question, options, see })),
  };
}

export interface SceneGrade {
  percent: number;
  passed: boolean;
  questions: Array<{ index: number; correct: boolean; answer: number; explain?: string }>;
}

/** Grades a reply (`answers[i]` = index chosen for question `i`) against the scene's quiz. */
export function gradeScene(scene: unknown, answers: number[]): SceneGrade | { error: string } {
  const quiz = sceneQuizOf(scene);
  if (quiz.length === 0) return { error: "This scene has no questions" };
  if (answers.length !== quiz.length) return { error: `Answer all ${quiz.length} questions, in order` };
  const questions = quiz.map((q, index) => ({
    index,
    correct: answers[index] === q.answer,
    answer: q.answer,
    ...(q.explain ? { explain: q.explain } : {}),
  }));
  const right = questions.filter((q) => q.correct).length;
  const percent = Math.round((right / quiz.length) * 100);
  return { percent, passed: percent >= SCENE_PASS_PERCENT, questions };
}
