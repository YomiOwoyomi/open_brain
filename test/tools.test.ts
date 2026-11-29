// Tests of the tool module (task P2a): the 5 tools are registered, and the
// tools that need no embedding answer as before.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";
import { connectTools } from "./helpers/mcp.js";
import { closePool, resolveDatabaseUrl } from "../src/db.js";

after(closePool);

test("registerTools adds the 5 tools", async () => {
  const tools = await connectTools();
  try {
    const list = await tools.client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["brain_stats", "capture_thought", "invalidate_thought", "list_recent", "search_brain"]);
  } finally {
    await tools.close();
  }
});

test("brain_stats, list_recent and invalidate_thought answer as before", dbTestOptions(), async () => {
  await prepareTestDatabase();
  // Add one row directly, because capture_thought needs an embedder.
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  let id: string;
  try {
    const vector = `[${new Array(768).fill(0.1).join(",")}]`;
    const res = await client.query<{ id: string }>(
      "INSERT INTO thoughts (content, embedding, source) VALUES ($1, $2::vector, $3) RETURNING id",
      ["The furnace filter is 20x25x1", vector, "test"],
    );
    id = res.rows[0].id;
  } finally {
    await client.end();
  }

  const tools = await connectTools();
  try {
    const stats = await tools.call("brain_stats");
    assert.equal(stats.isError, false);
    assert.equal(stats.text, "Total thoughts: 1\nLast 7 days: 1\nLast 30 days: 1");

    const recent = await tools.call("list_recent", { scope: "all" });
    assert.match(recent.text, /The furnace filter is 20x25x1/);
    assert.match(recent.text, new RegExp(`id: ${id}`));

    const inv = await tools.call("invalidate_thought", { id });
    assert.match(inv.text, /^Invalidated thought /);
    const again = await tools.call("invalidate_thought", { id });
    assert.match(again.text, /^No active thought /);

    const empty = await tools.call("list_recent", { scope: "all" });
    assert.equal(empty.text, "No thoughts in this range.");
  } finally {
    await tools.close();
  }
});
