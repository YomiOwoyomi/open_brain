// Tests of the setup scripts (test-analyst review of PR 2). init-db.mjs and
// test-env.mjs copy the provider rules of resolveProvider() in
// src/embeddings.ts, so these tests stop the copies from drifting. No
// database: each script must stop before it connects (port 1 has no server).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProvider } from "../src/embeddings.js";

const ROOT = join(import.meta.dirname, "..");

/** The provider variables that each run sets itself. */
const PROVIDER_VARS = ["EMBEDDING_PROVIDER", "OLLAMA_HOST", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPEN_BRAIN_TEST"];

/** Run one script in an empty folder (no .env), with only the given provider variables. */
function runScript(script: string, extra: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), "ob-script-"));
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: "postgresql://u:p@localhost:1/brain" };
  for (const name of PROVIDER_VARS) delete env[name];
  try {
    return spawnSync(process.execPath, [join(ROOT, "scripts", script)], { cwd, env: { ...env, ...extra }, encoding: "utf8" });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("init-db and test-env reject an unknown provider and an outside-test stub before they connect", () => {
  for (const script of ["init-db.mjs", "test-env.mjs"]) {
    for (const [extra, expected] of [
      [{ EMBEDDING_PROVIDER: "olama-typo" }, /unknown value/],
      [{ EMBEDDING_PROVIDER: "stub", OPEN_BRAIN_TEST: "0" }, /tests only/],
    ] as const) {
      const res = runScript(script, extra);
      assert.equal(res.status, 1, `${script} ${JSON.stringify(extra)}`);
      assert.match(res.stderr, expected, script);
      assert.doesNotMatch(res.stdout, /OK: thoughts table|Database connection works/);
    }
  }
});

test("test-env uses the same default provider as resolveProvider", () => {
  const extra = { OLLAMA_HOST: "http://127.0.0.1:1" };
  assert.equal(resolveProvider(extra), "ollama");
  const res = runScript("test-env.mjs", extra);
  assert.match(res.stdout, /Using Ollama/);
  const openai = runScript("test-env.mjs", { OLLAMA_HOST: "http://127.0.0.1:1", OPENAI_API_KEY: "x" });
  assert.equal(resolveProvider({ OLLAMA_HOST: "x", OPENAI_API_KEY: "x" }), "openai");
  assert.match(openai.stdout, /OPENAI_API_KEY is set/);
});
