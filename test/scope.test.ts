// Tests of scope, the model filter, the length limits and the validation
// messages (task P5). They use the stub embedder and the test database.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, captureStderr, type ToolClient } from "./helpers/mcp.js";
import { closePool, countOtherModelRows, resolveDatabaseUrl, searchThoughts } from "../src/db.js";
import { setTestEmbedder, stubEmbedding } from "../src/embeddings.js";
import { PRIVATE, PUBLIC_READ, PUBLIC_CAPTURE, PUBLIC_ERROR_TEXT, MAX_TEXT, type DoorProfile } from "../src/tools.js";

const opts = dbTestOptions();

before(() => {
  process.env.EMBEDDING_PROVIDER = "stub";
});
afterEach(() => setTestEmbedder(null));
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

/** Connect to a profile, run fn, and close. */
async function withTools<T>(p: DoorProfile, fn: (t: ToolClient) => Promise<T>): Promise<T> {
  const tools = await connectTools(p);
  try {
    return await fn(tools);
  } finally {
    await tools.close();
  }
}

/** Capture one fact on the private door and fail the test if it fails. */
async function capture(t: ToolClient, content: string, scope: string): Promise<string> {
  const res = await t.call("capture_thought", { content, scope });
  assert.equal(res.isError, false, res.text);
  const id = /id: ([0-9a-f-]{36})/.exec(res.text)?.[1];
  assert.ok(id);
  return id;
}

/** The three facts of the scope tests, one for each scope. */
async function captureThree(): Promise<void> {
  await withTools(PRIVATE, async (t) => {
    await capture(t, "The furnace filter is 20x25x1", "house");
    await capture(t, "The sprint review is on Friday", "work");
    await capture(t, "Buy a birthday card for the neighbor", "general");
  });
}

const count = async () => Number((await sql<{ n: string }>("SELECT count(*)::text AS n FROM thoughts"))[0].n);

test("a capture stores the scope and the stub model, and the output shows the scope", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const res = await t.call("capture_thought", { content: "The furnace filter is 20x25x1", scope: "house" });
    assert.match(res.text, /scope: house/);
    const search = await t.call("search_brain", { query: "furnace filter", scope: "house" });
    assert.match(search.text, /· scope: house · id: /);
  });
  const rows = await sql("SELECT scope, embedding_model FROM thoughts");
  assert.deepEqual(rows, [{ scope: "house", embedding_model: "stub" }]);
});

test("each scope returns only its rows, and all returns each scope", opts, async () => {
  await prepareTestDatabase();
  await captureThree();
  await withTools(PRIVATE, async (t) => {
    const work = await t.call("search_brain", { query: "furnace filter", scope: "work" });
    assert.doesNotMatch(work.text, /furnace/);
    assert.match(work.text, /sprint review/);
    const house = await t.call("search_brain", { query: "birthday card", scope: "house" });
    assert.doesNotMatch(house.text, /birthday/);
    const all = await t.call("search_brain", { query: "anything", scope: "all" });
    for (const s of ["house", "work", "general"]) assert.match(all.text, new RegExp(`scope: ${s}`));
    const recent = await t.call("list_recent", { scope: "general" });
    assert.match(recent.text, /birthday/);
    assert.doesNotMatch(recent.text, /furnace|sprint/);
  });
});

test("a search or a list with no scope fails with the custom text", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const search = await t.call("search_brain", { query: "furnace" });
    assert.equal(search.isError, true);
    assert.match(search.text, /scope is required\. Use one of: house, work, general \(search and list also accept all\) \(OB_VALIDATION\)/);
    const list = await t.call("list_recent", {});
    assert.equal(list.isError, true);
    assert.match(list.text, /scope is required/);
  });
});

test("a capture with a scope outside the list fails and stores no row", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    for (const scope of ["garden", "all", undefined]) {
      const res = await t.call("capture_thought", { content: "A note", ...(scope ? { scope } : {}) });
      assert.equal(res.isError, true, String(scope));
      assert.match(res.text, /scope is required/);
    }
  });
  assert.equal(await count(), 0);
});

test("the public profile returns no work row and rejects scope work", opts, async () => {
  await prepareTestDatabase();
  await captureThree();
  await withTools(PUBLIC_READ, async (t) => {
    const all = await t.call("search_brain", { query: "sprint review", scope: "all" });
    assert.equal(all.isError, false);
    assert.doesNotMatch(all.text, /sprint|scope: work/);
    assert.match(all.text, /scope: house/);
    const list = await t.call("list_recent", { scope: "all" });
    assert.doesNotMatch(list.text, /sprint/);
    const work = await t.call("search_brain", { query: "sprint review", scope: "work" });
    assert.equal(work.isError, true);
    assert.match(work.text, /Use one of: house, general/);
  });
});

test("a public capture with scope work fails and stores no row", opts, async () => {
  await prepareTestDatabase();
  await withTools(PUBLIC_CAPTURE, async (t) => {
    const res = await t.call("capture_thought", { content: "A work note", scope: "work" });
    assert.equal(res.isError, true);
  });
  assert.equal(await count(), 0);
});

test("the public brain_stats counts 2 of 3 rows", opts, async () => {
  await prepareTestDatabase();
  await captureThree();
  const pub = await withTools(PUBLIC_READ, (t) => t.call("brain_stats"));
  assert.match(pub.text, /^Total thoughts: 2\n/);
  const priv = await withTools(PRIVATE, (t) => t.call("brain_stats"));
  assert.match(priv.text, /^Total thoughts: 3\n/);
});

test("content and query: 8192 characters pass, 8193 fail with the actual length, and empty fails", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const ok = await t.call("capture_thought", { content: "a".repeat(MAX_TEXT), scope: "general" });
    assert.equal(ok.isError, false, ok.text);
    const long = await t.call("capture_thought", { content: "a".repeat(MAX_TEXT + 1), scope: "general" });
    assert.equal(long.isError, true);
    assert.match(long.text, /content is too long: 8193 characters\. The limit is 8192 \(OB_VALIDATION\)/);
    const empty = await t.call("capture_thought", { content: "", scope: "general" });
    assert.equal(empty.isError, true);
    assert.match(empty.text, /content is empty/);
    const q = await t.call("search_brain", { query: "a".repeat(MAX_TEXT + 1), scope: "all" });
    assert.match(q.text, /query is too long: 8193 characters/);
    const q8192 = await t.call("search_brain", { query: "a".repeat(MAX_TEXT), scope: "all" });
    assert.equal(q8192.isError, false);
    const emptyQuery = await t.call("search_brain", { query: "", scope: "all" });
    assert.equal(emptyQuery.isError, true);
  });
  assert.equal(await count(), 1);
});

test("a source of 65 characters fails and stores no row", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const res = await t.call("capture_thought", { content: "A note", scope: "general", source: "s".repeat(65) });
    assert.equal(res.isError, true);
    assert.match(res.text, /source is too long: 65 characters\. The limit is 64/);
    const ok = await t.call("capture_thought", { content: "A note", scope: "general", source: "s".repeat(64) });
    assert.equal(ok.isError, false);
  });
  assert.equal(await count(), 1);
});

test("a row of another model is absent from the vector search and present in the list", opts, async () => {
  await prepareTestDatabase();
  const vec = `[${stubEmbedding("The water heater is 50 gallons").join(",")}]`;
  await sql("INSERT INTO thoughts (content, embedding, scope, embedding_model) VALUES ($1, $2::vector, 'house', 'nomic-embed-text')", [
    "The water heater is 50 gallons",
    vec,
  ]);
  await sql("INSERT INTO thoughts (content, embedding, scope) VALUES ('A row with no model', $1::vector, 'house')", [vec]);
  // The vector list: a query with no token, so only the vector list can return a row.
  const vectorOnly = await searchThoughts({ query: "???", embedding: stubEmbedding("???"), scopes: ["house"], model: "stub", limit: 10 });
  assert.deepEqual(vectorOnly, []);
  await withTools(PRIVATE, async (t) => {
    // The text list uses rows of each model (task P7), so the words still find the row.
    const search = await t.call("search_brain", { query: "water heater gallons", scope: "house" });
    assert.match(search.text, /water heater/);
    const list = await t.call("list_recent", { scope: "house" });
    assert.match(list.text, /water heater/);
  });
  assert.equal(await countOtherModelRows("stub"), 2);
  assert.equal(await countOtherModelRows("nomic-embed-text"), 1, "NULL counts as another model");
});

test("a capture with an embedder that fails gives OB_EMBEDDING_UNAVAILABLE and stores nothing", opts, async () => {
  await prepareTestDatabase();
  setTestEmbedder(async () => {
    throw new Error("connection refused");
  });
  let res = { text: "", isError: false };
  await captureStderr(async () => {
    res = await withTools(PRIVATE, (t) => t.call("capture_thought", { content: "A note", scope: "general" }));
  });
  assert.equal(res.isError, true);
  assert.match(res.text, /^OB_EMBEDDING_UNAVAILABLE: Capture failed\. .*Nothing was stored\./);
  assert.equal(await count(), 0);
});

test("a public capture error shows the fixed text only", opts, async () => {
  await prepareTestDatabase();
  setTestEmbedder(async () => {
    throw new Error("secret detail");
  });
  let res = { text: "", isError: false };
  await captureStderr(async () => {
    res = await withTools(PUBLIC_CAPTURE, (t) => t.call("capture_thought", { content: "A note", scope: "house" }));
  });
  assert.equal(res.text, PUBLIC_ERROR_TEXT);
});
