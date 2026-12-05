# kon-formulas

A safe formula engine for game tools. Site staff store "formula systems" (how a game computes
damage, defense and other derived stats); calculators, builders and agents read them and evaluate
them with their own inputs.

| Maturity | Category | Version | Mounted at | Requires |
| --- | --- | --- | --- | --- |
| beta | gaming | 1.1.0 | `/api/formulas` | — (core: `auth`) |

## Install

```bash
kitsuden kon add formulas --enable
```

The kon is off by default (`defaultEnabled: false` in `package.json`), so pass `--enable` or switch
it on in the admin panel (**Kons**). Restart the API afterwards. No other kon and no environment
variable is needed. `kon-character-builder` declares this kon as a dependency.

## What it adds

- **Formula system**: a named set of stats, each one a formula over variables
  (`def_final = def_base * (1 + def_pct / 100)`). Stored in the table `formula_systems`
  (`slug` unique, `name`, `stats` as JSONB).
- **Inputs and outputs**: a variable that no stat defines is an input the user must provide. The
  compiler sorts the stats by dependency, so authors can write them in any order.
- **The engine** (`formula.engine.ts`): a tokenizer and shunting-yard parser with no `eval()`. It
  knows numbers, variables, `+ - * / % ^`, parentheses, comparisons (`> < >= <= == !=`, which give
  `1` or `0`) and an allowlist of functions: `min`, `max`, `floor`, `ceil`, `round`, `abs`,
  `sqrt`, `exp`, `clamp`, `if`. Anything else is rejected at compile time.

Rules the engine applies:

- A formula is at most 2000 characters.
- `__proto__`, `constructor` and `prototype` cannot be used as variable or stat names.
- A stat defined twice, an unknown function, a wrong number of arguments or a dependency cycle is
  an error at compile time (the cycle error names the path).
- A variable without a value is an error, not a silent zero. A result that is not a finite number
  is an error.
- `sqrt` of a negative number gives 0; `exp` clamps its argument to ±50; division by zero gives 0.

## The game it belongs to

A formula system can say which game of the catalog it belongs to, in `game`: the game's slug in kon-games
(`/api/games`), lowercase letters, numbers and single hyphens (`elden-ring`). Every gaming kon uses
this same field and the same value (kon-maps, kon-tierlist, kon-character-builder, kon-formulas,
kon-cardsim, kon-wiki, kon-autobattler), so a site asks each one for a game's things the same way.

- **List by game:** `GET /api/formulas/systems?game=elden-ring`.
- **Set it:** `game` in the body of `PUT /api/formulas/systems`. Left out, the game stays as it was; `null` clears it.
- It is optional, and nothing checks that the game exists: kon-games does not have to be installed.

## Limits

- Numbers only: the engine knows numbers, variables, operators and ten functions. No strings,
  lists, lookup tables or random rolls; `min` and `max` take exactly two arguments.
- Forgiving arithmetic: division or modulo by zero and `sqrt` of a negative give 0, `exp` clamps to
  ±50, and `evaluate` fills missing declared inputs with 0. A wrong formula or a forgotten input
  returns a number, not an error.
- No delete route and no history: saving a slug rewrites its stats in place and the previous
  formulas are gone. Only a site admin removes a system, through
  the core's `/api/items/<table>` (the admin panel's table views).
- Hard caps: 300 stats per system, 2000 characters per formula, 500 inputs per evaluation. The
  list of systems is not paged; it returns every system whole.
- Beta: the route tests cover the 500-input cap, that a normal account cannot write, and the
  `game` field; reading one system and the 422 on a stored system that no longer compiles have
  none.

## HTTP API

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/formulas/systems` | anyone | Every system, sorted by name, with its stats, whole (declared `unpaginated`). |
| `GET /api/formulas/systems/:slug` | anyone | One system plus `inputs` (variables to provide) and `outputs` (stats in evaluation order). 404 if missing; 422 if the stored system no longer compiles. |
| `PUT /api/formulas/systems` | admin, editor, or an agent with the scope | Create or rewrite a system by `slug`: 201 on create, 200 on rewrite. It is compiled first; a broken system is a 422 and nothing is saved. |
| `POST /api/formulas/systems/:slug/evaluate` | any signed-in account | Body `{ "inputs": { "<variable>": <number> } }` (at most 500 finite numbers). Declared inputs that are missing count as 0. Returns every variable and stat with its value. Changes nothing. |

Validation limits on `PUT`: `slug` matches `^[a-z0-9-]+$` (1 to 80 characters), `name` 1 to 120
characters, 1 to 300 stats, each stat name a valid identifier of at most 60 characters.

## Who can do what

The policy is `formulas.policy.ts` (resource `formulas`):

| Role | Read systems | Evaluate | Create a system | Rewrite a system |
| --- | --- | --- | --- | --- |
| anonymous | yes | no (401) | no | no |
| signed-in user | yes | yes | no (403) | no (403) |
| editor | yes | yes | yes | yes |
| admin | yes | yes | yes | yes |
| agent | yes | with `user:act`, `admin` or a `formulas` scope | with `formulas:create` or `formulas:*` | with `formulas:update` or `formulas:*` |

Rewriting an existing slug checks `update` against the stored row, not only `create`. The policy
also declares `delete` (admin only), but the kon has no delete route.

`formula_systems` has no row-security policy of its own: what a caller may write is decided by the
policy above, and every row is public to read.

## Configuration

None. The kon reads no environment variable and no setting.

## Agents and MCP

Every route is an SDK operation, so each one is also an MCP tool:

| MCP tool | Fine scope | Writes |
| --- | --- | --- |
| `formulas__list-systems` | `kon:formulas:list-systems` | no |
| `formulas__get-system` | `kon:formulas:get-system` | no |
| `formulas__evaluate-system` | `kon:formulas:evaluate-system` | no (read-only) |
| `formulas__save-system` | `kon:formulas:save-system` | yes, marked sensitive |

`save-system` is sensitive: when an admin turns human approval on, an agent's call is held and
answers `202 KITSUDEN_E_APPROVAL_REQUIRED` until a person approves it. See [AGENTS.md](AGENTS.md).

## Tests

| File | Covers |
| --- | --- |
| `tests/unit/formula-engine.test.ts` | The engine: allowlist, precedence, functions, variables, dependency order, cycles. |
| `tests/unit/sec-data-wiki-maps-formulas.test.ts` (`describe("formulas")`) | The routes: the 500-input cap on `evaluate`, a normal account cannot write a system. |

```bash
pnpm vitest run tests/unit/formula-engine.test.ts
pnpm vitest run tests/unit/sec-data-wiki-maps-formulas.test.ts
```

## License

MIT
