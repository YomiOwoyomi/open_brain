// Tests for the Gate 2 changes of PR 2: no unhandled rejection on a database
// with no vector type (H-1), required arguments of registerTools (M-1), the
// SQLSTATE mappings (L-1), the migrate lock timeout (L-6), the field messages
// (L-7) and the EMBEDDING_PROVIDER rule of npm run migrate (M-3).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, captureStderr } from "./helpers/mcp.js";
import { closePool, resolveDatabaseUrl } from "../src/db.js";
import { applyMigrations } from "../src/migrate.js";
import { classifyError } from "../src/errors.js";
import { PRIVATE, registerTools } from "../src/tools.js";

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

test("H-1: a capture on a database with no vector type gives a tool error, and the process continues", opts, async () => {
  try {
    await closePool();
    await sql("DROP TABLE IF EXISTS thoughts, schema_migrations");
    await sql("DROP EXTENSION IF EXISTS vector CASCADE");
    const t = await connectTools(PRIVATE);
    let res = { text: "", isError: false };
    await captureStderr(async () => {
      res = await t.call("capture_thought", { content: "A fact", scope: "house" });
    });
    // An unhandled rejection would end this test process before the next line.
    await new Promise((r) => setTimeout(r, 200));
    await t.close();
    assert.equal(res.isError, true);
    assert.match(res.text, /^OB_SCHEMA_OLD: Capture failed\..*Run: npm run migrate/);
  } finally {
    await closePool();
    await prepareTestDatabase();
  }
});

test("M-1: registerTools needs a profile and a ctx", () => {
  const server = new McpServer({ name: "x", version: "0.0.0" });
  // The type check fails if the two parameters get defaults again (npm run typecheck).
  const call = () => {
    // @ts-expect-error profile and ctx are required (Gate 2 item G20)
    registerTools(server);
  };
  assert.equal(typeof call, "function");
});

test("L-1: classifyError maps a missing table or type to OB_SCHEMA_OLD, and a busy database to OB_DB_UNAVAILABLE", () => {
  const err = (code: string) => Object.assign(new Error("x"), { code });
  assert.equal(classifyError(err("42P01")).code, "OB_SCHEMA_OLD");
  assert.equal(classifyError(err("42704")).code, "OB_SCHEMA_OLD");
  assert.equal(classifyError(err("53300")).code, "OB_DB_UNAVAILABLE");
  const timeout = classifyError(err("57014"));
  assert.equal(timeout.code, "OB_DB_UNAVAILABLE");
  assert.match(timeout.message, /did not answer in time/);
});

test("L-6: a migrate run that waits for a table lock stops after the lock timeout", opts, async () => {
  await prepareTestDatabase();
  // Remove the version, so the migration file runs again and its ALTER needs the table lock.
  await sql("DELETE FROM schema_migrations");
  const holder = new pg.Client({ connectionString: resolveDatabaseUrl() });
  const runner = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await holder.connect();
  await runner.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE thoughts IN ACCESS SHARE MODE");
    const start = Date.now();
    await assert.rejects(applyMigrations(runner), (e: { code?: string }) => e.code === "55P03");
    const waited = Date.now() - start;
    assert.ok(waited >= 9_000 && waited < 30_000, `waited ${waited} ms`);
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    await holder.end();
    await runner.end();
    await prepareTestDatabase();
  }
});

test("L-7: a missing field says required, and a value of the wrong type says must be text", opts, async () => {
  await prepareTestDatabase();
  const t = await connectTools(PRIVATE);
  try {
    const missing = await t.call("capture_thought", { scope: "house" });
    assert.match(missing.text, /content is required \(OB_VALIDATION\)/);
    const wrong = await t.call("capture_thought", { content: "x", scope: "house", source: 42 });
    assert.match(wrong.text, /source must be text \(OB_VALIDATION\)/);
    assert.doesNotMatch(wrong.text, /source is required/);
  } finally {
    await t.close();
  }
});

test("M-3: npm run migrate refuses to run with no EMBEDDING_PROVIDER, before it connects", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ob-migrate-"));
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "postgresql://u:p@localhost:1/brain" };
  delete env.EMBEDDING_PROVIDER;
  delete env.OPEN_BRAIN_TEST;
  try {
    // cwd has no .env, so dotenv reads nothing.
    const res = spawnSync(process.execPath, [join(ROOT, "scripts", "migrate.mjs")], { cwd, env, encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /EMBEDDING_PROVIDER is not set/);
    assert.doesNotMatch(res.stdout, /OK:/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
