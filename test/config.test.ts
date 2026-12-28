// Tests of the configuration check and the start checks (task H1b).
//
// Most tests are pure: the environment is a plain object, and the start
// checks get fake database functions. One test starts the real start file in
// a child process to check the exit code 78, and one test uses the test database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkHttpConfig,
  formatProblem,
  runStartChecks,
  isConfigExit,
  CONFIG_VARIABLES,
  DEFAULT_START_DEPS,
  START_RETRY_INTERVAL_MS,
  type StartDeps,
} from "../src/config.js";
import pg from "pg";
import { ObError } from "../src/errors.js";
import { closePool, readVectorDims, resolveDatabaseUrl } from "../src/db.js";
import { dbTestOptions, makeVersion1Database, prepareTestDatabase } from "./helpers/db.js";

after(closePool);

/** A complete, valid environment of the HTTP mode (no test mode). */
const VALID: NodeJS.ProcessEnv = {
  DATABASE_URL: "postgresql://user:secret-password@db.example:5432/open_brain",
  EMBEDDING_PROVIDER: "ollama",
  PRIVATE_ALLOWED_HOSTS: "brain.example",
};

/** The problem texts of one environment. */
function problemsOf(env: NodeJS.ProcessEnv): string[] {
  return checkHttpConfig(env).problems.map(formatProblem);
}

test("a valid environment gives a config and no problem", () => {
  const { config, problems } = checkHttpConfig(VALID);
  assert.deepEqual(problems, []);
  assert.deepEqual(config, { privatePort: 8787, privateListenHost: "127.0.0.1", privateAllowedHosts: ["brain.example"], provider: "ollama" });
  // Gate 2 item L1: the listen address can be set, and a blank value keeps the default.
  assert.equal(checkHttpConfig({ ...VALID, PRIVATE_LISTEN_HOST: " 0.0.0.0 " }).config?.privateListenHost, "0.0.0.0");
  assert.equal(checkHttpConfig({ ...VALID, PRIVATE_LISTEN_HOST: "  " }).config?.privateListenHost, "127.0.0.1");
});

test("two absent variables give two problem lines in the documented form", () => {
  const lines = problemsOf({ EMBEDDING_PROVIDER: "ollama" });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^OB_CONFIG_MISSING: DATABASE_URL is not set\. Add it to \.env\. See docs\/errors\.md#ob_config_missing$/);
  assert.match(lines[1], /^OB_CONFIG_MISSING: PRIVATE_ALLOWED_HOSTS is not set/);
});

test("http mode needs an explicit provider, and the stub needs the test flag (G23)", () => {
  assert.match(problemsOf({ ...VALID, EMBEDDING_PROVIDER: "" }).join("\n"), /EMBEDDING_PROVIDER is not set/);
  assert.match(problemsOf({ ...VALID, EMBEDDING_PROVIDER: "stub" }).join("\n"), /OB_CONFIG_INVALID: EMBEDDING_PROVIDER=stub is for tests only/);
  assert.match(problemsOf({ ...VALID, EMBEDDING_PROVIDER: "cloud" }).join("\n"), /OB_CONFIG_INVALID: EMBEDDING_PROVIDER has an unknown value/);
});

test("the key of the provider is required", () => {
  assert.match(problemsOf({ ...VALID, EMBEDDING_PROVIDER: "openai" }).join("\n"), /OPENAI_API_KEY is not set/);
  assert.match(problemsOf({ ...VALID, EMBEDDING_PROVIDER: "google" }).join("\n"), /GOOGLE_API_KEY is not set/);
  // GEMINI_API_KEY is another name for GOOGLE_API_KEY.
  assert.deepEqual(problemsOf({ ...VALID, EMBEDDING_PROVIDER: "google", GEMINI_API_KEY: "k" }), []);
});

test("a bad port, a host with a port and PUBLIC_DOOR=on are refused", () => {
  for (const port of ["0", "65536", "80a", "-1"]) {
    assert.match(problemsOf({ ...VALID, PRIVATE_PORT: port }).join("\n"), /PRIVATE_PORT must be a port number/, port);
  }
  assert.equal(checkHttpConfig({ ...VALID, PRIVATE_PORT: " 9000 " }).config?.privatePort, 9000);
  assert.match(problemsOf({ ...VALID, PRIVATE_ALLOWED_HOSTS: "brain.example:8787" }).join("\n"), /with no port/);
  // A bracketed IPv6 name is a host name, not a name with a port.
  assert.deepEqual(problemsOf({ ...VALID, PRIVATE_ALLOWED_HOSTS: "[::1]" }), []);
  // A bare IPv6 address can never match the host check, which keeps the brackets.
  assert.match(problemsOf({ ...VALID, PRIVATE_ALLOWED_HOSTS: "fd00::1" }).join("\n"), /IPv6 address in brackets/);
  assert.match(problemsOf({ ...VALID, PRIVATE_ALLOWED_HOSTS: "fd00::ab" }).join("\n"), /IPv6 address in brackets/);
  assert.match(problemsOf({ ...VALID, PRIVATE_ALLOWED_HOSTS: "[::1]:8787" }).join("\n"), /with no port/);
  // A name with capitals is changed to lower case, as URL.hostname is.
  assert.deepEqual(checkHttpConfig({ ...VALID, PRIVATE_ALLOWED_HOSTS: "Brain.Example" }).config?.privateAllowedHosts, ["brain.example"]);
  assert.match(problemsOf({ ...VALID, PUBLIC_DOOR: "on" }).join("\n"), /PUBLIC_DOOR=on is not available/);
  assert.match(problemsOf({ ...VALID, PUBLIC_DOOR: "yes" }).join("\n"), /PUBLIC_DOOR must be off or on/);
  assert.deepEqual(problemsOf({ ...VALID, PUBLIC_DOOR: "off" }), []);
});

test("the problem lines name variables and never print a value", () => {
  const env = { ...VALID, EMBEDDING_PROVIDER: "openai", PRIVATE_ALLOWED_HOSTS: "secret-host.example:1" };
  const text = problemsOf(env).join("\n");
  assert.ok(text.length > 0);
  assert.doesNotMatch(text, /secret-password|secret-host/);
});

test("test mode uses the database guard and does not need DATABASE_URL (G13)", () => {
  const env = { EMBEDDING_PROVIDER: "stub", OPEN_BRAIN_TEST: "1", PRIVATE_ALLOWED_HOSTS: "h" };
  assert.match(problemsOf(env).join("\n"), /OB_CONFIG_INVALID: OPEN_BRAIN_TEST=1 needs TEST_DATABASE_URL/);
  assert.deepEqual(problemsOf({ ...env, TEST_DATABASE_URL: "postgresql://u:p@localhost:5432/x_test" }), []);
});

test("the names in .env.example are the names that the check knows (G41)", () => {
  const text = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  // Read the names in comment lines too (the two test variables are commented out).
  const names = new Set([...text.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
  // Only the Compose file reads these two.
  names.delete("TAILNET_IP");
  names.delete("POSTGRES_PASSWORD");
  assert.deepEqual([...names].sort(), [...CONFIG_VARIABLES].sort());
});

/** Run the start file in a child process, in a temporary folder (no .env), with a small environment. */
function runStart(extra: NodeJS.ProcessEnv) {
  const require = createRequire(import.meta.url);
  const tsx = pathToFileURL(require.resolve("tsx")).href;
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...extra };
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP"]) if (process.env[name]) env[name] = process.env[name];
  return spawnSync(process.execPath, ["--import", tsx, entry], { cwd: tmpdir(), env, encoding: "utf8", timeout: 60_000 });
}

test("the start file exits with code 78 and one line for each problem", () => {
  const run = runStart({ OPEN_BRAIN_MODE: "http", EMBEDDING_PROVIDER: "ollama" });
  assert.equal(run.status, 78, run.stderr);
  const lines = run.stderr.split("\n").filter((l) => l.startsWith("OB_CONFIG"));
  assert.equal(lines.length, 2, run.stderr);
});

test("the start file exits with code 78 and OB_CONFIG_INVALID for an unknown OPEN_BRAIN_MODE", () => {
  const run = runStart({ OPEN_BRAIN_MODE: "bogus" });
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /^OB_CONFIG_INVALID: OPEN_BRAIN_MODE must be stdio or http\. See docs\/errors\.md#ob_config_invalid$/m);
  assert.doesNotMatch(run.stderr, /bogus/);
});

/** Fake start functions. checkSchema runs the given steps in order. */
function fakeDeps(steps: Array<number | Error>, dims: number | null = 768): StartDeps & { sleeps: number[]; retries: number } {
  let clock = 0;
  const state = { sleeps: [] as number[], retries: 0 };
  return Object.assign(state, {
    checkSchema: async () => {
      const step = steps.shift();
      if (step === undefined) throw new Error("no more steps");
      if (step instanceof Error) throw step;
      return step;
    },
    readDims: async () => dims,
    countOther: async () => 2,
    sleep: async (ms: number) => {
      state.sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    onRetry: () => {
      state.retries++;
    },
  });
}

const OLLAMA = { EMBEDDING_PROVIDER: "ollama" };
const down = () => new ObError("OB_DB_UNAVAILABLE", "The database is not reachable.");

test("the start checks return the version and the count of other model rows", async () => {
  const deps = fakeDeps([1]);
  assert.deepEqual(await runStartChecks(OLLAMA, deps), { schemaVersion: 1, otherModelRows: 2 });
});

test("a database that is down is tried again, then the start succeeds", async () => {
  const deps = fakeDeps([down(), down(), 1]);
  const result = await runStartChecks(OLLAMA, deps);
  assert.equal(result.schemaVersion, 1);
  assert.equal(deps.retries, 2);
  assert.deepEqual(deps.sleeps, [START_RETRY_INTERVAL_MS, START_RETRY_INTERVAL_MS]);
});

test("a database that stays down gives OB_DB_UNAVAILABLE after the retry time, not OB_SCHEMA_OLD", async () => {
  const deps = fakeDeps(Array.from({ length: 100 }, down));
  await assert.rejects(runStartChecks(OLLAMA, deps, 10_000), (err: ObError) => err.code === "OB_DB_UNAVAILABLE");
  assert.equal(deps.retries, 5);
  assert.equal(isConfigExit(down()), false);
});

test("OB_INTERNAL (for example a wrong password) and OB_SCHEMA_OLD do not retry (G39)", async () => {
  const wrongPassword = Object.assign(new Error("password authentication failed"), { code: "28P01" });
  const a = fakeDeps([wrongPassword, 1]);
  await assert.rejects(runStartChecks(OLLAMA, a), (err: ObError) => err.code === "OB_INTERNAL");
  assert.equal(a.retries, 0);

  const old = new ObError("OB_SCHEMA_OLD", "old");
  const b = fakeDeps([old, 1]);
  await assert.rejects(runStartChecks(OLLAMA, b), (err: ObError) => err.code === "OB_SCHEMA_OLD" && isConfigExit(err));
  assert.equal(b.retries, 0);
});

test("a vector column of another size gives OB_CONFIG_INVALID (G23)", async () => {
  await assert.rejects(runStartChecks(OLLAMA, fakeDeps([1], 1536)), (err: ObError) => {
    assert.equal(err.code, "OB_CONFIG_INVALID");
    assert.match(err.message, /1536 values, and the provider ollama makes 768/);
    return isConfigExit(err);
  });
});

test("the start checks pass on the test database", dbTestOptions(), async () => {
  await prepareTestDatabase();
  assert.equal(await readVectorDims(), 768);
  const env = { ...process.env, EMBEDDING_PROVIDER: "stub" };
  const result = await runStartChecks(env, DEFAULT_START_DEPS);
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.otherModelRows, 0);
});

// Test-analyst group 2: the real start file against the test database.

/** The test database URL with another password. */
function withPassword(url: string, password: string): string {
  const u = new URL(url);
  u.password = password;
  return u.toString();
}

/** The environment of a start in test mode on the test database. */
function testStartEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    OPEN_BRAIN_MODE: "http",
    OPEN_BRAIN_TEST: "1",
    TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
    EMBEDDING_PROVIDER: "stub",
    PRIVATE_ALLOWED_HOSTS: "127.0.0.1",
    ...extra,
  };
}

test("a wrong database password ends the start with exit 1, and stderr has no password", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const secret = "wrong-pw-xyz";
  const run = runStart(testStartEnv({ TEST_DATABASE_URL: withPassword(process.env.TEST_DATABASE_URL!, secret) }));
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /OB_INTERNAL/);
  assert.doesNotMatch(run.stderr, new RegExp(secret));
  assert.doesNotMatch(run.stderr, /start_retry/, "OB_INTERNAL is not tried again");
});

test("a vector column of another size ends the start with exit 78", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const run = runStart(testStartEnv({ EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "not-a-real-key" }));
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /OB_CONFIG_INVALID: .*768 values, and the provider openai makes 1536/);
  assert.doesNotMatch(run.stderr, /not-a-real-key/);
});

test("a version 1 database ends the HTTP start with exit 78 and the migrate step", dbTestOptions(), async () => {
  const client = new pg.Client({ connectionString: resolveDatabaseUrl() });
  await client.connect();
  try {
    await makeVersion1Database(client);
    const run = runStart(testStartEnv());
    assert.equal(run.status, 78, run.stderr);
    assert.match(run.stderr, /OB_SCHEMA_OLD: .*version 1, .*needs version 2\..*npm run migrate/);
  } finally {
    await client.end();
    await prepareTestDatabase();
  }
});

test("the start line lists the door, its 5 tools and its scopes, and no database URL", dbTestOptions(), async () => {
  await prepareTestDatabase();
  // A free port: the configuration refuses port 0.
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const require = createRequire(import.meta.url);
  const tsx = pathToFileURL(require.resolve("tsx")).href;
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = testStartEnv({ PRIVATE_PORT: String(port) });
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP"]) if (process.env[name]) env[name] = process.env[name];
  const child = spawn(process.execPath, ["--import", tsx, entry], { cwd: tmpdir(), env });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  try {
    const end = Date.now() + 30_000;
    while (!stderr.includes('"event":"start"')) {
      if (Date.now() > end || child.exitCode !== null) throw new Error(`no start line: ${stderr}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const line = JSON.parse(stderr.split("\n").find((l) => l.includes('"event":"start"'))!) as {
      mode: string;
      doors: Array<{ name: string; port: number; tools: string[]; scopes: string[] }>;
      embedding_provider: string;
      schema_version: number;
    };
    assert.equal(line.mode, "http");
    assert.equal(line.doors[0].name, "private");
    assert.equal(line.doors[0].port, port);
    assert.equal(line.doors[0].tools.length, 5);
    assert.deepEqual(line.doors[0].scopes, ["house", "work", "career", "personal", "general"]);
    assert.equal(line.embedding_provider, "stub");
    assert.equal(line.schema_version, 2);
    assert.ok(!stderr.includes(process.env.TEST_DATABASE_URL!), "the database URL is not in stderr");
  } finally {
    child.kill();
  }
});
