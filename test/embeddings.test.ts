// Tests of the embeddings module (task P3). No database and no network:
// the Ollama case uses a local HTTP server on port 0.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  embed,
  getEmbeddingDims,
  getEmbeddingModelName,
  resolveProvider,
  setTestEmbedder,
  stubEmbedding,
} from "../src/embeddings.js";
import { ObError } from "../src/errors.js";

const savedEnv = { ...process.env };
afterEach(() => {
  setTestEmbedder(null);
  for (const k of ["EMBEDDING_PROVIDER", "OLLAMA_HOST", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

test("the stub gives 768 values, the same vector for the same text, and not a zero vector", () => {
  const a = stubEmbedding("The furnace filter is 20x25x1");
  const b = stubEmbedding("The furnace filter is 20x25x1");
  const c = stubEmbedding("Another text");
  assert.equal(a.length, 768);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  const norm = Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9, "the vector has length 1");
  assert.ok(a.every((v) => Number.isFinite(v)));
});

test("resolveProvider: known values, the gemini name, the old default, and the stub first", () => {
  assert.equal(resolveProvider({ EMBEDDING_PROVIDER: "stub", OPENAI_API_KEY: "x", OPEN_BRAIN_TEST: "1" }), "stub");
  assert.equal(resolveProvider({ EMBEDDING_PROVIDER: "Ollama" }), "ollama");
  assert.equal(resolveProvider({ EMBEDDING_PROVIDER: "gemini" }), "google");
  assert.equal(resolveProvider({ EMBEDDING_PROVIDER: "openai" }), "openai");
  assert.equal(resolveProvider({ OLLAMA_HOST: "http://x:11434" }), "ollama");
  assert.equal(resolveProvider({ OLLAMA_HOST: "http://x:11434", OPENAI_API_KEY: "k" }), "openai");
  assert.equal(resolveProvider({}), "openai");
});

test("an unknown provider value gives OB_CONFIG_INVALID and does not print the value", () => {
  assert.throws(
    () => resolveProvider({ EMBEDDING_PROVIDER: "olama-typo" }),
    (err: unknown) => err instanceof ObError && err.code === "OB_CONFIG_INVALID" && !err.message.includes("olama-typo"),
  );
});

test("the stub provider is refused outside test mode", () => {
  assert.throws(
    () => resolveProvider({ EMBEDDING_PROVIDER: "stub" }),
    (err: unknown) => err instanceof ObError && err.code === "OB_CONFIG_INVALID" && /tests only/.test(err.message),
  );
});

test("the model name and the size follow the provider", () => {
  assert.equal(getEmbeddingModelName({ EMBEDDING_PROVIDER: "stub", OPEN_BRAIN_TEST: "1" }), "stub");
  assert.equal(getEmbeddingModelName({ EMBEDDING_PROVIDER: "ollama" }), "nomic-embed-text");
  assert.equal(getEmbeddingModelName({ EMBEDDING_PROVIDER: "openai" }), "text-embedding-3-small");
  assert.equal(getEmbeddingDims({ EMBEDDING_PROVIDER: "openai" }), 1536);
  assert.equal(getEmbeddingDims({ EMBEDDING_PROVIDER: "stub", OPEN_BRAIN_TEST: "1" }), 768);
});

test("embed with the stub provider returns the stub vector", async () => {
  process.env.EMBEDDING_PROVIDER = "stub";
  assert.deepEqual(await embed("hello"), stubEmbedding("hello"));
});

test("an embedder that never resolves times out with OB_EMBEDDING_UNAVAILABLE", async () => {
  setTestEmbedder(() => new Promise<number[]>(() => {}), 50);
  const start = Date.now();
  await assert.rejects(embed("x"), (err: unknown) => {
    assert.ok(err instanceof ObError);
    assert.equal(err.code, "OB_EMBEDDING_UNAVAILABLE");
    assert.match(err.message, /no answer in 0 seconds/);
    return true;
  });
  assert.ok(Date.now() - start < 2_000);
});

test("setTestEmbedder refuses to work when the test mode is off", () => {
  process.env.OPEN_BRAIN_TEST = "0";
  try {
    assert.throws(() => setTestEmbedder(async () => []), /OPEN_BRAIN_TEST=1/);
  } finally {
    process.env.OPEN_BRAIN_TEST = "1";
  }
});

test("an Ollama 404 gives the provider, the model, and the pull command", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":"model not found"}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    process.env.EMBEDDING_PROVIDER = "ollama";
    process.env.OLLAMA_HOST = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await assert.rejects(embed("x"), (err: unknown) => {
      assert.ok(err instanceof ObError);
      assert.equal(err.code, "OB_EMBEDDING_UNAVAILABLE");
      assert.match(err.message, /ollama \(model nomic-embed-text\)/);
      assert.match(err.message, /Ollama answered 404/);
      assert.equal(err.next, "Pull the model: docker compose exec ollama ollama pull nomic-embed-text");
      return true;
    });
  } finally {
    server.close();
  }
});

test("an Ollama that is down names OLLAMA_HOST in the next step", async () => {
  process.env.EMBEDDING_PROVIDER = "ollama";
  process.env.OLLAMA_HOST = "http://127.0.0.1:1";
  await assert.rejects(embed("x"), (err: unknown) => {
    assert.ok(err instanceof ObError);
    assert.equal(err.code, "OB_EMBEDDING_UNAVAILABLE");
    assert.match(err.next ?? "", /OLLAMA_HOST/);
    return true;
  });
});

test("an embedder error keeps only its first line, cut at 200 characters", async () => {
  setTestEmbedder(async () => {
    throw new Error(`${"x".repeat(300)}\nAuthorization: Bearer sk-SECRET`);
  });
  await assert.rejects(embed("q"), (err: unknown) => {
    assert.ok(err instanceof ObError);
    assert.doesNotMatch(err.message, /SECRET|Bearer/);
    assert.ok(err.message.includes("x".repeat(200)));
    assert.ok(!err.message.includes("x".repeat(201)));
    assert.equal(err.next, "Check the embedding provider.");
    return true;
  });
});

test("google with no key gives OB_CONFIG_MISSING and names the variable", async () => {
  process.env.EMBEDDING_PROVIDER = "google";
  delete process.env.GOOGLE_API_KEY;
  delete process.env.GEMINI_API_KEY;
  await assert.rejects(embed("x"), (err: unknown) => err instanceof ObError && err.code === "OB_CONFIG_MISSING" && /GOOGLE_API_KEY/.test(err.message));
});

test("openai with no key gives OB_CONFIG_MISSING and names the variable", async () => {
  process.env.EMBEDDING_PROVIDER = "openai";
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(embed("x"), (err: unknown) => err instanceof ObError && err.code === "OB_CONFIG_MISSING" && /OPENAI_API_KEY/.test(err.message));
});
