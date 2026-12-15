// Tests that the test-analyst review of PR 2 asked for: rollback and pool
// health, a lost connection, the HNSW scope rule, an old schema, unusual
// queries, the order of a degraded search, and the "result is unknown" text
// on real failures. They use the stub embedder and the test database.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, captureStderr, type ToolClient } from "./helpers/mcp.js";
import { closePool, listRecentThoughts, resolveDatabaseUrl, searchThoughts } from "../src/db.js";
import { setTestEmbedder, stubEmbedding } from "../src/embeddings.js";
import { PRIVATE, RESULT_UNKNOWN_TEXT } from "../src/tools.js";

const opts = dbTestOptions();
const ROOT = join(import.meta.dirname, "..");
const MISSING_ID = "00000000-0000-4000-8000-000000000000";

before(() => {
  process.env.EMBEDDING_PROVIDER = "stub";
});
afterEach(() => setTestEmbedder(null));
after(closePool);

/** Run one SQL statement on the test database with its own connection. */
async function sql<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

/** Insert rows with the stub vector of each text, and return their ids in order. */
/** Run the setup statements and then one query in the same connection, so a SET applies to the query. */
async function sqlInOneSession<T extends pg.QueryResultRow>(setup: string[], text: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    for (const statement of setup) await client.query(statement);
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}

async function insertRows(rows: Array<{ content: string; scope?: string }>): Promise<string[]> {
  const ids: string[] = [];
  for (const r of rows) {
    const res = await sql<{ id: string }>(
      "INSERT INTO thoughts (content, embedding, scope, embedding_model) VALUES ($1, $2::vector, $3, 'stub') RETURNING id",
      [r.content, `[${stubEmbedding(r.content).join(",")}]`, r.scope ?? "house"],
    );
    ids.push(res[0].id);
  }
  return ids;
}

/** Call a tool and keep the expected error line away from the test output. */
async function quietCall(t: ToolClient, name: string, args: Record<string, unknown> = {}) {
  let res = { text: "", isError: false };
  await captureStderr(async () => {
    res = await t.call(name, args);
  });
  return res;
}

const rowCount = async () => (await sql<{ n: number }>("SELECT count(*)::int AS n FROM thoughts"))[0].n;

/** The vector query of searchThoughts, with no index rule: the query that the HNSW index can answer. */
const RAW_VECTOR_QUERY = `SELECT id FROM thoughts
  WHERE invalidated_at IS NULL AND scope = ANY($2::text[]) AND embedding_model = $3
  ORDER BY embedding <=> $1::vector LIMIT $4`;

// --- 1. Rollback keeps the pool clients usable ---

test("a failed vector query rolls back, so the pool clients stay usable", opts, async () => {
  await prepareTestDatabase();
  await insertRows([{ content: "The furnace filter is 20x25x1" }]);
  // 1536 values against a 768-value column: the query fails inside the transaction.
  const bad = new Array(1536).fill(0.1);
  for (let i = 0; i < 6; i++) {
    await assert.rejects(searchThoughts({ query: "furnace", embedding: bad, scopes: ["house"], model: "stub", limit: 10 }));
  }
  // More calls than the pool size (5). A client left in an aborted transaction would fail with 25P02.
  for (let i = 0; i < 6; i++) assert.equal((await listRecentThoughts(["house"], 10)).length, 1);
});

test("a failed supersede rolls back, so the next capture commits", opts, async () => {
  await prepareTestDatabase();
  const t = await connectTools(PRIVATE);
  try {
    const res = await quietCall(t, "capture_thought", { content: "Fact B", scope: "house", supersedes: MISSING_ID });
    assert.match(res.text, /^OB_SUPERSEDE_NOT_FOUND/);
    const ok = await t.call("capture_thought", { content: "Fact C", scope: "house" });
    assert.equal(ok.isError, false, ok.text);
    // A separate connection sees the row only if the capture committed (not inside an open transaction).
    assert.equal(await rowCount(), 1);
  } finally {
    await t.close();
  }
});

// --- 2. A lost connection ---

test("a lost connection in a supersede gives OB_DB_UNAVAILABLE, the result is unknown, and the pool recovers", opts, async () => {
  await prepareTestDatabase();
  const t = await connectTools(PRIVATE);
  const oldRes = await t.call("capture_thought", { content: "Fact A", scope: "house" });
  const oldId = /id: ([0-9a-f-]{36})/.exec(oldRes.text)![1];
  const blocker = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("UPDATE thoughts SET updated_at = now() WHERE id = $1", [oldId]);
    const pending = quietCall(t, "capture_thought", { content: "Fact B", scope: "house", supersedes: oldId });
    // Wait until the capture waits for the row lock, then end its connection.
    let pid: number | null = null;
    for (let i = 0; i < 250 && pid === null; i++) {
      const rows = await sql<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE thoughts%'",
      );
      if (rows.length > 0) pid = rows[0].pid;
      else await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(pid !== null, "the capture never waited on the row lock");
    await sql("SELECT pg_terminate_backend($1)", [pid]);
    await blocker.query("ROLLBACK");
    const res = await pending;
    assert.match(res.text, /^OB_DB_UNAVAILABLE: Capture failed\./);
    assert.ok(res.text.includes(RESULT_UNKNOWN_TEXT), res.text);
    assert.doesNotMatch(res.text, /Nothing was stored/);
  } finally {
    await blocker.end();
  }
  // The old row only, and still valid: the new row was in the lost transaction.
  const rows = await sql<{ valid: boolean }>("SELECT invalidated_at IS NULL AS valid FROM thoughts");
  assert.deepEqual(rows, [{ valid: true }]);
  // The pool works again, also after more calls than its size.
  for (let i = 0; i < 6; i++) assert.equal((await t.call("brain_stats")).isError, false);
  await t.close();
});

// --- 3. The HNSW scope rule ---

test("2000 work rows and 3 house rows with stale statistics: the index alone loses house rows, and a house search returns all 3", opts, async () => {
  await prepareTestDatabase();
  // The vectors are placed so that the HNSW result does not depend on chance:
  //   - Each of the 2000 rows is the query vector plus a small random change,
  //     so these rows are the nearest neighbors of the query.
  //   - The 3 house rows are the negative of the query vector: the farthest
  //     points (cosine distance 2). The index scan (ef_search 40 candidates)
  //     never reaches them, but an exact scan finds them.
  // g*0 ties each array to its row, so each row gets its own small change.
  const query = stubEmbedding("???");
  const queryText = `{${query.join(",")}}`;
  // The rows start as house, and ANALYZE records that house is common.
  await sql(
    `INSERT INTO thoughts (content, embedding, scope, embedding_model)
     SELECT 'note ' || g,
            (SELECT array_agg(q.v + (random() - 0.5) * 0.02 + g * 0 ORDER BY q.i)
               FROM unnest($1::float8[]) WITH ORDINALITY AS q(v, i))::vector,
            'house', 'stub'
     FROM generate_series(1, 2000) AS g`,
    [queryText],
  );
  await sql("ANALYZE thoughts");
  // Then almost all rows move to work. The statistics are now stale (as after a bulk change
  // before autovacuum runs), so the planner expects many house rows and picks the HNSW index.
  await sql("UPDATE thoughts SET scope = 'work'");
  const far = `[${query.map((v) => -v).join(",")}]`;
  const house: string[] = [];
  for (const content of ["house a", "house b", "house c"]) {
    const res = await sql<{ id: string }>(
      "INSERT INTO thoughts (content, embedding, scope, embedding_model) VALUES ($1, $2::vector, 'house', 'stub') RETURNING id",
      [content, far],
    );
    house.push(res[0].id);
  }
  const args = [`[${query.join(",")}]`, ["house"], "stub", 20];
  // Precondition: with index scans on, the planner uses HNSW, which filters after its scan.
  const plan = (await sql<{ "QUERY PLAN": string }>(`EXPLAIN ${RAW_VECTOR_QUERY}`, args)).map((r) => r["QUERY PLAN"]).join("\n");
  assert.match(plan, /thoughts_embedding_idx/, "precondition: the planner must use the HNSW index");
  // pgvector 1.0 turns on the iterative index scan by default (hnsw.iterative_scan
  // = strict_order): the index then scans on until enough rows match the filter,
  // so it does not lose rows. pgvector 0.8 has it off by default. The precondition
  // shows the plain filter-after-scan behavior, so it turns the iterative scan off
  // in its own connection. (In 0.8 the name is a placeholder until the extension
  // loads, and Postgres accepts SET for it.) The search below does not depend on
  // this setting: it turns index scans off and scans each row.
  const indexOnly = await sqlInOneSession<{ id: string }>(["SET hnsw.iterative_scan = off"], RAW_VECTOR_QUERY, args);
  assert.ok(indexOnly.length < 3, "precondition: the index alone must lose house rows");
  // The search turns index scans off, so it returns all 3 house rows.
  const rows = await searchThoughts({ query: "???", embedding: stubEmbedding("???"), scopes: ["house"], model: "stub", limit: 10 });
  assert.deepEqual(rows.map((r) => r.id).sort(), [...house].sort());
});

test("a search with no searchable word returns the order of an independent vector query", opts, async () => {
  await prepareTestDatabase();
  await insertRows([{ content: "one" }, { content: "two" }, { content: "three" }, { content: "four" }]);
  const query = "?!";
  const expected = (await sql<{ id: string }>(RAW_VECTOR_QUERY, [`[${stubEmbedding(query).join(",")}]`, ["house"], "stub", 10])).map((r) => r.id);
  const t = await connectTools(PRIVATE);
  try {
    const res = await t.call("search_brain", { query, scope: "house" });
    assert.deepEqual([...res.text.matchAll(/id: ([0-9a-f-]{36})/g)].map((m) => m[1]), expected);
  } finally {
    await t.close();
  }
});

// --- 4. An old schema ---

test("each tool on a version-0 database gives OB_SCHEMA_OLD with the migrate step", opts, async () => {
  try {
    await sql("DROP TABLE IF EXISTS thoughts, schema_migrations");
    await sql(readFileSync(join(ROOT, "schema-ollama.sql"), "utf8"));
    const t = await connectTools(PRIVATE);
    try {
      for (const [name, args] of [
        ["capture_thought", { content: "x", scope: "house" }],
        ["search_brain", { query: "x", scope: "all" }],
        ["list_recent", { scope: "all" }],
        ["brain_stats", {}],
      ] as const) {
        const res = await quietCall(t, name, args);
        assert.match(res.text, /^OB_SCHEMA_OLD: .*Run: npm run migrate/, name);
        if (name === "capture_thought") {
          assert.match(res.text, /Nothing was stored\./);
          assert.ok(!res.text.includes(RESULT_UNKNOWN_TEXT));
        }
      }
    } finally {
      await t.close();
    }
  } finally {
    await sql("DROP TABLE IF EXISTS thoughts, schema_migrations");
    await prepareTestDatabase();
  }
});

// --- 5. Unusual queries ---

test("unusual queries never break the text or vector SQL, and a backslash is literal", opts, async () => {
  await prepareTestDatabase();
  // Without the escape of the backslash, the pattern of the query would also match the second row.
  const [target] = await insertRows([{ content: "path C:\\dir\\AB12 here" }, { content: "path C:dirAB12 here" }]);
  const queries = [
    "C:\\dir\\AB12",
    "a&b|c!d:*e<->f (g) 'h'",
    "'; DROP TABLE thoughts; --",
    "日本語のテスト123",
    "１２３４ ５６７８",
    `e${String.fromCharCode(0x301)}te${String.fromCharCode(0x301)} 2024`,
    "x".repeat(8192),
    Array.from({ length: 500 }, (_, i) => `w${i}`).join(" "),
  ];
  for (const q of queries) {
    await searchThoughts({ query: q, embedding: null, scopes: ["house"], model: "stub", limit: 10 });
    await searchThoughts({ query: q, embedding: stubEmbedding(q), scopes: ["house"], model: "stub", limit: 10 });
  }
  assert.equal(await rowCount(), 2);
  const rows = await searchThoughts({ query: "C:\\dir\\AB12", embedding: null, scopes: ["house"], model: "stub", limit: 10 });
  assert.equal(rows[0].id, target);
});

// --- 6. The order of a degraded search ---

test("a degraded search gives substring matches newest first, then full-text matches", opts, async () => {
  await prepareTestDatabase();
  const [old, newer, words] = await insertRows([
    { content: "Old note 20x25x1" },
    { content: "New note 20x25x1" },
    { content: "The furnace filter is in the attic" },
  ]);
  await sql("UPDATE thoughts SET created_at = now() - interval '1 day' WHERE id = $1", [old]);
  const rows = await searchThoughts({ query: "furnace filter 20x25x1", embedding: null, scopes: ["house"], model: "stub", limit: 10 });
  assert.deepEqual(rows.map((r) => r.id), [newer, old, words]);
});

test("stop words do not match rows in the text list", opts, async () => {
  await prepareTestDatabase();
  const [target] = await insertRows([{ content: "The paint colour is sage green" }, { content: "What is the plan? It is the one for the day." }]);
  // A text-only search: a row that shares only stop words with the query must not match.
  const rows = await searchThoughts({ query: "what is the paint colour", embedding: null, scopes: ["house"], model: "stub", limit: 10 });
  assert.deepEqual(rows.map((r) => r.id), [target]);
});

// --- 10. "The result is unknown" on real failures ---

test("a capture on a database that is down says that the result is unknown", async () => {
  const saved = process.env.TEST_DATABASE_URL;
  await closePool();
  process.env.TEST_DATABASE_URL = "postgresql://u:p@localhost:1/down_test";
  setTestEmbedder(async (text) => stubEmbedding(text));
  try {
    const t = await connectTools(PRIVATE);
    const res = await quietCall(t, "capture_thought", { content: "A fact", scope: "house" });
    await t.close();
    assert.match(res.text, /^OB_DB_UNAVAILABLE: Capture failed\./);
    assert.ok(res.text.includes(RESULT_UNKNOWN_TEXT), res.text);
    assert.doesNotMatch(res.text, /Nothing was stored/);
  } finally {
    await closePool();
    if (saved === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = saved;
  }
});
