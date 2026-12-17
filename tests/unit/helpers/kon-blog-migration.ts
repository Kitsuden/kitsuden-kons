/**
 * Applies one of kon-blog's own migration files to a test database: the file that ships, not a
 * copy. Tests that build `blog_posts` by hand call it for the migrations that add columns the
 * kon's code reads (a `select()` lists every column Drizzle knows).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export async function applyKonBlogMigration(client: { exec(sql: string): Promise<unknown> }, file: string): Promise<void> {
  await client.exec(readFileSync(join(__dirname, "..", "..", "..", "kons", "kon-blog", "migrations", file), "utf-8"));
}
