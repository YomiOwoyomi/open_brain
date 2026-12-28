// Tests of scope, the model filter, the length limits and the validation
// messages (task P5). They use the stub embedder and the test database.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools, captureStderr, type ToolClient } from "./helpers/mcp.js";
import { closePool, countOtherModelRows, resolveDatabaseUrl, searchThoughts } from "../src/db.js";
import { setTestEmbedder, stubEmbedding } from "../src/embeddings.js";
import { PRIVATE, PUBLIC_READ, PUBLIC_CAPTURE, PUBLIC_ERROR_TEXT, MAX_TEXT, MAX_NOTE_WORDS, SCOPES, STDIO, type DoorProfile, type Scope } from "../src/tools.js";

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

/** The facts of the scope tests: one for each value of SCOPES (the type makes a missing one a compile error). */
const FACTS: Record<Scope, string> = {
  house: "The furnace filter is 20x25x1",
  work: "The sprint review is on Friday",
  career: "The interview with Company A is on Monday",
  personal: "The dentist visit is in March",
  general: "Buy a birthday card for the neighbor",
};

/** Store each fact of FACTS through the private door. */
async function captureEachScope(): Promise<void> {
  await withTools(PRIVATE, async (t) => {
    for (const s of SCOPES) await capture(t, FACTS[s], s);
  });
}

/** The scopes of the rows in a search or list result, one for each row. */
const scopesIn = (text: string) => [...text.matchAll(/· scope: (\w+) · id: /g)].map((m) => m[1]).sort();

/** The scopes that the public doors refuse. */
const NOT_PUBLIC = ["work", "career", "personal"];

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
  await captureEachScope();
  await withTools(PRIVATE, async (t) => {
    const work = await t.call("search_brain", { query: "furnace filter", scope: "work" });
    assert.doesNotMatch(work.text, /furnace/);
    assert.match(work.text, /sprint review/);
    const house = await t.call("search_brain", { query: "birthday card", scope: "house" });
    assert.doesNotMatch(house.text, /birthday/);
    // Each scope alone returns its one row, and the query words of another scope change nothing.
    for (const s of SCOPES) {
      const one = await t.call("search_brain", { query: "furnace interview dentist", scope: s });
      assert.deepEqual(scopesIn(one.text), [s]);
      assert.ok(one.text.includes(FACTS[s]), one.text);
      assert.deepEqual(scopesIn((await t.call("list_recent", { scope: s })).text), [s]);
    }
    const all = await t.call("search_brain", { query: "anything", scope: "all" });
    assert.deepEqual(scopesIn(all.text), [...SCOPES].sort());
    assert.deepEqual(scopesIn((await t.call("list_recent", { scope: "all" })).text), [...SCOPES].sort());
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
    assert.match(search.text, /scope is required\. Use one of: house, work, career, personal, general \(search and list also accept all\) \(OB_VALIDATION\)/);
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

test("the public profiles return no row of work, career or personal, and reject these scopes", opts, async () => {
  await prepareTestDatabase();
  await captureEachScope();
  for (const p of [PUBLIC_READ, PUBLIC_CAPTURE]) {
    await withTools(p, async (t) => {
      // The words of the 3 facts, so the text match would find them with no scope filter.
      const all = await t.call("search_brain", { query: "sprint interview dentist", scope: "all" });
      assert.equal(all.isError, false);
      assert.deepEqual(scopesIn(all.text), ["general", "house"]);
      assert.deepEqual(scopesIn((await t.call("list_recent", { scope: "all" })).text), ["general", "house"]);
      for (const scope of NOT_PUBLIC) {
        for (const [tool, args] of [["search_brain", { query: "sprint", scope }], ["list_recent", { scope }]] as const) {
          const res = await t.call(tool, args);
          assert.equal(res.isError, true, `${tool} ${scope}`);
          assert.match(res.text, /Use one of: house, general \(/);
        }
      }
    });
  }
});

test("a public capture with scope work, career or personal fails and stores no row", opts, async () => {
  await prepareTestDatabase();
  await withTools(PUBLIC_CAPTURE, async (t) => {
    for (const scope of NOT_PUBLIC) {
      const res = await t.call("capture_thought", { content: "A note", scope });
      assert.equal(res.isError, true, scope);
    }
  });
  assert.equal(await count(), 0);
});

test("the public brain_stats counts 2 of 5 rows", opts, async () => {
  await prepareTestDatabase();
  await captureEachScope();
  const pub = await withTools(PUBLIC_READ, (t) => t.call("brain_stats"));
  assert.match(pub.text, /^Total thoughts: 2\n/);
  const priv = await withTools(PRIVATE, (t) => t.call("brain_stats"));
  assert.match(priv.text, /^Total thoughts: 5\n/);
});

test("the tool list of each public door names no scope that the door refuses", async () => {
  for (const p of [PUBLIC_READ, PUBLIC_CAPTURE]) {
    // The full list: descriptions, fields and permitted values.
    const list = await withTools(p, async (t) => JSON.stringify((await t.client.listTools()).tools));
    assert.doesNotMatch(list, /\b(work|career|personal)\b/i);
    assert.ok(
      list.includes("Use `house` for home facts and `general` for other facts that are not private. Use `all` only when the user asks across topics."),
      list,
    );
  }
});

test("the tool list of stdio and the private door tells the client when to use each scope", async () => {
  for (const p of [STDIO, PRIVATE]) {
    const tools = await withTools(p, async (t) => (await t.client.listTools()).tools);
    for (const name of ["capture_thought", "search_brain", "list_recent"]) {
      assert.ok(
        tools.find((x) => x.name === name)!.description!.includes(
          "Use `house` for home facts, `work` for project facts, `career` for the job search, `personal` for private facts such as family and health, and `general` for other facts that are not private. Use `all` only when the user asks across topics.",
        ),
        `${p.name} ${name}`,
      );
    }
  }
});

/** The end of the message for a refused note: what the client must do. */
const DOC_STEP =
  "Save the full note as a Google Doc in the Drive folder 'Open Brain Notes'. Then capture a short summary with the link of the document (OB_VALIDATION)";

/** A text of n words. */
const words = (n: number, separator = " ") => new Array(n).fill("word").join(separator);

test("a note of 800 words is stored, and a note of 801 words is refused on each door that can capture", opts, async () => {
  assert.equal(MAX_NOTE_WORDS, 800);
  for (const p of [STDIO, PRIVATE, PUBLIC_CAPTURE]) {
    await prepareTestDatabase();
    await withTools(p, async (t) => {
      const long = await t.call("capture_thought", { content: words(801), scope: "house" });
      assert.equal(long.isError, true);
      assert.ok(long.text.includes(`content is too long: 801 words. The limit is 800. ${DOC_STEP}`), long.text);
      assert.equal(await count(), 0, "a refused note stores no row");
      const ok = await t.call("capture_thought", { content: words(800), scope: "house" });
      assert.equal(ok.isError, false, ok.text);
      assert.equal(await count(), 1);
    });
  }
});

test("extra spaces, tabs and new lines do not change the word count", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const ok = await t.call("capture_thought", { content: `\n  ${words(800, " \r\n\t ")}  \n`, scope: "house" });
    assert.equal(ok.isError, false, ok.text);
    const long = await t.call("capture_thought", { content: words(801, "\n\n"), scope: "house" });
    assert.match(long.text, /content is too long: 801 words\./);
  });
  assert.equal(await count(), 1);
});

test("a note above both limits gets the word message only", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const content = words(2000);
    assert.ok(content.length > MAX_TEXT);
    const res = await t.call("capture_thought", { content, scope: "house" });
    assert.equal(res.isError, true);
    assert.match(res.text, /content is too long: 2000 words\. The limit is 800\./);
    assert.equal(res.text.split("content is too long").length - 1, 1, "one message only");
    assert.doesNotMatch(res.text, /characters/);
  });
  assert.equal(await count(), 0);
});

test("a query of more than 800 words still works", opts, async () => {
  await prepareTestDatabase();
  const query = words(900);
  assert.ok(query.length <= MAX_TEXT);
  const res = await withTools(PRIVATE, (t) => t.call("search_brain", { query, scope: "all" }));
  assert.equal(res.isError, false, res.text);
});

test("the tool descriptions give the rule for long notes on each door", async () => {
  for (const p of [STDIO, PRIVATE, PUBLIC_READ, PUBLIC_CAPTURE]) {
    const tools = await withTools(p, async (t) => (await t.client.listTools()).tools);
    const search = tools.find((x) => x.name === "search_brain")!;
    assert.ok(
      search.description!.includes("If a result links to a Google Doc in 'Open Brain Notes' and you need the full text, open that document."),
      p.name,
    );
    const capture = tools.find((x) => x.name === "capture_thought");
    if (!capture) continue; // PUBLIC_READ has no capture tool.
    assert.ok(
      capture.description!.includes(
        "A note has a maximum of 800 words. If a note is longer, save the full note as a Google Doc in the Drive folder 'Open Brain Notes'. " +
          "Then capture a title, a short summary with the exact values, and the link of the document. " +
          "If you can not make the document, tell the user. Do not cut or split the note.",
      ),
      p.name,
    );
    // The published schema has no maxLength, so the field description gives the two limits.
    const content = capture.inputSchema.properties!.content as { description?: string; minLength?: number };
    assert.match(content.description!, /800 words and 8192 characters/);
    assert.equal(content.minLength, 1);
  }
});

test("content and query: 8192 characters pass, 8193 fail with the actual length, and empty fails", opts, async () => {
  await prepareTestDatabase();
  await withTools(PRIVATE, async (t) => {
    const ok = await t.call("capture_thought", { content: "a".repeat(MAX_TEXT), scope: "general" });
    assert.equal(ok.isError, false, ok.text);
    const long = await t.call("capture_thought", { content: "a".repeat(MAX_TEXT + 1), scope: "general" });
    assert.equal(long.isError, true);
    assert.ok(long.text.includes(`content is too long: 8193 characters. The limit is 8192. ${DOC_STEP}`), long.text);
    assert.equal(long.text.split("content is too long").length - 1, 1, "one message only");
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
