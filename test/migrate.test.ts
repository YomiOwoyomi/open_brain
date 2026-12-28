// Tests of the migration (task P4, Gate 1 items G5 and G9, Gate 2 item G11).
//
// Some tests drop the tables of the test database to start from an old
// schema. The guard in resolveDatabaseUrl() makes sure that it is the test
// database. Each test that drops a table runs prepareTestDatabase() again
// at the end, so the next test file starts from the current schema.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { dbTestOptions, makeVersion1Database, prepareTestDatabase, withClient } from "./helpers/db.js";
import { checkSchemaVersion, closePool } from "../src/db.js";
import { applyMigrations, listMigrations, readSchemaVersion, REQUIRED_SCHEMA_VERSION } from "../src/migrate.js";
import { ObError } from "../src/errors.js";
import { SCOPES } from "../src/tools.js";

const ROOT = join(import.meta.dirname, "..");

after(async () => {
  await closePool();
});

/** A text picture of the thoughts table: its columns, constraints and indexes. */
async function schemaPicture(c: pg.Client): Promise<string> {
  const cols = await c.query(
    "SELECT column_name, data_type, is_nullable, column_default, is_generated FROM information_schema.columns WHERE table_name = 'thoughts' ORDER BY column_name",
  );
  const cons = await c.query("SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'thoughts'::regclass ORDER BY conname");
  const idx = await c.query("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'thoughts' ORDER BY indexname");
  return JSON.stringify([cols.rows, cons.rows, idx.rows]);
}

/** Drop the tables, so a test can start from the schema of an older version. */
async function dropAll(c: pg.Client): Promise<void> {
  await c.query("DROP TABLE IF EXISTS thoughts, schema_migrations");
}

/** A vector literal with n values. */
const vector = (n: number) => `[${new Array(n).fill(0.1).join(",")}]`;

test("the highest migration file is the version that the code needs", () => {
  const versions = listMigrations().map((m) => m.version);
  assert.deepEqual(versions, [1, 2]);
  assert.equal(Math.max(...versions), REQUIRED_SCHEMA_VERSION);
});

test("the migrations on an empty database apply versions 1 and 2, and the new scopes work", dbTestOptions(), async () => {
  try {
    await withClient(async (c) => {
      await dropAll(c);
      assert.deepEqual(await applyMigrations(c), { applied: [1, 2], labeled: 0 });
      assert.equal(await readSchemaVersion(c), 2);
      for (const scope of SCOPES) {
        await c.query("INSERT INTO thoughts (content, embedding, scope) VALUES ('x', $1::vector, $2)", [vector(768), scope]);
      }
    });
  } finally {
    await prepareTestDatabase();
  }
});

test("a second run gives no error and no change, and schema_migrations has version 2", dbTestOptions(), async () => {
  await prepareTestDatabase();
  await withClient(async (c) => {
    const before = await schemaPicture(c);
    assert.deepEqual(await applyMigrations(c), { applied: [], labeled: 0 });
    assert.equal(await schemaPicture(c), before);
    // Each file is idempotent too: a run by hand changes nothing. After 001, the
    // check must still have the 5 scopes, not the old list.
    for (const m of listMigrations()) {
      await c.query(readFileSync(m.path, "utf8"));
      assert.equal(await schemaPicture(c), before, m.name);
    }
    assert.equal(await readSchemaVersion(c), 2);
  });
});

test("a row with scope = 'garden' is rejected by the CHECK", dbTestOptions(), async () => {
  await prepareTestDatabase();
  await withClient(async (c) => {
    await assert.rejects(
      c.query("INSERT INTO thoughts (content, embedding, scope) VALUES ('x', $1::vector, 'garden')", [vector(768)]),
      (err: { code?: string }) => err.code === "23514",
    );
  });
});

test("the scope check of the database has the same values as SCOPES", dbTestOptions(), async () => {
  await prepareTestDatabase();
  await withClient(async (c) => {
    const res = await c.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'thoughts_scope_check'");
    assert.equal(res.rows.length, 1);
    const values = [...res.rows[0].def.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(values.sort(), [...SCOPES].sort());
  });
});

test("migration 002 on a version 1 database with rows changes no row, and then permits the new scopes", dbTestOptions(), async () => {
  try {
    await withClient(async (c) => {
      await makeVersion1Database(c);
      const insert = (scope: string) => c.query("INSERT INTO thoughts (content, embedding, scope) VALUES ($1, $2::vector, $1)", [scope, vector(768)]);
      for (const scope of ["house", "work", "general"]) await insert(scope);
      // The start point is the real old schema: it refuses a new scope.
      await assert.rejects(insert("career"), (err: { code?: string }) => err.code === "23514");
      const rows = async () => (await c.query("SELECT to_jsonb(t) AS row FROM thoughts t ORDER BY id")).rows;
      const before = await rows();
      assert.equal(before.length, 3);

      assert.deepEqual(await applyMigrations(c), { applied: [2], labeled: 0 });
      assert.deepEqual(await rows(), before);
      assert.equal(await readSchemaVersion(c), 2);
      for (const scope of ["career", "personal"]) await insert(scope);
      assert.deepEqual(await applyMigrations(c), { applied: [], labeled: 0 });
    });
  } finally {
    await withClient(dropAll);
    await prepareTestDatabase();
  }
});

test("the migration on a database with rows sets scope, and labels rows with the model of the active provider", dbTestOptions(), async () => {
  /** Make an old table with one row, migrate it with the backfill, and return the row. */
  async function migrateOne(schemaFile: string, dims: number, backfill: { model: string; dims: number } | null) {
    return withClient(async (c) => {
      await dropAll(c);
      await c.query(readFileSync(join(ROOT, schemaFile), "utf8"));
      await c.query("INSERT INTO thoughts (content, embedding) VALUES ('old fact', $1::vector)", [vector(dims)]);
      const result = await applyMigrations(c, schemaFile, backfill);
      assert.deepEqual(result.applied, [1, 2]);
      return { labeled: result.labeled, rows: (await c.query("SELECT scope, embedding_model FROM thoughts")).rows };
    });
  }
  try {
    // Ollama and Google both make 768 values: each gets its own model, never a guess from the size.
    const ollama = await migrateOne("schema-ollama.sql", 768, { model: "nomic-embed-text", dims: 768 });
    assert.deepEqual(ollama, { labeled: 1, rows: [{ scope: "general", embedding_model: "nomic-embed-text" }] });
    const google = await migrateOne("schema-ollama.sql", 768, { model: "gemini-embedding-001", dims: 768 });
    assert.deepEqual(google.rows, [{ scope: "general", embedding_model: "gemini-embedding-001" }]);
    // OpenAI: 1536 values get the OpenAI model.
    const openai = await migrateOne("schema.sql", 1536, { model: "text-embedding-3-small", dims: 1536 });
    assert.deepEqual(openai.rows, [{ scope: "general", embedding_model: "text-embedding-3-small" }]);
    // A vector size that is not the size of the active model keeps NULL.
    const other = await migrateOne("schema.sql", 1536, { model: "nomic-embed-text", dims: 768 });
    assert.deepEqual(other, { labeled: 0, rows: [{ scope: "general", embedding_model: null }] });
    // With no backfill (the test helper), no row gets a label.
    const none = await migrateOne("schema-ollama.sql", 768, null);
    assert.deepEqual(none.rows, [{ scope: "general", embedding_model: null }]);
  } finally {
    await withClient(dropAll);
    await prepareTestDatabase();
  }
});

test("a later run labels a row that an old process stored with no model, and keeps each label", dbTestOptions(), async () => {
  await prepareTestDatabase();
  await withClient(async (c) => {
    await c.query("INSERT INTO thoughts (content, embedding, embedding_model) VALUES ('labeled', $1::vector, 'stub')", [vector(768)]);
    await c.query("INSERT INTO thoughts (content, embedding) VALUES ('no label', $1::vector)", [vector(768)]);
    const result = await applyMigrations(c, "schema-ollama.sql", { model: "nomic-embed-text", dims: 768 });
    assert.deepEqual(result, { applied: [], labeled: 1 });
    const rows = (await c.query("SELECT content, embedding_model FROM thoughts ORDER BY content")).rows;
    assert.deepEqual(rows, [
      { content: "labeled", embedding_model: "stub" },
      { content: "no label", embedding_model: "nomic-embed-text" },
    ]);
  });
});

test("a database at version 0 gives OB_SCHEMA_OLD, and a current one passes", dbTestOptions(), async () => {
  try {
    await prepareTestDatabase();
    assert.equal(await checkSchemaVersion(), 2);
    await withClient((c) => c.query("DROP TABLE schema_migrations"));
    await assert.rejects(checkSchemaVersion(), (err: unknown) => {
      assert.ok(err instanceof ObError);
      assert.equal(err.code, "OB_SCHEMA_OLD");
      assert.match(err.message, /version 0/);
      assert.equal(err.next, "Run: npm run migrate");
      return true;
    });
  } finally {
    await prepareTestDatabase();
  }
});

test("a database at version 1 gives OB_SCHEMA_OLD with the two version numbers", dbTestOptions(), async () => {
  try {
    await withClient(makeVersion1Database);
    await assert.rejects(checkSchemaVersion(), (err: unknown) => {
      assert.ok(err instanceof ObError);
      assert.equal(err.code, "OB_SCHEMA_OLD");
      assert.equal(err.message, "The database is at schema version 1, and the code needs version 2.");
      return true;
    });
  } finally {
    await prepareTestDatabase();
  }
});

test("a failed migration rolls back and records no version", dbTestOptions(), async () => {
  try {
    await withClient(async (c) => {
      await dropAll(c);
      await c.query(readFileSync(join(ROOT, "schema-ollama.sql"), "utf8"));
      // The migration file runs, then the version insert fails on this CHECK.
      // The whole transaction must roll back, also the columns of the file.
      await c.query("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY CHECK (version > 5), applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      await assert.rejects(applyMigrations(c));
      const cols = (await c.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'thoughts' AND column_name = 'scope'")).rows;
      assert.deepEqual(cols, [], "the scope column was rolled back");
      assert.equal((await c.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n, 0);
    });
  } finally {
    await withClient(dropAll);
    await prepareTestDatabase();
  }
});

test("npm run migrate refuses to run with OPEN_BRAIN_TEST=1 and connects to nothing", () => {
  const res = spawnSync(process.execPath, [join(ROOT, "scripts", "migrate.mjs")], {
    cwd: ROOT,
    // A DATABASE_URL with no server: the script must stop before it reads it.
    env: { ...process.env, OPEN_BRAIN_TEST: "1", DATABASE_URL: "postgresql://u:p@localhost:1/brain" },
    encoding: "utf8",
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /refuses to run with OPEN_BRAIN_TEST=1/);
  assert.doesNotMatch(res.stdout, /OK:/);
});
