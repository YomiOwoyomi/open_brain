// Tests of the door profiles, the strict schemas and the error wrapper (task P2b).
//
// The tests with dbTestOptions() need the test database. The other tests run
// with no database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, connectServer, captureStderr } from "./helpers/mcp.js";
import { closePool, resolveDatabaseUrl } from "../src/db.js";
import { ObError, ERROR_CODES } from "../src/errors.js";
import {
  STDIO,
  PRIVATE,
  PUBLIC_READ,
  PUBLIC_CAPTURE,
  PUBLIC_ERROR_TEXT,
  RESULT_UNKNOWN_TEXT,
  classifyError,
  errorText,
  type CallRecord,
  type RequestContext,
} from "../src/tools.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

after(closePool);

/** Add one row directly with SQL and return its id. */
async function insertRow(content: string): Promise<string> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    const vector = `[${new Array(768).fill(0.1).join(",")}]`;
    const res = await client.query<{ id: string }>(
      "INSERT INTO thoughts (content, embedding) VALUES ($1, $2::vector) RETURNING id",
      [content, vector],
    );
    return res.rows[0].id;
  } finally {
    await client.end();
  }
}

/** Run one SQL statement on the test database. */
async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

// --- Strict schema proof (first step of P2b) ---

test("SDK 1.27.1 rejects an unknown key for a strict schema and publishes additionalProperties: false", async () => {
  const server = new McpServer({ name: "proof", version: "0.0.0" });
  let called = false;
  server.registerTool("probe", { inputSchema: z.object({ a: z.string() }).strict() }, async () => {
    called = true;
    return { content: [{ type: "text", text: "ok" }] };
  });
  const tools = await connectServer(server);
  try {
    const list = await tools.client.listTools();
    assert.equal(list.tools[0].inputSchema.additionalProperties, false);
    const res = await tools.call("probe", { a: "x", b: "y" });
    assert.equal(res.isError, true);
    assert.match(res.text, /Unrecognized key/);
    assert.equal(called, false, "the handler must not run");
  } finally {
    await tools.close();
  }
});

test("each tool of each profile publishes additionalProperties: false", async () => {
  for (const p of [STDIO, PUBLIC_CAPTURE]) {
    const tools = await connectTools(p);
    try {
      for (const t of (await tools.client.listTools()).tools) {
        assert.equal(t.inputSchema.additionalProperties, false, `${p.name} ${t.name}`);
      }
    } finally {
      await tools.close();
    }
  }
});

// --- Tool sets ---

test("each profile lists its tools: 5, 5, 3 and 4", async () => {
  const expected = [
    [STDIO, ["brain_stats", "capture_thought", "invalidate_thought", "list_recent", "search_brain"]],
    [PRIVATE, ["brain_stats", "capture_thought", "invalidate_thought", "list_recent", "search_brain"]],
    [PUBLIC_READ, ["brain_stats", "list_recent", "search_brain"]],
    [PUBLIC_CAPTURE, ["brain_stats", "capture_thought", "list_recent", "search_brain"]],
  ] as const;
  for (const [p, names] of expected) {
    const tools = await connectTools(p);
    try {
      const list = (await tools.client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(list, [...names], p.name);
    } finally {
      await tools.close();
    }
  }
});

test("the profiles are frozen at run time", () => {
  assert.throws(() => {
    (PUBLIC_READ.tools as string[]).push("invalidate_thought");
  });
  assert.throws(() => {
    (PUBLIC_READ as { publicErrors: boolean }).publicErrors = false;
  });
});

// --- Calls that the schema or the profile rejects (database) ---

test("a misspelled key (supercedes) fails and stores no row", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const tools = await connectTools(PRIVATE);
  try {
    const res = await tools.call("capture_thought", { content: "A note", supercedes: "00000000-0000-0000-0000-000000000000" });
    assert.equal(res.isError, true);
    assert.match(res.text, /supercedes/);
  } finally {
    await tools.close();
  }
  const rows = await sql<{ n: string }>("SELECT count(*)::text AS n FROM thoughts");
  assert.equal(rows[0].n, "0");
});

test("PUBLIC_READ: invalidate_thought and capture_thought fail by name and change no row", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const id = await insertRow("The furnace filter is 20x25x1");
  const tools = await connectTools(PUBLIC_READ);
  try {
    const inv = await tools.call("invalidate_thought", { id });
    assert.equal(inv.isError, true);
    assert.match(inv.text, /not found/);
    const cap = await tools.call("capture_thought", { content: "A public note" });
    assert.equal(cap.isError, true);
    assert.match(cap.text, /not found/);
  } finally {
    await tools.close();
  }
  const rows = await sql<{ n: string; valid: string }>(
    "SELECT count(*)::text AS n, count(*) FILTER (WHERE invalidated_at IS NULL)::text AS valid FROM thoughts",
  );
  assert.deepEqual(rows[0], { n: "1", valid: "1" });
});

test("PUBLIC_CAPTURE: invalidate_thought fails by name and the row stays valid", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const id = await insertRow("The furnace filter is 20x25x1");
  const tools = await connectTools(PUBLIC_CAPTURE);
  try {
    const inv = await tools.call("invalidate_thought", { id });
    assert.equal(inv.isError, true);
  } finally {
    await tools.close();
  }
  const rows = await sql<{ invalidated_at: Date | null }>("SELECT invalidated_at FROM thoughts WHERE id = $1", [id]);
  assert.equal(rows[0].invalidated_at, null);
});

// --- Redaction rule ---

test("a failed CHECK does not put row content into stderr or into the result", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const secret = "SECRET-ROW-CONTENT-7f3a";
  const id = await insertRow(`The code is ${secret}`);
  // NOT VALID: the constraint skips the existing row, but an UPDATE of that row checks it.
  await sql(`ALTER TABLE thoughts ADD CONSTRAINT test_no_secret CHECK (content NOT LIKE '%SECRET-ROW%') NOT VALID`);
  try {
    const tools = await connectTools(PRIVATE);
    let res = { text: "", isError: false };
    const stderr = await captureStderr(async () => {
      res = await tools.call("invalidate_thought", { id });
    });
    await tools.close();
    assert.equal(res.isError, true);
    assert.match(stderr, /^OB_INTERNAL: invalidate_thought failed/m);
    assert.match(stderr, /test_no_secret/, "the message names the constraint");
    assert.doesNotMatch(stderr, new RegExp(secret));
    assert.doesNotMatch(res.text, new RegExp(secret));
  } finally {
    await sql("ALTER TABLE thoughts DROP CONSTRAINT IF EXISTS test_no_secret");
  }
});

test("classifyError never reads err.detail", () => {
  const err = Object.assign(new Error('new row violates check constraint "x"'), {
    code: "23514",
    detail: "Failing row contains (secret content)",
  });
  const ob = classifyError(err);
  assert.equal(ob.code, "OB_INTERNAL");
  assert.doesNotMatch(ob.message, /secret/);
});

// --- Error codes and texts ---

test("classifyError maps connection errors, an old schema and other errors to codes", () => {
  assert.equal(classifyError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })).code, "OB_DB_UNAVAILABLE");
  assert.equal(classifyError(Object.assign(new Error("x"), { code: "08006" })).code, "OB_DB_UNAVAILABLE");
  assert.equal(classifyError(new Error("timeout exceeded when trying to connect")).code, "OB_DB_UNAVAILABLE");
  assert.equal(classifyError(Object.assign(new Error('column "scope" does not exist'), { code: "42703" })).code, "OB_SCHEMA_OLD");
  assert.equal(classifyError(new Error("boom")).code, "OB_INTERNAL");
  assert.equal(classifyError("not an error").code, "OB_INTERNAL");
  const own = new ObError("OB_VALIDATION", "bad");
  assert.equal(classifyError(own), own);
});

test("errorText starts with the code, says Nothing was stored for a capture, and links the docs", () => {
  const embedding = new ObError("OB_EMBEDDING_UNAVAILABLE", "The embedding call failed.", "Check Ollama.");
  assert.equal(
    errorText("capture_thought", embedding, false),
    "OB_EMBEDDING_UNAVAILABLE: Capture failed. The embedding call failed. Nothing was stored. Check Ollama. See docs/errors.md#ob_embedding_unavailable",
  );
  assert.doesNotMatch(errorText("search_brain", embedding, false), /Nothing was stored/);
  assert.equal(errorText("capture_thought", embedding, true), PUBLIC_ERROR_TEXT);
});

test("a capture error after the write can have started says that the result is unknown", () => {
  for (const code of ["OB_DB_UNAVAILABLE", "OB_INTERNAL"] as const) {
    const text = errorText("capture_thought", new ObError(code, "x."), false);
    assert.ok(text.includes(RESULT_UNKNOWN_TEXT), text);
    assert.doesNotMatch(text, /Nothing was stored/);
  }
});

test("classifyError keeps only the SQLSTATE and the constraint of a Postgres error", () => {
  const quoted = Object.assign(new Error('invalid input syntax for type bigint: "SECRET-VALUE"'), { code: "22P02" });
  assert.equal(classifyError(quoted).message, "Database error 22P02.");
  const check = Object.assign(new Error("new row violates check constraint"), { code: "23514", constraint: "thoughts_scope_check" });
  assert.equal(classifyError(check).message, "Database error 23514 (constraint thoughts_scope_check).");
  // A 5-letter Node code is not a SQLSTATE.
  assert.equal(classifyError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })).code, "OB_DB_UNAVAILABLE");
  assert.equal(classifyError(Object.assign(new Error("not permitted"), { code: "EPERM" })).message, "not permitted");
});

test("docs/errors.md has one anchor for each code", () => {
  const doc = readFileSync(join(import.meta.dirname, "..", "docs", "errors.md"), "utf8");
  for (const code of ERROR_CODES) {
    assert.match(doc, new RegExp(`^## ${code}$`, "m"), code);
  }
});

test("a database that is down gives OB_DB_UNAVAILABLE, and the public text has no detail", async () => {
  // Point the test pool at a port with no server. The name ends in _test, so the guard permits it.
  const saved = process.env.TEST_DATABASE_URL;
  await closePool();
  process.env.TEST_DATABASE_URL = "postgresql://u:p@localhost:1/down_test";
  const records: CallRecord[] = [];
  const ctx: RequestContext = { requestId: "r1", record: (r) => records.push(r) };
  try {
    const priv = await connectTools(PRIVATE, ctx);
    const pub = await connectTools(PUBLIC_READ, ctx);
    let a = { text: "", isError: false };
    let b = { text: "", isError: false };
    await captureStderr(async () => {
      a = await priv.call("brain_stats");
      b = await pub.call("brain_stats");
    });
    await priv.close();
    await pub.close();
    assert.equal(a.isError, true);
    assert.match(a.text, /^OB_DB_UNAVAILABLE: Stats failed\./);
    assert.equal(b.text, PUBLIC_ERROR_TEXT);
    assert.deepEqual(records, [
      { is_error: true, error_code: "OB_DB_UNAVAILABLE", degraded: false },
      { is_error: true, error_code: "OB_DB_UNAVAILABLE", degraded: false },
    ]);
  } finally {
    await closePool();
    if (saved === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = saved;
  }
});

test("ctx.record gets the values of a successful call", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const records: CallRecord[] = [];
  const tools = await connectTools(PRIVATE, { requestId: "r2", record: (r) => records.push(r) });
  try {
    await tools.call("brain_stats");
  } finally {
    await tools.close();
  }
  assert.deepEqual(records, [{ is_error: false, error_code: null, degraded: false }]);
});
