// Tests for the fixes of the PR 2 review: number fields, the days branch of
// list_recent, the migration file rules, parallel migrations and the source
// prefix check with format characters.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools } from "./helpers/mcp.js";
import { closePool, resolveDatabaseUrl } from "../src/db.js";
import { applyMigrations, listMigrations } from "../src/migrate.js";
import { PRIVATE, MAX_DAYS } from "../src/tools.js";

const opts = dbTestOptions();
const ROOT = join(import.meta.dirname, "..");

before(() => {
  process.env.EMBEDDING_PROVIDER = "stub";
});
after(closePool);

async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

test("a fractional limit and a too-large days value fail validation, not in Postgres", opts, async () => {
  await prepareTestDatabase();
  const t = await connectTools(PRIVATE);
  try {
    for (const [name, args] of [
      ["search_brain", { query: "x", scope: "all", limit: 30.5 }],
      ["list_recent", { scope: "all", limit: 1.5 }],
      ["list_recent", { scope: "all", days: 2.5 }],
      ["list_recent", { scope: "all", days: MAX_DAYS + 1 }],
    ] as const) {
      const res = await t.call(name, args);
      assert.equal(res.isError, true, JSON.stringify(args));
      assert.match(res.text, /Input validation error/, JSON.stringify(args));
      assert.doesNotMatch(res.text, /OB_INTERNAL/);
    }
    const ok = await t.call("list_recent", { scope: "all", days: MAX_DAYS });
    assert.equal(ok.isError, false, ok.text);
  } finally {
    await t.close();
  }
});

test("list_recent with days filters by scope and by age", opts, async () => {
  await prepareTestDatabase();
  const t = await connectTools(PRIVATE);
  try {
    for (const [content, scope] of [["house new", "house"], ["house old", "house"], ["work new", "work"]]) {
      const res = await t.call("capture_thought", { content, scope });
      assert.equal(res.isError, false, res.text);
    }
    await sql("UPDATE thoughts SET created_at = now() - interval '30 days' WHERE content = 'house old'");
    const r = await t.call("list_recent", { scope: "house", days: 7 });
    assert.match(r.text, /house new/);
    assert.doesNotMatch(r.text, /house old|work new/);
  } finally {
    await t.close();
  }
});

test("listMigrations refuses a bad file name and a repeated version", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-migrations-"));
  try {
    writeFileSync(join(dir, "001-a.sql"), "");
    writeFileSync(join(dir, "notes.txt"), "");
    assert.deepEqual(listMigrations(dir).map((m) => m.name), ["001-a.sql"]);
    writeFileSync(join(dir, "002_Bad.sql"), "");
    assert.throws(() => listMigrations(dir), /must have the form 001-name\.sql/);
    rmSync(join(dir, "002_Bad.sql"));
    writeFileSync(join(dir, "001-b.sql"), "");
    assert.throws(() => listMigrations(dir), /Two migration files have version 1/);
    rmSync(join(dir, "001-b.sql"));
    // An uppercase extension is refused, not skipped.
    writeFileSync(join(dir, "002-b.SQL"), "");
    assert.throws(() => listMigrations(dir), /must have the form 001-name\.sql/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two parallel migrate runs apply each version once", opts, async () => {
  const a = new pg.Client({ connectionString: resolveDatabaseUrl() });
  const b = new pg.Client({ connectionString: resolveDatabaseUrl() });
  try {
    await sql("DROP TABLE IF EXISTS thoughts, schema_migrations");
    await sql(readFileSync(join(ROOT, "schema-ollama.sql"), "utf8"));
    await a.connect();
    await b.connect();
    // A third connection holds the migrate lock, so both runs must start and wait at the same time.
    const holder = new pg.Client({ connectionString: resolveDatabaseUrl() });
    await holder.connect();
    let results: Array<{ applied: number[] }> = [];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext('open_brain_migrate'))");
      const both = Promise.all([applyMigrations(a), applyMigrations(b)]);
      let waiting = 0;
      for (let i = 0; i < 250 && waiting < 2; i++) {
        waiting = (await sql<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'",
        ))[0].n;
        if (waiting < 2) await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(waiting, 2, "both runs must wait on the advisory lock");
      await holder.query("COMMIT");
      results = await both;
    } finally {
      await holder.end().catch(() => {});
    }
    assert.deepEqual(results.map((r) => r.applied.length).sort(), [0, 2]);
    assert.equal((await sql<{ n: number }>("SELECT count(*)::int AS n FROM schema_migrations"))[0].n, 2);
  } finally {
    await a.end().catch(() => {});
    await b.end().catch(() => {});
    await sql("DROP TABLE IF EXISTS thoughts, schema_migrations");
    await prepareTestDatabase();
  }
});

test("a zero-width character can not hide the public: prefix", opts, async () => {
  await prepareTestDatabase();
  const t = await connectTools(PRIVATE);
  try {
    const res = await t.call("capture_thought", { content: "Fact", scope: "house", source: `${String.fromCharCode(0x200b)}public:x` });
    assert.equal(res.isError, true);
    assert.match(res.text, /source must not start with public:/);
  } finally {
    await t.close();
  }
});
