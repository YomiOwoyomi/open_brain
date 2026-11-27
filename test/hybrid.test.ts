// Tests of the hybrid search (task P7). They use the stub embedder and the
// test database. The stub gives each text a random-looking vector, so the
// vector rank of a row is not related to its words. A part number must be
// the first result for each vector rank.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, captureStderr, type ToolClient } from "./helpers/mcp.js";
import { closePool, resolveDatabaseUrl, searchThoughts } from "../src/db.js";
import { setTestEmbedder, stubEmbedding } from "../src/embeddings.js";
import { PRIVATE, DEGRADED_NOTE, type CallRecord } from "../src/tools.js";

const opts = dbTestOptions();

before(() => {
  process.env.EMBEDDING_PROVIDER = "stub";
});
afterEach(() => setTestEmbedder(null));
after(closePool);

/** Insert rows with the stub vector of each text, and return their ids in order. */
async function insertRows(rows: Array<{ content: string; scope?: string }>): Promise<string[]> {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    const ids: string[] = [];
    for (const r of rows) {
      const res = await client.query<{ id: string }>(
        "INSERT INTO thoughts (content, embedding, scope, embedding_model) VALUES ($1, $2::vector, $3, 'stub') RETURNING id",
        [r.content, `[${stubEmbedding(r.content).join(",")}]`, r.scope ?? "house"],
      );
      ids.push(res.rows[0].id);
    }
    return ids;
  } finally {
    await client.end();
  }
}

/** The ids in a search_brain result text, in order. */
function idsOf(text: string): string[] {
  return [...text.matchAll(/id: ([0-9a-f-]{36})/g)].map((m) => m[1]);
}

async function search(t: ToolClient, query: string, scope = "house", limit = 10) {
  const res = await t.call("search_brain", { query, scope, limit });
  assert.equal(res.isError, false, res.text);
  return res;
}

/** The target and 3 competitor rows that share common words with the questions. */
const COMPETITORS = [
  "The furnace filter in the attic was replaced last spring",
  "Check the size of the fridge water filter every six months",
  "What size is the furnace in the basement? It is large",
];

test("a part number alone is the first result", opts, async () => {
  await prepareTestDatabase();
  const [target] = await insertRows([{ content: "The furnace filter size is 20x25x1" }, ...COMPETITORS.map((content) => ({ content }))]);
  const tools = await connectTools(PRIVATE);
  try {
    assert.equal(idsOf((await search(tools, "20x25x1")).text)[0], target);
  } finally {
    await tools.close();
  }
});

test("a part number in a full question is the first result, also with an apostrophe", opts, async () => {
  await prepareTestDatabase();
  const [target] = await insertRows([{ content: "The furnace filter size is 20x25x1" }, ...COMPETITORS.map((content) => ({ content }))]);
  const tools = await connectTools(PRIVATE);
  try {
    assert.equal(idsOf((await search(tools, "What size is the furnace filter, 20x25x1?")).text)[0], target);
    assert.equal(idsOf((await search(tools, "What's the size of 20x25x1?")).text)[0], target);
  } finally {
    await tools.close();
  }
});

test("a part number with a hyphen and a slash is the first result", opts, async () => {
  await prepareTestDatabase();
  const [target] = await insertRows([
    { content: "The fridge water filter part is WF-2000/B" },
    { content: "The fridge water filter is in the lower grille" },
    { content: "Order a water filter for the fridge" },
    { content: "The fridge part list is in the drawer" },
  ]);
  const tools = await connectTools(PRIVATE);
  try {
    assert.equal(idsOf((await search(tools, "Which fridge water filter part is WF-2000/B?")).text)[0], target);
    assert.equal(idsOf((await search(tools, "WF-2000/B")).text)[0], target);
  } finally {
    await tools.close();
  }
});

test("the longest part token comes first among substring matches", opts, async () => {
  await prepareTestDatabase();
  const [short, long] = await insertRows([{ content: "Bolt size 123 mm" }, { content: "Bolt part 123-456 mm" }]);
  const order = await searchThoughts({ query: "123-456 123", embedding: null, scopes: ["house"], model: "stub", limit: 10 });
  assert.deepEqual(order.map((r) => r.id), [long, short]);
});

test("% and _ in a part token are not wildcards", opts, async () => {
  await prepareTestDatabase();
  // Without the escape, the pattern A_1%2 would also match AB1x2.
  const [target, other] = await insertRows([{ content: "code A_1%2 here" }, { content: "code AB1x2 here" }]);
  const rows = await searchThoughts({ query: "A_1%2", embedding: null, scopes: ["house"], model: "stub", limit: 10 });
  assert.ok(rows.some((r) => r.id === target));
  assert.ok(!rows.some((r) => r.id === other), "AB1x2 must not be a match");
});

test("a query with no letter and no digit gives no error and returns the vector order", opts, async () => {
  await prepareTestDatabase();
  await insertRows([{ content: "one" }, { content: "two" }, { content: "three" }]);
  const tools = await connectTools(PRIVATE);
  try {
    const res = await search(tools, "?!");
    const vectorOnly = await searchThoughts({ query: "", embedding: stubEmbedding("?!"), scopes: ["house"], model: "stub", limit: 10 });
    assert.deepEqual(idsOf(res.text), vectorOnly.map((r) => r.id));
    assert.equal(idsOf(res.text).length, 3);
  } finally {
    await tools.close();
  }
});

test("a question with no part token and many stop words returns the row that the vector list ranks first", opts, async () => {
  await prepareTestDatabase();
  const question = "what is the paint colour of the bedroom";
  // The stub vector of the question equals the vector of this row, so the vector list ranks it first.
  const [target] = await insertRows([
    { content: question },
    { content: "The paint colour of the bedroom and the paint colour of the bedroom closet" },
    { content: "The bedroom is upstairs" },
  ]);
  const tools = await connectTools(PRIVATE);
  try {
    assert.equal(idsOf((await search(tools, question)).text)[0], target);
  } finally {
    await tools.close();
  }
});

test("200 work rows and 3 house rows: a house search returns the 3 rows", opts, async () => {
  await prepareTestDatabase();
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    const values: string[] = [];
    const params: unknown[] = [];
    for (let i = 0; i < 200; i++) {
      params.push(`work note ${i}`, `[${stubEmbedding(`work note ${i}`).join(",")}]`);
      values.push(`($${params.length - 1}, $${params.length}::vector, 'work', 'stub')`);
    }
    await client.query(`INSERT INTO thoughts (content, embedding, scope, embedding_model) VALUES ${values.join(",")}`, params);
  } finally {
    await client.end();
  }
  const house = await insertRows([{ content: "house a" }, { content: "house b" }, { content: "house c" }]);
  // No part token and no word token: only the vector list can find the rows.
  const rows = await searchThoughts({ query: "???", embedding: stubEmbedding("???"), scopes: ["house"], model: "stub", limit: 10 });
  assert.deepEqual(rows.map((r) => r.id).sort(), [...house].sort());
});

test("the degraded search returns the text matches with the note, and records degraded", opts, async () => {
  await prepareTestDatabase();
  const [target] = await insertRows([{ content: "The furnace filter size is 20x25x1" }, { content: "Unrelated row" }]);
  setTestEmbedder(async () => {
    throw new Error("Ollama is down");
  });
  const records: CallRecord[] = [];
  const tools = await connectTools(PRIVATE, { requestId: "r", record: (r) => records.push(r) });
  let res = { text: "", isError: false };
  const stderr = await captureStderr(async () => {
    res = await tools.call("search_brain", { query: "20x25x1", scope: "house" });
  });
  await tools.close();
  assert.equal(res.isError, false);
  assert.ok(res.text.startsWith(DEGRADED_NOTE), res.text);
  assert.deepEqual(idsOf(res.text), [target]);
  assert.deepEqual(records, [{ is_error: false, error_code: null, degraded: true }]);
  assert.match(stderr, /^OB_EMBEDDING_UNAVAILABLE: search_brain is degraded/m);
});

test("an embedder that never resolves: the search is degraded after the timeout, and a capture fails", opts, async () => {
  await prepareTestDatabase();
  const [target] = await insertRows([{ content: "The furnace filter size is 20x25x1" }]);
  setTestEmbedder(() => new Promise<number[]>(() => {}), 50);
  const tools = await connectTools(PRIVATE);
  let s = { text: "", isError: false };
  let c = { text: "", isError: false };
  await captureStderr(async () => {
    s = await tools.call("search_brain", { query: "furnace filter", scope: "house" });
    c = await tools.call("capture_thought", { content: "A new fact", scope: "house" });
  });
  await tools.close();
  assert.ok(s.text.startsWith(DEGRADED_NOTE));
  assert.deepEqual(idsOf(s.text), [target]);
  assert.equal(c.isError, true);
  assert.match(c.text, /^OB_EMBEDDING_UNAVAILABLE: Capture failed\..*Nothing was stored\./);
});

test("a degraded search with no searchable word says so", opts, async () => {
  await prepareTestDatabase();
  setTestEmbedder(async () => {
    throw new Error("down");
  });
  const tools = await connectTools(PRIVATE);
  let res = { text: "", isError: false };
  await captureStderr(async () => {
    res = await tools.call("search_brain", { query: "what is the", scope: "all" });
  });
  await tools.close();
  assert.equal(res.text, `${DEGRADED_NOTE}\n\nNo searchable word in the query.`);
});

test("the limit of 50 is filled from candidate lists of max(20, limit)", opts, async () => {
  await prepareTestDatabase();
  await insertRows(Array.from({ length: 60 }, (_, i) => ({ content: `row ${i}` })));
  const tools = await connectTools(PRIVATE);
  try {
    assert.equal(idsOf((await search(tools, "anything", "house", 50)).text).length, 50);
  } finally {
    await tools.close();
  }
});
