// Tests of supersedes and the source prefix rules (task P8). They use the
// stub embedder and the test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, captureStderr, type ToolClient } from "./helpers/mcp.js";
import { closePool, resolveDatabaseUrl } from "../src/db.js";
import { PRIVATE, PUBLIC_CAPTURE, RESULT_UNKNOWN_TEXT, type DoorProfile } from "../src/tools.js";

const opts = dbTestOptions();
const MISSING_ID = "00000000-0000-4000-8000-000000000000";

before(() => {
  process.env.EMBEDDING_PROVIDER = "stub";
});
after(closePool);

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

async function withTools<T>(p: DoorProfile, fn: (t: ToolClient) => Promise<T>): Promise<T> {
  const tools = await connectTools(p);
  try {
    return await fn(tools);
  } finally {
    await tools.close();
  }
}

/** Capture one fact and return its id. */
async function capture(t: ToolClient, args: Record<string, unknown>): Promise<string> {
  const res = await t.call("capture_thought", args);
  assert.equal(res.isError, false, res.text);
  return /id: ([0-9a-f-]{36})/.exec(res.text)![1];
}

/** Call a tool and keep the expected error line away from the test output. */
async function quietCall(t: ToolClient, name: string, args: Record<string, unknown>) {
  let res = { text: "", isError: false };
  await captureStderr(async () => {
    res = await t.call(name, args);
  });
  return res;
}

const rowCount = async () => Number((await sql<{ n: string }>("SELECT count(*)::text AS n FROM thoughts"))[0].n);

test("a capture with supersedes invalidates the old row and links it to the new row", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const oldId = await capture(t, { content: "The furnace filter is 16x25x1", scope: "house" });
    const res = await t.call("capture_thought", { content: "The furnace filter is 20x25x1", scope: "house", supersedes: oldId });
    assert.equal(res.isError, false, res.text);
    assert.match(res.text, new RegExp(`It replaces ${oldId}, which is now invalid`));
    const newId = /id: ([0-9a-f-]{36})/.exec(res.text)![1];
    const old = await sql<{ invalidated_at: Date | null; superseded_by: string | null }>(
      "SELECT invalidated_at, superseded_by FROM thoughts WHERE id = $1",
      [oldId],
    );
    assert.ok(old[0].invalidated_at);
    assert.equal(old[0].superseded_by, newId);
  });
});

test("a superseded row is absent from the vector list and from the text list", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const oldContent = "The furnace filter is 16x25x1";
    const oldId = await capture(t, { content: oldContent, scope: "house" });
    await capture(t, { content: "The furnace filter is 20x25x1", scope: "house", supersedes: oldId });
    // The exact old text: rank 1 in the vector list, and a substring match for 16x25x1.
    const res = await t.call("search_brain", { query: oldContent, scope: "house" });
    assert.doesNotMatch(res.text, new RegExp(oldId));
    assert.match(res.text, /20x25x1/);
  });
});

test("an unknown supersedes id gives OB_SUPERSEDE_NOT_FOUND and stores nothing", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const res = await quietCall(t, "capture_thought", { content: "A new fact", scope: "house", supersedes: MISSING_ID });
    assert.equal(res.isError, true);
    assert.match(res.text, /^OB_SUPERSEDE_NOT_FOUND: Capture failed\./);
    assert.match(res.text, new RegExp(MISSING_ID));
    assert.match(res.text, /Nothing was stored\./);
    assert.match(res.text, /Run search_brain to find the current fact, then try again with its id\./);
  });
  assert.equal(await rowCount(), 0);
});

test("an invalid supersedes row gives OB_SUPERSEDE_INVALID with the id of the replacement", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const a = await capture(t, { content: "Fact A", scope: "house" });
    const b = await capture(t, { content: "Fact B", scope: "house", supersedes: a });
    const res = await quietCall(t, "capture_thought", { content: "Fact C", scope: "house", supersedes: a });
    assert.equal(res.isError, true);
    assert.match(res.text, /^OB_SUPERSEDE_INVALID: /);
    assert.match(res.text, new RegExp(`already invalid, replaced by ${b}`));
    assert.match(res.text, /Nothing was stored\./);
    // A row that invalidate_thought made invalid has no replacement.
    const d = await capture(t, { content: "Fact D", scope: "house" });
    await t.call("invalidate_thought", { id: d });
    const res2 = await quietCall(t, "capture_thought", { content: "Fact E", scope: "house", supersedes: d });
    assert.match(res2.text, new RegExp(`${d} to replace is already invalid\\.`));
  });
  assert.equal(await rowCount(), 3);
});

test("a supersede that loses a race gives OB_SUPERSEDE_CONFLICT and stores nothing", opts, async () => {
  await prepareTestDatabase();
  const oldId = await withTools(PRIVATE, (t) => capture(t, { content: "Fact A", scope: "house" }));
  // A second connection holds a lock on the old row, so the capture waits at its UPDATE.
  const blocker = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("UPDATE thoughts SET updated_at = now() WHERE id = $1", [oldId]);
    const tools = await connectTools(PRIVATE);
    const pending = quietCall(tools, "capture_thought", { content: "Fact B", scope: "house", supersedes: oldId });
    // Wait until the capture waits for the lock, then invalidate the row and release the lock.
    // If the capture never waits, the test fails here with a clear message, not later.
    let seen = false;
    for (let i = 0; i < 250 && !seen; i++) {
      const waiting = await sql<{ n: string }>(
        "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE thoughts%'",
      );
      seen = waiting[0].n !== "0";
      if (!seen) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(seen, "the capture never waited on the row lock");
    await blocker.query("UPDATE thoughts SET invalidated_at = now() WHERE id = $1", [oldId]);
    await blocker.query("COMMIT");
    const res = await pending;
    await tools.close();
    assert.equal(res.isError, true);
    assert.match(res.text, /^OB_SUPERSEDE_CONFLICT: Capture failed\. Another capture replaced the fact .*; read it first\. Nothing was stored\./);
    assert.doesNotMatch(res.text, /try again/);
  } finally {
    await blocker.end();
  }
  assert.equal(await rowCount(), 1);
});

test("two parallel captures that supersede the same row give one success and one error", opts, async () => {
  await prepareTestDatabase();
  const oldId = await withTools(PRIVATE, (t) => capture(t, { content: "Fact A", scope: "house" }));
  const [t1, t2] = await Promise.all([connectTools(PRIVATE), connectTools(PRIVATE)]);
  let results: Array<{ text: string; isError: boolean }> = [];
  await captureStderr(async () => {
    results = await Promise.all([
      t1.call("capture_thought", { content: "Fact B1", scope: "house", supersedes: oldId }),
      t2.call("capture_thought", { content: "Fact B2", scope: "house", supersedes: oldId }),
    ]);
  });
  await t1.close();
  await t2.close();
  assert.equal(results.filter((r) => !r.isError).length, 1, JSON.stringify(results));
  const failed = results.find((r) => r.isError)!;
  assert.match(failed.text, /^OB_SUPERSEDE_(CONFLICT|INVALID): /);
  assert.equal(await rowCount(), 2, "the old row and one new row");
});

test("a supersede of a row with another scope fails with OB_VALIDATION and changes nothing", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const oldId = await capture(t, { content: "Fact A", scope: "house" });
    const res = await quietCall(t, "capture_thought", { content: "Fact B", scope: "work", supersedes: oldId });
    assert.equal(res.isError, true);
    assert.match(res.text, /^OB_VALIDATION: .*has scope house.*Nothing was stored\./);
    // The next step gives both ways, so a client does not put a private fact back into the old scope.
    assert.match(
      res.text,
      /If the old scope is correct, capture it again with scope house\. To change the scope, capture the new fact with no supersedes, then call invalidate_thought with the old id\./,
    );
    const old = await sql<{ invalidated_at: Date | null }>("SELECT invalidated_at FROM thoughts WHERE id = $1", [oldId]);
    assert.equal(old[0].invalidated_at, null);
  });
  assert.equal(await rowCount(), 1);
});

test("a failed insert leaves the old row valid", opts, async () => {
  await prepareTestDatabase();
  const oldId = await withTools(PRIVATE, (t) => capture(t, { content: "Fact A", scope: "house" }));
  await sql("ALTER TABLE thoughts ADD CONSTRAINT test_fail_insert CHECK (content <> 'FAIL ME')");
  try {
    await withTools(PRIVATE, async (t) => {
      const res = await quietCall(t, "capture_thought", { content: "FAIL ME", scope: "house", supersedes: oldId });
      assert.equal(res.isError, true);
      // 23514 is OB_INTERNAL: the text says that the result is unknown.
      assert.ok(res.text.includes(RESULT_UNKNOWN_TEXT), res.text);
    });
  } finally {
    await sql("ALTER TABLE thoughts DROP CONSTRAINT IF EXISTS test_fail_insert");
  }
  const old = await sql<{ invalidated_at: Date | null }>("SELECT invalidated_at FROM thoughts WHERE id = $1", [oldId]);
  assert.equal(old[0].invalidated_at, null);
  assert.equal(await rowCount(), 1);
});

test("a supersedes value that is not a UUID fails validation", opts, async () => {
  await prepareTestDatabase();
  const res = await withTools(PRIVATE, (t) => t.call("capture_thought", { content: "Fact", scope: "house", supersedes: "abc" }));
  assert.equal(res.isError, true);
  assert.match(res.text, /supersedes must be the id \(a UUID\) of a stored fact \(OB_VALIDATION\)/);
});

test("the public capture has no supersedes: a call that sends it stores nothing and invalidates nothing", opts, async () => {
  await prepareTestDatabase();
  const oldId = await withTools(PRIVATE, (t) => capture(t, { content: "Fact A", scope: "house" }));
  await withTools(PUBLIC_CAPTURE, async (t) => {
    const tool = (await t.client.listTools()).tools.find((x) => x.name === "capture_thought")!;
    assert.ok(!("supersedes" in (tool.inputSchema.properties ?? {})));
    const res = await t.call("capture_thought", { content: "Fact B", scope: "house", supersedes: oldId });
    assert.equal(res.isError, true);
  });
  const rows = await sql<{ n: string; valid: string }>(
    "SELECT count(*)::text AS n, count(*) FILTER (WHERE invalidated_at IS NULL)::text AS valid FROM thoughts",
  );
  assert.deepEqual(rows[0], { n: "1", valid: "1" });
});

test("public source prefix: the client value follows public:, and no value stores public:unknown", opts, async () => {
  await prepareTestDatabase();
  await withTools(PUBLIC_CAPTURE, async (t) => {
    await capture(t, { content: "Fact A", scope: "house", source: "private" });
    await capture(t, { content: "Fact B", scope: "house" });
    const long = await t.call("capture_thought", { content: "Fact C", scope: "house", source: "s".repeat(65) });
    assert.equal(long.isError, true);
  });
  const rows = await sql<{ source: string }>("SELECT source FROM thoughts ORDER BY content");
  assert.deepEqual(rows.map((r) => r.source), ["public:private", "public:unknown"]);
});

test("with no prefix, a source that starts with public: fails, with no regard to case or outer spaces", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    for (const source of ["public:x", "Public:x", " public:x", "PUBLIC:"]) {
      const res = await t.call("capture_thought", { content: "Fact", scope: "house", source });
      assert.equal(res.isError, true, source);
      assert.match(res.text, /source must not start with public: on this door/);
    }
    await capture(t, { content: "Fact", scope: "house", source: "my-public:x" });
  });
  assert.equal(await rowCount(), 1);
});
