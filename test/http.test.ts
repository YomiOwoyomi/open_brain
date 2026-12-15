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
import { createDoorApp, startDoors, parseHostList, cacheFor, type RunningDoors, type Readiness } from "../src/http.js";
import { ObError } from "../src/errors.js";
import { PRIVATE, PUBLIC_READ, PUBLIC_CAPTURE, STDIO } from "../src/tools.js";
import { closePool, setPoolMax, DEFAULT_POOL_MAX, readVectorDims } from "../src/db.js";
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
async function startTestDoor(
  lines: Array<Record<string, unknown>> = [],
  readiness?: Readiness,
): Promise<{ doors: RunningDoors; url: string }> {
  const doors = await startDoors({
    private: { port: 0, host: "127.0.0.1", allowedHosts: ["127.0.0.1"] },
    log: (line) => lines.push(line),
    readiness,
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

// Task H1c: the request log and /readyz.

/**
 * Wait until the log has a line that the test needs. A line is written when
 * the response closes, which can be after the client call resolves. Throws
 * on timeout, so a failure names the cause.
 */
async function waitFor(done: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("the expected log line was not written");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Run fn with EMBEDDING_PROVIDER set to value, then restore it. */
async function withProvider<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.EMBEDDING_PROVIDER;
  process.env.EMBEDDING_PROVIDER = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = saved;
  }
}

test("the log line of a capture has the tool name, is_error false and no content", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const client = await connectClient(url);
    const secret = "the alarm code is 4711-private";
    const r = await withProvider("stub", () =>
      client.callTool({ name: "capture_thought", arguments: { content: secret, scope: "house", source: "probe-source" } }),
    );
    assert.notEqual(r.isError, true);
    await client.close();
    await waitFor(() => lines.some((l) => l.method === "tools/call"));
    const callLines = lines.filter((l) => l.method === "tools/call");
    assert.equal(callLines.length, 1);
    const line = callLines[0];
    assert.equal(line.tool, "capture_thought");
    assert.equal(line.is_error, false);
    assert.equal(line.error_code, null);
    assert.equal(line.degraded, false);
    assert.equal(line.http_status, 200);
    assert.equal(typeof line.duration_ms, "number");
    const all = JSON.stringify(lines);
    assert.doesNotMatch(all, /4711|probe-source/);
  } finally {
    await doors.close();
  }
});

test("a capture with 8193 characters writes is_error true, though the wrapper never ran (G32)", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const client = await connectClient(url);
    const r = await client.callTool({ name: "capture_thought", arguments: { content: "x".repeat(8193), scope: "house" } });
    assert.equal(r.isError, true);
    await client.close();
    await waitFor(() => lines.some((l) => l.method === "tools/call"));
    const line = lines.find((l) => l.method === "tools/call");
    assert.equal(line?.tool, "capture_thought");
    assert.equal(line?.is_error, true);
    assert.equal(line?.error_code, null);
  } finally {
    await doors.close();
  }
});

test("a call of a tool name that is not in the profile is logged as unknown", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "drop table thoughts", arguments: {} } };
    await (await post(url, JSON.stringify(body))).text();
    await waitFor(() => lines.some((l) => l.method === "tools/call"));
    const line = lines.find((l) => l.method === "tools/call");
    assert.equal(line?.tool, "unknown");
    assert.equal(line?.is_error, true);
  } finally {
    await doors.close();
  }
});

test("a request with no JSON-RPC message has method and tool null, and the error detail line has the same request_id", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    await (await fetch(`${url}/healthz`)).text();
    await (await fetch(`${url}/mcp`)).text();
    await waitFor(() => lines.length >= 2);
    for (const line of lines) {
      assert.equal(line.method, null);
      assert.equal(line.tool, null);
      assert.equal(line.is_error, null);
      assert.match(String(line.request_id), /^[0-9a-f-]{36}$/);
    }
    assert.deepEqual(lines.map((l) => l.http_status).sort(), [200, 405]);

    // A tool error: the detail line and the request line share the id.
    lines.length = 0;
    const client = await connectClient(url);
    await withProvider("not-a-provider", () => client.callTool({ name: "capture_thought", arguments: { content: "x", scope: "house" } }));
    await client.close();
    await waitFor(() => lines.some((l) => l.event === "tool_error") && lines.some((l) => l.method === "tools/call"));
    const detail = lines.find((l) => l.event === "tool_error");
    const request = lines.find((l) => l.method === "tools/call");
    assert.ok(detail && request);
    assert.equal(detail.request_id, request.request_id);
    assert.equal(request.error_code, "OB_CONFIG_INVALID");
  } finally {
    await doors.close();
  }
});

test("a rejected host is logged with the name, cut at 255 characters, and the variable to change", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    // A long host name: fetch sends Host from the URL, so the test uses a raw request.
    const { request } = await import("node:http");
    const long = `${"a".repeat(300)}.example`;
    await new Promise<void>((resolve, reject) => {
      const req = request(`${url}/healthz`, { headers: { host: long } }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.end();
    });
    await waitFor(() => lines.length >= 1);
    assert.equal(lines[0].http_status, 403);
    assert.equal(String(lines[0].rejected_host).length, 255);
    assert.match(String(lines[0].hint), /PRIVATE_ALLOWED_HOSTS/);
  } finally {
    await doors.close();
  }
});

test("/readyz answers ready with the model count, and 503 with the failed check", async () => {
  const ok: Readiness = { database: async () => 1, embedding: async () => [0], otherModelRows: async () => 3 };
  const cases: Array<[Readiness, number, Record<string, unknown>]> = [
    [ok, 200, { status: "ready", other_model_rows: 3 }],
    [
      { ...ok, embedding: async () => Promise.reject(new ObError("OB_EMBEDDING_UNAVAILABLE", "down")) },
      503,
      { status: "not_ready", failed: "embedding", error_code: "OB_EMBEDDING_UNAVAILABLE" },
    ],
    [
      { ...ok, database: async () => Promise.reject(new ObError("OB_SCHEMA_OLD", "old")) },
      503,
      { status: "not_ready", failed: "schema", error_code: "OB_SCHEMA_OLD" },
    ],
    [
      { ...ok, database: async () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })) },
      503,
      { status: "not_ready", failed: "database", error_code: "OB_DB_UNAVAILABLE" },
    ],
  ];
  for (const [readiness, status, body] of cases) {
    const { doors, url } = await startTestDoor([], readiness);
    try {
      const res = await fetch(`${url}/readyz`);
      assert.equal(res.status, status);
      assert.deepEqual(await res.json(), body);
    } finally {
      await doors.close();
    }
  }
});

test("/readyz with the real checks answers ready on the test database", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const { doors, url } = await startTestDoor();
  try {
    const res = await withProvider("stub", () => fetch(`${url}/readyz`));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ready", other_model_rows: 0 });
  } finally {
    await doors.close();
  }
});

// Review fix D1: a browser request can not reach the tools.

test("a body with a content type that is not application/json gets 415, also when a parameter names application/json", async () => {
  const { doors, url } = await startTestDoor();
  try {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    for (const ct of ["text/plain; x=application/json", "text/plain;charset=application/json", "application/x-www-form-urlencoded; a=application/json"]) {
      const res = await post(url, body, { "content-type": ct });
      assert.equal(res.status, 415, ct);
      assert.doesNotMatch(await res.text(), /capture_thought/, ct);
    }
  } finally {
    await doors.close();
  }
});

test("a request with an Origin header gets 403 on each route, and the log names the cause", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const mcp = await post(url, JSON.stringify(INITIALIZE), { origin: "https://example.com" });
    assert.equal(mcp.status, 403);
    assert.equal((await fetch(`${url}/healthz`, { headers: { origin: "https://example.com" } })).status, 403);
    // The same origin as the door is refused too: no browser client uses the private door.
    assert.equal((await post(url, JSON.stringify(INITIALIZE), { origin: url })).status, 403);
    await waitFor(() => lines.length >= 3);
    assert.ok(lines.every((l) => l.rejected_origin === true));
  } finally {
    await doors.close();
  }
});

// Review fix D2: /readyz makes at most one embedding call each 30 seconds.

test("/readyz shares one embedding call between parallel and repeated requests", async () => {
  let calls = 0;
  const readiness: Readiness = {
    database: async () => 1,
    embedding: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return [0];
    },
    otherModelRows: async () => 0,
  };
  const { doors, url } = await startTestDoor([], readiness);
  try {
    const parallel = await Promise.all([1, 2, 3].map(() => fetch(`${url}/readyz`)));
    assert.deepEqual(parallel.map((r) => r.status), [200, 200, 200]);
    assert.equal((await fetch(`${url}/readyz`)).status, 200);
    assert.equal(calls, 1);
  } finally {
    await doors.close();
  }
});

test("cacheFor keeps a result and an error for the time, then calls again", async () => {
  let t = 0;
  let calls = 0;
  const fail = cacheFor(async () => {
    calls++;
    throw new Error("down");
  }, 100, () => t);
  await assert.rejects(fail());
  await assert.rejects(fail());
  assert.equal(calls, 1);
  t = 100;
  await assert.rejects(fail());
  assert.equal(calls, 2);
});

// Review fix D4: the tests that the testing specialist found missing.

test("setPoolMax refuses a pool that exists, and close() releases it", dbTestOptions(), async () => {
  await prepareTestDatabase();
  const { doors } = await startTestDoor();
  await readVectorDims(); // The pool exists now.
  assert.throws(() => setPoolMax(10), /pool exists/);
  await doors.close();
  setPoolMax(DEFAULT_POOL_MAX); // closePool() ran.
});

test("/readyz answers 503 with failed database when the model count fails", async () => {
  const readiness: Readiness = {
    database: async () => 1,
    embedding: async () => [0],
    otherModelRows: async () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
  };
  const { doors, url } = await startTestDoor([], readiness);
  try {
    const res = await fetch(`${url}/readyz`);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { status: "not_ready", failed: "database", error_code: "OB_DB_UNAVAILABLE" });
  } finally {
    await doors.close();
  }
});

// Review pass 2: real clients keep working.

test("a POST with application/json and a charset parameter still reaches the transport", async () => {
  const { doors, url } = await startTestDoor();
  try {
    const res = await post(url, JSON.stringify(INITIALIZE), { "content-type": "application/json; charset=utf-8" });
    assert.equal(res.status, 200);
  } finally {
    await doors.close();
  }
});

test("parseHostList writes a bracketed IPv6 entry in the short form of URL.hostname", () => {
  assert.deepEqual(parseHostList("[FD00:0:0::1], Brain.Example"), ["[fd00::1]", "brain.example"]);
});

// Test-analyst group 1: a body-parser error keeps its own 4xx status.

test("an unsupported charset or encoding gets 415, not 500, and its log line has request_id", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const charset = await post(url, JSON.stringify(INITIALIZE), { "content-type": "application/json; charset=latin2" });
    assert.equal(charset.status, 415);
    const encoding = await post(url, JSON.stringify(INITIALIZE), { "content-encoding": "x-bogus" });
    assert.equal(encoding.status, 415);
    await waitFor(() => lines.filter((l) => l.http_status !== undefined).length >= 2);
    for (const line of lines) assert.match(String(line.request_id), /^[0-9a-f-]{36}$/);
    assert.ok(lines.every((l) => l.event !== "request_error"), "a 4xx is not a request_error");
  } finally {
    await doors.close();
  }
});

// Gate 2 item L2: the log writes only known MCP method names.

test("a method name that is not a known MCP method is logged as unknown", async () => {
  const lines: Array<Record<string, unknown>> = [];
  const { doors, url } = await startTestDoor(lines);
  try {
    const body = { jsonrpc: "2.0", id: 1, method: `x${"y".repeat(99)}`, params: {} };
    await (await post(url, JSON.stringify(body))).text();
    await waitFor(() => lines.length >= 1);
    assert.equal(lines[0].method, "unknown");
    assert.doesNotMatch(JSON.stringify(lines), /yyyy/);
  } finally {
    await doors.close();
  }
});
