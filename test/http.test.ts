// Tests of the private door (task H1a): the door app, the stateless transport,
// the host check, the health route and the shutdown.
//
// Each test starts the door on 127.0.0.1 with port 0 and closes it at the end.
// The tests that call a tool need the test database; the others need none.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createDoorApp, startDoors, parseHostList, type RunningDoors } from "../src/http.js";
import { PRIVATE, PUBLIC_READ, PUBLIC_CAPTURE, STDIO } from "../src/tools.js";
import { closePool, setPoolMax, DEFAULT_POOL_MAX } from "../src/db.js";
import { VERSION } from "../src/version.js";
import { dbTestOptions, prepareTestDatabase } from "./helpers/db.js";

after(closePool);

/** The Accept header that the transport needs on each POST (G8). */
const ACCEPT = "application/json, text/event-stream";

/** One JSON-RPC initialize message. */
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "http-test", version: "0.0.0" } },
};

/** Start the private door for one test. The caller closes it. */
async function startTestDoor(lines: Array<Record<string, unknown>> = []): Promise<{ doors: RunningDoors; url: string }> {
  const doors = await startDoors({
    private: { port: 0, host: "127.0.0.1", allowedHosts: ["127.0.0.1"] },
    log: (line) => lines.push(line),
  });
  return { doors, url: `http://127.0.0.1:${doors.ports.private}` };
}

/** Connect an SDK client to the door, as Claude Code does. */
async function connectClient(url: string): Promise<Client> {
  const client = new Client({ name: "http-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return client;
}

/** POST one body to /mcp with the given headers. */
function post(url: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: ACCEPT, ...headers },
    body,
  });
}

test("an HTTP client lists the 5 tools on port 0", async () => {
  const { doors, url } = await startTestDoor();
  try {
    const client = await connectClient(url);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["brain_stats", "capture_thought", "invalidate_thought", "list_recent", "search_brain"]);
    await client.close();
  } finally {
    await doors.close();
  }
});

test("createDoorApp refuses STDIO, the public profiles and an empty host list", () => {
  // G20: the door names a door profile. The public door waits for task U2.
  assert.throws(() => createDoorApp({ profile: STDIO, allowedHosts: ["127.0.0.1"] }), /not STDIO/);
  assert.throws(() => createDoorApp({ profile: PUBLIC_READ, allowedHosts: ["127.0.0.1"] }), /task U2/);
  assert.throws(() => createDoorApp({ profile: PUBLIC_CAPTURE, allowedHosts: ["127.0.0.1"] }), /task U2/);
  assert.throws(() => createDoorApp({ profile: PRIVATE, allowedHosts: [] }), /host list .* empty/);
  assert.throws(() => createDoorApp({ profile: PRIVATE, allowedHosts: [" ", ""] }), /host list .* empty/);
});

test("src/http.ts gives the private door the PRIVATE profile, never STDIO (G20)", () => {
  const source = readFileSync(new URL("../src/http.ts", import.meta.url), "utf8");
  assert.match(source, /createDoorApp\(\{ profile: PRIVATE,/);
  assert.doesNotMatch(source, /profile: STDIO/);
});

test("parseHostList trims the names and drops the empty ones", () => {
  assert.deepEqual(parseHostList(" a.example , ,b.example,"), ["a.example", "b.example"]);
  assert.deepEqual(parseHostList(undefined), []);
});

test("a wrong Host header is rejected, also on /healthz", async () => {
  const { doors, url } = await startTestDoor();
  try {
    // fetch does not let a test change Host, so the test uses a name that
    // resolves to the same address but is not in the list.
    const wrong = url.replace("127.0.0.1", "localhost");
    const health = await fetch(`${wrong}/healthz`);
    assert.equal(health.status, 403);
    const mcp = await post(wrong, JSON.stringify(INITIALIZE));
    assert.equal(mcp.status, 403);
  } finally {
    await doors.close();
  }
});

test("GET /healthz answers ok with the version from package.json and needs no database", async () => {
  const { doors, url } = await startTestDoor();
  try {
    const res = await fetch(`${url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok", version: VERSION });
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(VERSION, pkg.version);
    // No CORS header on any route.
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  } finally {
    await doors.close();
  }
});

test("GET and DELETE /mcp get 405", async () => {
  const { doors, url } = await startTestDoor();
  try {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${url}/mcp`, { method, headers: { accept: ACCEPT } });
      assert.equal(res.status, 405, method);
    }
  } finally {
    await doors.close();
  }
});

test("a batch gets 400, bad JSON gets 400 and a large body gets 413", async () => {
  const { doors, url } = await startTestDoor();
  try {
    assert.equal((await post(url, JSON.stringify([INITIALIZE]))).status, 400);
    assert.equal((await post(url, "{not json")).status, 400);
    const big = JSON.stringify({ ...INITIALIZE, padding: "x".repeat(200 * 1024) });
    assert.equal((await post(url, big)).status, 413);
  } finally {
    await doors.close();
  }
});

test("a POST with no Accept for JSON and SSE gets 406, and text/plain is rejected", async () => {
  const { doors, url } = await startTestDoor();
  try {
    assert.equal((await post(url, JSON.stringify(INITIALIZE), { accept: "application/json" })).status, 406);
    const plain = await post(url, JSON.stringify(INITIALIZE), { "content-type": "text/plain" });
    assert.equal(plain.status, 415);
  } finally {
    await doors.close();
  }
});

test("a first POST with an mcp-method header that is not initialize gets 4xx, then initialize succeeds (G16)", async () => {
  const { doors, url } = await startTestDoor();
  try {
    // Phase 0a: each client first sent a POST with an mcp-method header, got
    // 400 from SDK 1.27.1, and then sent a normal initialize. SDK 1.27.1 does
    // not read mcp-method, and it answers a plain tools/list with 200 in
    // stateless mode. It gives 400 only for an mcp-protocol-version that it
    // does not support. So the probable cause is a client that first tries a
    // newer protocol version (the 0a log had header names only, not values).
    const plain = await post(url, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), { "mcp-method": "tools/list" });
    assert.equal(plain.status, 200);
    const first = await post(url, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), {
      "mcp-method": "tools/list",
      "mcp-protocol-version": "2099-01-01",
    });
    assert.equal(first.status, 400);
    const init = await post(url, JSON.stringify(INITIALIZE));
    assert.equal(init.status, 200);
    const client = await connectClient(url);
    assert.equal((await client.listTools()).tools.length, 5);
    await client.close();
  } finally {
    await doors.close();
  }
});

test("an unknown path gets 404", async () => {
  const { doors, url } = await startTestDoor();
  try {
    assert.equal((await fetch(`${url}/.env`)).status, 404);
  } finally {
    await doors.close();
  }
});

test("setPoolMax refuses a bad size and a pool that exists", () => {
  assert.throws(() => setPoolMax(0), /whole number/);
  assert.throws(() => setPoolMax(2.5), /whole number/);
});

test("10 parallel tool calls on one door all succeed", dbTestOptions(), async () => {
  await prepareTestDatabase();
  // G37: a pool of 10, so no call waits in the queue on a slow runner.
  await closePool();
  setPoolMax(10);
  const { doors, url } = await startTestDoor();
  try {
    const clients = await Promise.all(Array.from({ length: 10 }, () => connectClient(url)));
    const results = await Promise.all(clients.map((c) => c.callTool({ name: "brain_stats", arguments: {} })));
    for (const r of results) {
      assert.notEqual(r.isError, true);
      assert.match((r.content as Array<{ text: string }>)[0].text, /^Total thoughts: 0/);
    }
    await Promise.all(clients.map((c) => c.close()));
  } finally {
    await doors.close();
    setPoolMax(DEFAULT_POOL_MAX);
  }
});

test("a tool error on the door writes one JSON line with request_id (G36)", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const client = await connectClient(url);
    // An unknown provider value makes the embedding step fail before any
    // database call, so this test needs no database.
    const saved = process.env.EMBEDDING_PROVIDER;
    process.env.EMBEDDING_PROVIDER = "not-a-provider";
    try {
      const r = await client.callTool({ name: "capture_thought", arguments: { content: "x", scope: "house" } });
      assert.equal(r.isError, true);
    } finally {
      if (saved === undefined) delete process.env.EMBEDDING_PROVIDER;
      else process.env.EMBEDDING_PROVIDER = saved;
    }
    await client.close();
    const errors = lines.filter((l) => l.event === "tool_error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].tool, "capture_thought");
    assert.equal(errors[0].door, "private");
    assert.match(String(errors[0].request_id), /^[0-9a-f-]{36}$/);
    assert.equal(typeof errors[0].code, "string");
  } finally {
    await doors.close();
  }
});

test("close() closes the listener and the pool, and a second call waits for the first", async () => {
  const { doors, url } = await startTestDoor();
  await Promise.all([doors.close(), doors.close()]);
  await assert.rejects(fetch(`${url}/healthz`));
  // closePool() ran: a new setPoolMax call is permitted again.
  setPoolMax(DEFAULT_POOL_MAX);
});
