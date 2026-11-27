// Database migrations of Open Brain.
//
// applyMigrations() applies the base schema file, then each file in
// migrations/ that schema_migrations does not record yet. The function takes
// a connected client and reads no environment variable. For that reason the
// test helper can call it with the guarded test URL, and scripts/migrate.mjs
// is only a thin wrapper (Gate 2 item G11).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";

/** The repository root. This file is in src/ or in dist/, one folder below it. */
const ROOT = join(import.meta.dirname, "..");

/** The folder of the migration files. */
export const MIGRATIONS_DIR = join(ROOT, "migrations");

/** The schema version that this code needs. The server checks it at start. */
export const REQUIRED_SCHEMA_VERSION = 1;

/** One migration file: its version (the number at the start of the name) and its path. */
export interface Migration {
  version: number;
  name: string;
  path: string;
}

/** The migration files in version order. A file name has the form 001-name.sql. */
export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((name) => /^\d{3}-[a-z0-9-]+\.sql$/.test(name))
    .sort()
    .map((name) => ({ version: parseInt(name.slice(0, 3), 10), name, path: join(dir, name) }));
}

/**
 * Apply the base schema and each new migration, in one transaction.
 *
 * - An advisory lock stops two parallel runs.
 * - A file that schema_migrations records is not run again.
 * - If one statement fails, the transaction rolls back, and no version is recorded.
 *
 * Returns the versions that this run applied (empty when the database is current).
 */
export async function applyMigrations(client: pg.ClientBase, schemaFile = "schema-ollama.sql"): Promise<number[]> {
  const applied: number[] = [];
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('open_brain_migrate'))");
    // The base schema is idempotent (CREATE ... IF NOT EXISTS).
    await client.query(readFileSync(join(ROOT, schemaFile), "utf8"));
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const done = new Set(
      (await client.query<{ version: number }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    );
    for (const m of listMigrations()) {
      if (done.has(m.version)) continue;
      await client.query(readFileSync(m.path, "utf8"));
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [m.version]);
      applied.push(m.version);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
  return applied;
}

/** The highest version that schema_migrations records, or 0 when the table does not exist. */
export async function readSchemaVersion(client: pg.ClientBase | pg.Pool): Promise<number> {
  const exists = await client.query<{ t: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS t");
  if (!exists.rows[0]?.t) return 0;
  const res = await client.query<{ v: number | null }>("SELECT max(version) AS v FROM schema_migrations");
  return res.rows[0]?.v ?? 0;
}
