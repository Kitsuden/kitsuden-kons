- **Evals any kon can carry.** A kon's cases are data in `kons/<kon>/evals/<name>.eval.json`: a
  request, the calls of a right solution and checks. `tests/evals/` runs them all with no model (the
  solution must pass, an agent that does nothing must fail), and `kitsuden kon eval <kon>` runs them
  in a disposable instance. The ten cases of the CRM agents moved to this format, and three more
  cover its pipeline without SQL. The run against a model, `tests/evals/model.test.ts`, still needs
  an explicit approval. `evals/` is not published with a kon. Needs a core with
  `packages/cli/src/evals`.
