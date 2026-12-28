// Database helper for the database tests.
//
// Only database test files import this helper. The pure tests (for example the
// secret scan and the database guard tests) do not, so they run with no database.
//
// Safety rules:
//   1. The helper turns on test mode (OPEN_BRAIN_TEST=1) when it loads, before
//      any test can call src/db.ts. In test mode, src/db.ts uses
//      TEST_DATABASE_URL only.
//   2. The helper gets its URL from resolveDatabaseUrl() in src/db.ts, so the
//      same guards protect the schema step and the TRUNCATE: the name must end
//      in "_test", and it must not be the database of DATABASE_URL.
//   3. No test file imports dotenv, so a local .env is never read by a test.
import { readFileSync } from "node:fs";
import pg from "pg";
import { resolveDatabaseUrl } from "../../src/db.js";
import { applyMigrations, listMigrations } from "../../src/migrate.js";

// Rule 1: turn on test mode at load time.
process.env.OPEN_BRAIN_TEST = "1";

/**
 * The skip option for a database test.
 *
 * - TEST_DATABASE_URL is set: run the test.
 * - TEST_DATABASE_URL is absent on a developer machine: skip the test, so
 *   `npm test` still runs the pure tests.
 * - TEST_DATABASE_URL is absent in CI: do not skip. The test then fails in
 *   prepareTestDatabase(), so CI can not pass with no database tests.
 */
export function dbTestOptions(env: NodeJS.ProcessEnv = process.env): { skip: string | false } {
  if (env.TEST_DATABASE_URL?.trim()) return { skip: false };
  // Only an exact "true" counts, so CI=false or CI=0 does not turn off the skip by mistake.
  if (env.CI === "true" || env.GITHUB_ACTIONS === "true") return { skip: false };
  return { skip: "TEST_DATABASE_URL is not set (run npm run test:db:up)" };
}

/**
 * Prepare the test database: check the guards, apply the migrations, and remove
 * each row. Call it at the start of each database test file.
 * The guards run before any connection is made.
 */
export async function prepareTestDatabase(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Rule 2: the same guarded URL that src/db.ts uses. It throws before a connection.
  const url = resolveDatabaseUrl({ ...env, OPEN_BRAIN_TEST: "1" });

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    // The same function that npm run migrate calls, with the guarded URL.
    // The helper never starts the script: the script reads .env (G11).
    await applyMigrations(client);
    await client.query("TRUNCATE thoughts");
  } finally {
    await client.end();
  }
}

/** Run fn with one connected client of the test database. */
export async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Make a version 1 database: drop the tables, apply the base schema and
 * migration 001 only, and record version 1. The caller must run
 * prepareTestDatabase() at the end, so the next test starts from the current schema.
 */
export async function makeVersion1Database(client: pg.Client): Promise<void> {
  await client.query("DROP TABLE IF EXISTS thoughts, schema_migrations");
  await client.query(readFileSync(new URL("../../schema-ollama.sql", import.meta.url), "utf8"));
  await client.query(readFileSync(listMigrations().find((m) => m.version === 1)!.path, "utf8"));
  await client.query("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  await client.query("INSERT INTO schema_migrations (version) VALUES (1)");
}
