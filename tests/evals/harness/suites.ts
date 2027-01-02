/**
 * The case files of this repository: `kons/<kon>/evals/<name>.eval.json`
 * ============================================================================
 *
 * The format, and how a case is run and graded, are the core's (`packages/cli/src/evals/suite.ts`): the same
 * code `kitsuden kon eval` uses, so a case means the same here and against an instance.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { parseSuite, type EvalSuite } from "../../../.kitsuden/packages/cli/src/evals/suite";

const KONS = resolve(__dirname, "../../../kons");
export const SUFFIX = ".eval.json";

export interface SuiteFile {
  kon: string;
  file: string;
  suite: EvalSuite;
}

/** Every case file, or only those of the kon folders named in `only` (`kon-crm`). A bad file throws. */
export function suiteFiles(only: string[] = []): SuiteFile[] {
  const out: SuiteFile[] = [];
  for (const kon of readdirSync(KONS).sort()) {
    if (only.length && !only.includes(kon)) continue;
    const dir = join(KONS, kon, "evals");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((f) => f.endsWith(SUFFIX)).sort()) {
      const file = join(dir, name);
      const suite = parseSuite(JSON.parse(readFileSync(file, "utf8")), `kons/${kon}/evals/${name}`, name.slice(0, -SUFFIX.length));
      if (`kon-${suite.kon}` !== kon) throw new Error(`kons/${kon}/evals/${name}: "kon" is "${suite.kon}", but the file is in ${kon}`);
      out.push({ kon, file, suite });
    }
  }
  return out;
}
