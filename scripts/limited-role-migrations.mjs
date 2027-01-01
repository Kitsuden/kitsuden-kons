#!/usr/bin/env bun
/**
 * Every kon's migrations, as the role a production server gives a running API
 * ============================================================================
 *
 * A kon reaches a Kitsuden server two ways. Built into the image or linked, its migrations run
 * at startup as the database's administrator. Installed from the panel's catalog, they run in
 * the live API, which has no administrator: it has a limited DDL role (NOSUPERUSER, NOBYPASSRLS,
 * CREATE on the schema and nothing else, see `docker/start-with-check.sh` in Kitsuden) that owns
 * only what it creates.
 *
 * The CI step before this one covers the first way. Nothing covered the second, and kon-blog
 * could not be installed from the catalog on a production server: its first migration replaced a
 * function that is the core's ("must be owner of function update_updated_at_column"). A
 * migration that alters, replaces or drops something the kon did not create passes as the
 * administrator and fails here.
 *
 * What it does, on a database of its own that it creates and drops:
 *
 *   1. the core's migrations, with the core's runner, as the administrator (no kon);
 *   2. the limited DDL role, with the grants of `docker/start-with-check.sh`;
 *   3. each kon's migrations as that role, statement by statement with the core's own splitter,
 *      a kon's required kons first. A refused statement does not stop the rest: all are listed.
 *
 *   DATABASE_URL=postgresql://…/kitsuden_kons_test bun scripts/limited-role-migrations.mjs
 *   … bun scripts/limited-role-migrations.mjs --kon=kon-blog   # only these (and what they require)
 *   KITSUDEN_DIR=../kitsuden …                                 # the core, ./.kitsuden by default
 *
 * DATABASE_URL is an administrator's, on a TEST server: the name of its database must contain
 * "test", and the one made here is `<name>_limited`. Exit code 1 if any statement is refused.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KONS = join(ROOT, "kons");
const CORE = realpathSync(resolve(ROOT, process.env.KITSUDEN_DIR ?? ".kitsuden"));
const API = join(CORE, "apps", "api");
const ROLE = "kitsuden_ddl_limited_test";

function fail(message) {
  console.error(`limited-role-migrations: ${message}`);
  process.exit(2);
}

if (typeof Bun === "undefined") fail("run it with bun (it reads the core's TypeScript)");
if (!existsSync(join(API, "scripts", "migrate.ts"))) fail(`no Kitsuden at ${CORE}`);
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set");

const adminUrl = new URL(process.env.DATABASE_URL);
const baseName = decodeURIComponent(adminUrl.pathname.slice(1));
// Never on anything that is not a test database: this creates and drops a database and a role.
if (!baseName.includes("test")) fail(`"${baseName}" is not a test database`);
const dbName = `${baseName}_limited`;
if (!/^[a-z0-9_]+$/.test(dbName)) fail(`"${dbName}" is not a plain database name`);

const urlFor = (database, user, password) => {
  const u = new URL(adminUrl);
  u.pathname = `/${database}`;
  if (user) {
    u.username = user;
    u.password = password;
  }
  return u.toString();
};

const pg = createRequire(join(API, "package.json"))("pg");
const { readSqlFile } = await import(pathToFileURL(join(API, "src", "lib", "sql-file.ts")).href);

// ── Which kons, a kon's required kons first ────────────────────────────────────────────────

const all = readdirSync(KONS)
  .filter((d) => existsSync(join(KONS, d, "kon.json")))
  .sort();
const asked = process.argv
  .slice(2)
  .filter((a) => a.startsWith("--kon="))
  .map((a) => a.slice("--kon=".length));
for (const id of asked) if (!all.includes(id)) fail(`no kon "${id}" in kons/`);

const order = [];
function visit(id, path = []) {
  if (order.includes(id) || path.includes(id)) return;
  const manifest = JSON.parse(readFileSync(join(KONS, id, "kon.json"), "utf8"));
  for (const dep of manifest.dependencies?.kons ?? []) {
    if (all.includes(dep)) visit(dep, [...path, id]);
  }
  order.push(id);
}
for (const id of asked.length ? asked : all) visit(id);

// ── A database of its own ──────────────────────────────────────────────────────────────────

async function asAdmin(database, run) {
  const client = new pg.Client({ connectionString: urlFor(database) });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function dropEverything() {
  await asAdmin(baseName, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await c.query(`DROP ROLE IF EXISTS ${ROLE}`);
  });
}

await dropEverything();
await asAdmin(baseName, (c) => c.query(`CREATE DATABASE "${dbName}"`));

let refused = 0;
try {
  // 1. The core alone, the way a server starts: its own runner, as the administrator.
  const env = { ...process.env, DATABASE_URL: urlFor(dbName), DATABASE_ADMIN_URL: urlFor(dbName) };
  delete env.KITSUDEN_KONS;
  delete env.DATABASE_DDL_URL;
  const core = spawnSync(process.execPath, ["run", "scripts/migrate.ts"], {
    cwd: API,
    env,
    encoding: "utf8",
  });
  if (core.status !== 0) {
    console.error((core.stdout ?? "").split("\n").slice(-30).join("\n"));
    console.error(core.stderr ?? "");
    fail("the core's own migrations failed");
  }

  // 2. The limited DDL role. Keep it word for word with docker/start-with-check.sh in Kitsuden
  //    ("Limited DDL role"): a grant added here and not there hides the failure this looks for.
  const password = randomBytes(18).toString("hex");
  await asAdmin(dbName, async (c) => {
    await c.query(
      `CREATE ROLE ${ROLE} LOGIN PASSWORD '${password}'
         NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`
    );
    await c.query(`GRANT CONNECT ON DATABASE "${dbName}" TO ${ROLE}`);
    await c.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${ROLE}`);
    await c.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON ALL TABLES IN SCHEMA public TO ${ROLE}`
    );
    await c.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`);
    await c.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public
         GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON TABLES TO ${ROLE}`
    );
  });

  // 3. Each kon as that role.
  const client = new pg.Client({ connectionString: urlFor(dbName, ROLE, password) });
  await client.connect();
  try {
    const who = await client.query(
      `SELECT rolsuper OR rolbypassrls AS privileged FROM pg_roles WHERE rolname = current_user`
    );
    if (who.rows[0]?.privileged !== false) fail(`${ROLE} is not a limited role`);

    console.log(`\nMigrations of ${order.length} kons as the limited DDL role\n`);
    for (const id of order) {
      const dir = join(KONS, id, "migrations");
      const files = existsSync(dir)
        ? readdirSync(dir)
            .filter((f) => f.endsWith(".sql"))
            .sort()
        : [];
      const problems = [];
      let statements = 0;
      // One transaction per kon, the way the panel's install applies them; a savepoint per
      // statement so that one refusal does not hide the next.
      await client.query("BEGIN");
      for (const f of files) {
        const file = readSqlFile(join(dir, f), `${id}/${f}`);
        for (const [i, statement] of file.statements.entries()) {
          statements++;
          await client.query("SAVEPOINT statement");
          try {
            await client.query(statement);
            await client.query("RELEASE SAVEPOINT statement");
          } catch (e) {
            await client.query("ROLLBACK TO SAVEPOINT statement");
            problems.push({
              where: `kons/${id}/migrations/${f}`,
              which: `statement ${i + 1}/${file.statements.length}`,
              code: e.code ?? "",
              reason: String(e.message ?? e).split("\n")[0],
              first: statement.replace(/\s+/g, " ").slice(0, 110),
            });
          }
        }
      }
      await client.query("COMMIT");

      if (problems.length === 0) {
        console.log(`  ok    ${id}  (${files.length} files, ${statements} statements)`);
        continue;
      }
      refused += problems.length;
      console.log(`  FAIL  ${id}  (${problems.length} of ${statements} statements refused)`);
      for (const p of problems) {
        console.log(`          ${p.where}, ${p.which}: ${p.reason}`);
        console.log(`            ${p.first}…`);
        if (process.env.GITHUB_ACTIONS) {
          console.log(`::error file=${p.where}::${p.which}: ${p.reason}`);
        }
      }
    }
  } finally {
    await client.end();
  }
} finally {
  await dropEverything();
}

if (refused > 0) {
  console.error(
    `\n${refused} statement(s) the limited DDL role may not run. That role owns only what the kon\n` +
      `itself creates: a migration must not replace, alter or drop a function, type or table of\n` +
      `the core or of another kon. A kon with such a statement cannot be installed from the\n` +
      `panel's catalog on a production server.`
  );
  process.exit(1);
}
console.log(`\nEvery statement runs as the limited DDL role.`);
