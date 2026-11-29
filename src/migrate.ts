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

/** The schema version that this code needs. checkSchemaVersion() in src/db.ts compares with it (task H1b calls it at start). */
export const REQUIRED_SCHEMA_VERSION = 1;

/** One migration file: its version (the number at the start of the name) and its path. */
export interface Migration {
  version: number;
  name: string;
  path: string;
}

/**
 * The migration files in version order. A file name has the form 001-name.sql.
 * A .sql file with another name, or two files with one version, is an error:
 * a skipped file would leave the schema older than the code with no message.
 */
export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  // The extension check ignores case, so a file such as 002-x.SQL is refused, not skipped.
  const names = readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".sql"));
  const bad = names.filter((name) => !/^\d{3}-[a-z0-9-]+\.sql$/.test(name));
  if (bad.length > 0) {
    throw new Error(`Migration file names must have the form 001-name.sql (lowercase): ${bad.join(", ")}`);
  }
  const migrations = names.sort().map((name) => ({ version: parseInt(name.slice(0, 3), 10), name, path: join(dir, name) }));
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i].version === migrations[i - 1].version) {
      throw new Error(`Two migration files have version ${migrations[i].version}: ${migrations[i - 1].name}, ${migrations[i].name}`);
    }
  }
  return migrations;
}

/** The model label for rows with no embedding_model: the active model and its vector size. */
export interface ModelBackfill {
  model: string;
  dims: number;
}

/** The result of one migrate run. */
export interface MigrateResult {
  /** The versions that this run applied (empty when the database is current). */
  applied: number[];
  /** The count of rows that got the model label in this run. */
  labeled: number;
}

/**
 * Apply the base schema and each new migration, in one transaction.
 *
 * - An advisory lock stops two parallel runs.
 * - A file that schema_migrations records is not run again.
 * - If one statement fails, the transaction rolls back, and no version is recorded.
 * - With `backfill`, each row with no embedding_model and the vector size of
 *   the active model gets that model. This runs on each call, so it also
 *   labels rows that an old server process stored with no model. A row of
 *   another vector size keeps NULL.
 */
export async function applyMigrations(
  client: pg.ClientBase,
  schemaFile = "schema-ollama.sql",
  backfill: ModelBackfill | null = null,
): Promise<MigrateResult> {
  const applied: number[] = [];
  let labeled = 0;
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('open_brain_migrate'))");
    // After the migrate lock: a table lock that an old server process holds
    // (for example a long transaction) stops the run after 10 seconds, not never.
    await client.query("SET LOCAL lock_timeout = '10s'");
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
    if (backfill) {
      const res = await client.query(
        "UPDATE thoughts SET embedding_model = $1 WHERE embedding_model IS NULL AND vector_dims(embedding) = $2",
        [backfill.model, backfill.dims],
      );
      labeled = res.rowCount ?? 0;
    }
    await client.query("COMMIT");
  } catch (err) {
    // A failed ROLLBACK (for example a lost connection) must not hide the real error.
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
  return { applied, labeled };
}

/** The highest version that schema_migrations records, or 0 when the table does not exist. */
export async function readSchemaVersion(client: pg.ClientBase | pg.Pool): Promise<number> {
  const exists = await client.query<{ t: string | null }>("SELECT to_regclass('schema_migrations')::text AS t");
  if (!exists.rows[0]?.t) return 0;
  const res = await client.query<{ v: number | null }>("SELECT max(version) AS v FROM schema_migrations");
  return res.rows[0]?.v ?? 0;
}
