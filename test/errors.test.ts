// Tests of the key redaction in error texts (src/errors.ts). No database.
// Each key below is false. It is made from parts, so no scanner reads this
// file as one that holds a real key.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { embed, setTestEmbedder } from "../src/embeddings.js";
import { ObError, classifyError, redactKeys } from "../src/errors.js";
import { captureStderr, connectTools } from "./helpers/mcp.js";

const OPENAI_KEY = "sk-" + "proj-" + "Fake1_".repeat(8);
const GOOGLE_KEY = "AIza" + "Fake2-".repeat(6);
const TOKEN = "Fake3.".repeat(5) + "end";

afterEach(() => setTestEmbedder(null));

test("redactKeys replaces each type of key and keeps the text around it", () => {
  const cases: Array<[string, string]> = [
    [`Incorrect API key provided: ${OPENAI_KEY}. Look at your account.`, "Incorrect API key provided: [redacted]. Look at your account."],
    // OpenAI replaces the middle of a key with stars. The ends of the key are also removed.
    ["Incorrect API key provided: sk-proj-********************wxyz.", "Incorrect API key provided: [redacted]."],
    [`GET https://example.com/v1?key=${GOOGLE_KEY}&alt=json failed`, "GET https://example.com/v1?key=[redacted]&alt=json failed"],
    [`Authorization: Bearer ${TOKEN}`, "Authorization: Bearer [redacted]"],
    [`authorization: bearer ${OPENAI_KEY}, refused`, "authorization: bearer [redacted], refused"],
    [`${OPENAI_KEY} and ${GOOGLE_KEY}`, "[redacted] and [redacted]"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactKeys(input), expected);
    assert.equal(redactKeys(expected), expected, "a second run changes nothing");
  }
});

test("redactKeys does not change a normal error text", () => {
  for (const text of [
    "Ollama answered 404",
    "fetch failed",
    "Pull the model: docker compose exec ollama ollama pull nomic-embed-text",
    "OPENAI_API_KEY is not set, and the provider is openai.",
    "The task-management and risk-assessment notes are not found.",
    "Database error 23514 (constraint thoughts_scope_check).",
  ]) {
    assert.equal(redactKeys(text), text);
  }
});

test("classifyError and ObError give no key", () => {
  assert.equal(classifyError(new Error(`refused: ${OPENAI_KEY}`)).message, "refused: [redacted]");
  assert.equal(classifyError(`refused: ${GOOGLE_KEY}`).message, "refused: [redacted]");
  assert.equal(new ObError("OB_INTERNAL", `Bearer ${TOKEN}`).message, "Bearer [redacted]");
});

test("a key at the cut of a long embedding error leaves no part of the key", async () => {
  // The error text is cut at 200 characters. Here the cut is 6 characters
  // into the key, so the rest is too short to look like a key.
  setTestEmbedder(async () => {
    throw new Error(`${"x".repeat(193)} ${OPENAI_KEY}`);
  });
  await assert.rejects(embed("q"), (err: unknown) => err instanceof ObError && !err.message.includes("sk-"));
});

test("a failed capture shows the key in neither the tool result nor the log", async () => {
  setTestEmbedder(async () => {
    throw new Error(`401 Incorrect API key provided: ${OPENAI_KEY}.`);
  });
  const tools = await connectTools();
  try {
    let text = "";
    const log = await captureStderr(async () => {
      const res = await tools.call("capture_thought", { content: "The filter is 20x25x1", scope: "house" });
      assert.equal(res.isError, true);
      text = res.text;
    });
    for (const [name, out] of [["tool result", text], ["log", log]]) {
      assert.match(out, /401 Incorrect API key provided: \[redacted\]/, name);
      assert.ok(!out.includes("Fake1"), `${name} has no part of the key`);
    }
  } finally {
    await tools.close();
  }
});
