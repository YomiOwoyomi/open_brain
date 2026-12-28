// The HTTP doors of Open Brain.
//
// createDoorApp() builds the Express app of one door. startDoors() starts the
// listeners and returns one close function for the shutdown. Tests import both
// and listen on port 0, so a test never needs a fixed port.
//
// Each door is stateless: each POST /mcp gets a new McpServer, a new transport
// and a new request context (ctx), so two parallel requests share nothing. A
// stateless transport can serve one request only (SDK 1.27.1).
//
// The app is built by hand on express(), not with createMcpExpressApp(),
// because that helper runs express.json() before each other middleware
// (Gate 1 item G1). The middleware order is:
//   0. the request log (one JSON line for each request, also a rejected one),
//   1. the host check (hostHeaderValidation of the SDK), then the refusal of
//      each request with an Origin header (no browser on this door),
//   2. GET /healthz and GET /readyz,
//   3. (public door, task U2: the limits and the sign-in),
//   4. express.json() with a limit of 100 kb,
//   5. the /mcp route.
// No door adds CORS headers.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { registerTools, PRIVATE, type CallRecord, type DoorProfile, type RequestContext } from "./tools.js";
import { closePool, checkSchemaVersion, countOtherModelRows } from "./db.js";
import { embed, getEmbeddingModelName } from "./embeddings.js";
import { classifyError, redactKeys, type ErrorCode } from "./errors.js";
import { VERSION } from "./version.js";
import { parseHostList } from "./config.js";

// parseHostList is in src/config.ts (the configuration check uses it with no
// load of Express). The tests import it from here too.
export { parseHostList };

/** One JSON log line. The doors inject the function, so a test can read the lines. */
export type LogFn = (line: Record<string, unknown>) => void;

/** The default log function: one JSON line on stderr. */
export const stderrJsonLog: LogFn = (line) => {
  process.stderr.write(`${JSON.stringify(line)}\n`);
};

/** The maximum size of a request body. A larger body gets 413. */
export const BODY_LIMIT = "100kb";

export interface DoorOptions {
  /** The profile of the door: PRIVATE now, a PUBLIC_* profile in task U2. Never STDIO (G20). */
  profile: DoorProfile;
  /** The host names that the Host header can name. An empty list is refused. */
  allowedHosts: readonly string[];
  /** The log function. Default: JSON lines on stderr. */
  log?: LogFn;
  /** The checks of /readyz. Default: the real database and embedder. A test gives its own. */
  readiness?: Readiness;
}

/** The three checks of /readyz. Each one throws when its part is not ready. */
export interface Readiness {
  /** One database query that also checks the schema version (OB_SCHEMA_OLD when it is old). */
  database: () => Promise<unknown>;
  /** One embedding call. */
  embedding: () => Promise<unknown>;
  /** The count of valid rows whose model is not the active model. */
  otherModelRows: () => Promise<number>;
}

const DEFAULT_READINESS: Readiness = {
  database: checkSchemaVersion,
  embedding: () => embed("open brain readiness check"),
  otherModelRows: () => countOtherModelRows(getEmbeddingModelName()),
};

/** The body of /readyz. */
export type ReadinessResult =
  | { status: "ready"; other_model_rows: number }
  | { status: "not_ready"; failed: "database" | "schema" | "embedding"; error_code: ErrorCode };

/** How long /readyz keeps the result of the embedding check (review fix D2). */
export const READINESS_EMBEDDING_TTL_MS = 30_000;

/**
 * Wrap fn so that its promise (a result or an error) is kept for ttlMs.
 * Parallel calls share the one pending promise, so only one check runs at a
 * time. /readyz uses it for the embedding call, which can cost money with a
 * cloud provider: polling /readyz then makes at most one call each 30 seconds.
 */
export function cacheFor<T>(fn: () => Promise<T>, ttlMs: number, now: () => number = Date.now): () => Promise<T> {
  let entry: { at: number; promise: Promise<T> } | null = null;
  return () => {
    const t = now();
    if (entry === null || t - entry.at >= ttlMs) entry = { at: t, promise: fn() };
    return entry.promise;
  };
}

/** Run the checks in order and stop at the first that fails. */
export async function checkReadiness(r: Readiness): Promise<ReadinessResult> {
  try {
    await r.database();
  } catch (err) {
    const ob = classifyError(err);
    return { status: "not_ready", failed: ob.code === "OB_SCHEMA_OLD" ? "schema" : "database", error_code: ob.code };
  }
  try {
    await r.embedding();
  } catch (err) {
    return { status: "not_ready", failed: "embedding", error_code: classifyError(err).code };
  }
  try {
    return { status: "ready", other_model_rows: await r.otherModelRows() };
  } catch (err) {
    return { status: "not_ready", failed: "database", error_code: classifyError(err).code };
  }
}

/** The MCP method names that the request log writes as they are. Each other name is "unknown". */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "logging/setLevel",
  "completion/complete",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
]);

/** The maximum length of a rejected host name in the log. */
const MAX_LOGGED_HOST = 255;
/** The maximum length of the request path in the log. */
const MAX_LOGGED_PATH = 128;

/** The values of the MCP call of one request, for its log line. */
interface CallInfo {
  method: string | null;
  tool: string | null;
  record: CallRecord | null;
}

/** The host name of a Host header, as the SDK host check reads it, or null. */
function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

/**
 * The request log middleware. It gives each request an id, and it writes one
 * JSON line when the response ends: door, method, tool, http_status, is_error,
 * error_code, degraded and duration_ms. A line never has the note content,
 * the query, the source value or a token.
 */
function requestLog(profile: DoorProfile, allowedHosts: readonly string[], log: LogFn) {
  const hostVariable = profile.name === "public" ? "PUBLIC_ALLOWED_HOSTS" : "PRIVATE_ALLOWED_HOSTS";
  return (req: Request, res: Response, next: NextFunction) => {
    const started = process.hrtime.bigint();
    const call: CallInfo = { method: null, tool: null, record: null };
    res.locals.requestId = randomUUID();
    res.locals.call = call;
    let written = false;
    // "close" comes after "finish", and also when the client goes away first.
    res.once("close", () => {
      if (written) return;
      written = true;
      const isCall = call.method === "tools/call";
      const line: Record<string, unknown> = {
        request_id: res.locals.requestId,
        door: profile.name,
        http_method: req.method,
        // The client chooses the path, so the log keeps 128 characters at most.
        path: req.path.slice(0, MAX_LOGGED_PATH),
        method: call.method,
        tool: call.tool,
        http_status: res.statusCode,
        // A call that the wrapper did not record (for example invalid input,
        // which the SDK rejects before the wrapper runs) counts as an error (G32).
        is_error: isCall ? (call.record?.is_error ?? true) : null,
        error_code: call.record?.error_code ?? null,
        degraded: call.record?.degraded ?? false,
        duration_ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      };
      // A browser request: the Origin value is not logged (the client chooses it).
      if (res.locals.rejectedOrigin === true) {
        line.rejected_origin = true;
        line.hint = "A request with an Origin header (a browser) is refused on this door.";
      }
      // A rejected host: the name (cut to 255 characters) and the variable to change.
      const hostname = hostnameOf(req.headers.host);
      if (res.statusCode === 403 && (hostname === null || !allowedHosts.includes(hostname))) {
        line.rejected_host = (req.headers.host ?? "").slice(0, MAX_LOGGED_HOST);
        line.hint = `Add the host name to ${hostVariable} if it is correct.`;
      }
      log(line);
    });
    next();
  };
}

/** A JSON-RPC error body with no id, as the SDK writes it. */
function jsonRpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

/**
 * Build the Express app of one door.
 *
 * Throws for the STDIO profile (a door must name a door profile, G20), for a
 * public profile (the public door needs the sign-in of task U2, so a public
 * door with no sign-in can not start by mistake), and for an empty host list.
 */
export function createDoorApp(options: DoorOptions): Express {
  const { profile } = options;
  if (profile.name === "stdio") {
    throw new Error("A door needs a door profile (PRIVATE or PUBLIC_*), not STDIO.");
  }
  if (profile.name === "public") {
    throw new Error("The public door needs the sign-in of task U2. It is not available yet.");
  }
  const allowedHosts = parseHostList(options.allowedHosts);
  if (allowedHosts.length === 0) {
    throw new Error("The host list of the door is empty. Set PRIVATE_ALLOWED_HOSTS.");
  }
  const log = options.log ?? stderrJsonLog;
  const baseReadiness = options.readiness ?? DEFAULT_READINESS;
  // The embedding check is kept for 30 seconds; the database checks run each time.
  const readiness: Readiness = {
    ...baseReadiness,
    embedding: cacheFor(baseReadiness.embedding, READINESS_EMBEDDING_TTL_MS),
  };

  const app = express();
  // The X-Powered-By header names the framework, which no client needs.
  app.disable("x-powered-by");

  // 0. The request log (task H1c). It runs before the host check, so a
  //    rejected host also gets a line.
  app.use(requestLog(profile, allowedHosts, log));

  // 1. The host check, so each route (also /healthz) needs a permitted Host
  //    header. This blocks DNS rebinding from a web page.
  app.use(hostHeaderValidation(allowedHosts));

  // 1b. No browser request (review fix D1). A web page on a tailnet device
  //     can send a POST to the door address with no CORS preflight. Each
  //     browser sends an Origin header with such a request, and no MCP client
  //     of the private door sends one, so a request with Origin is refused.
  app.use((req, res, next) => {
    if (req.headers.origin !== undefined) {
      res.locals.rejectedOrigin = true;
      res.status(403).json(jsonRpcError(-32000, "A browser request is not permitted on this door."));
      return;
    }
    next();
  });

  // 2. The liveness check. It does not call the database.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", version: VERSION });
  });

  // 2b. The readiness check of the private door: the database and its schema,
  //     and one embedding call. The public door has no /readyz.
  app.get("/readyz", (_req, res) => {
    checkReadiness(readiness)
      .then((result) => {
        res.status(result.status === "ready" ? 200 : 503).json(result);
      })
      // checkReadiness() catches each check, so this is a last guard: an
      // unhandled rejection would stop the whole process.
      .catch(() => {
        if (!res.headersSent) res.status(503).json({ status: "not_ready", failed: "internal" });
      });
  });

  // 4. The body parser. It reads only a JSON content type, so a POST with
  //    another content type reaches the transport with no body, and the
  //    transport rejects it with 415.
  app.use(express.json({ limit: BODY_LIMIT }));

  // 5. The MCP route.
  app.post("/mcp", (req, res) => {
    // Only a body that express.json() parsed reaches the transport (review
    // fix D1). The SDK checks only that the Content-Type contains
    // "application/json", so "text/plain; x=application/json" would skip the
    // parser, its 100 kb limit and the batch check, and the transport would
    // read the raw body itself.
    if (!req.is("application/json") || req.body === undefined) {
      res.status(415).json(jsonRpcError(-32000, "Unsupported Media Type: Content-Type must be application/json"));
      return;
    }
    void handleMcpPost(req, res, profile, log);
  });
  // A stateless door has no SSE stream (GET) and no session (DELETE).
  app.all("/mcp", (_req, res) => {
    res.status(405).set("Allow", "POST").json(jsonRpcError(-32000, "Method not allowed."));
  });

  // Errors of the body parser: bad JSON gets 400, a large body gets 413, and
  // each other client error of the parser (for example an unsupported charset
  // or encoding, 415) keeps its own 4xx status. Each other error gets 500 with
  // no detail in the body, and one log line with the request id.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const e = err as { type?: unknown; status?: unknown; expose?: unknown } | null;
    if (e?.type === "entity.parse.failed") {
      res.status(400).json(jsonRpcError(-32700, "Parse error: Invalid JSON"));
    } else if (e?.type === "entity.too.large") {
      res.status(413).json(jsonRpcError(-32000, `The request body is larger than ${BODY_LIMIT}.`));
    } else if (typeof e?.status === "number" && e.status >= 400 && e.status < 500 && e.expose === true) {
      // A client error that the parser made safe to show (http-errors sets expose for 4xx).
      res.status(e.status).json(jsonRpcError(-32000, firstLine(err)));
    } else {
      log({ request_id: res.locals.requestId, door: profile.name, event: "request_error", message: firstLine(err) });
      res.status(500).json(jsonRpcError(-32603, "Internal server error"));
    }
  });

  return app;
}

/** The first line of an error message, with no key-like text. */
function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactKeys(message.split("\n")[0]);
}

/** Handle one POST /mcp with a new server, transport and ctx. */
async function handleMcpPost(req: Request, res: Response, profile: DoorProfile, log: LogFn): Promise<void> {
  // A JSON-RPC batch (an array) is refused: one request holds one message, so
  // the request log can have one line for each call.
  if (Array.isArray(req.body)) {
    res.status(400).json(jsonRpcError(-32600, "A batch request is not supported. Send one JSON-RPC message for each request."));
    return;
  }

  // The request log middleware made the id and the call values.
  const requestId = res.locals.requestId as string;
  const call = res.locals.call as CallInfo;
  // The method and the tool name for the log line. A tool name that is not in
  // the profile is written as "unknown", so a client can not put text of its
  // choice into the log.
  const body = req.body as { method?: unknown; params?: { name?: unknown } } | undefined;
  if (typeof body?.method === "string") {
    // Only a known MCP method name goes into the log (Gate 2 item L2), so a
    // client can not put text of its choice into the log.
    call.method = KNOWN_METHODS.has(body.method) ? body.method : "unknown";
    if (body.method === "tools/call") {
      const name = body.params?.name;
      call.tool = typeof name === "string" && (profile.tools as readonly string[]).includes(name) ? name : "unknown";
    }
  }

  const ctx: RequestContext = {
    requestId,
    // The wrapper of the tool records the result for the log line.
    record(result) {
      call.record = result;
    },
    // An error detail line or a degraded-search line, as JSON with the request id (G36).
    log(entry) {
      log({ request_id: requestId, door: profile.name, ...entry });
    },
  };

  const server = new McpServer({ name: "open-brain", version: VERSION });
  registerTools(server, profile, ctx);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  // Close the server and the transport when the response ends or the client goes away.
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    // express.json() already read the body, so the transport gets it as parsedBody.
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    log({ request_id: requestId, door: profile.name, event: "request_error", message: firstLine(err) });
    if (!res.headersSent) res.status(500).json(jsonRpcError(-32603, "Internal server error"));
  }
}

/** Start one app on a port and host. Port 0 picks a free port (tests). */
function listen(app: Express, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

/** Close one listener and each open connection. */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    // A client can keep a connection open (keep-alive). Close it, so the shutdown does not wait.
    server.closeAllConnections();
  });
}

export interface DoorsConfig {
  /** The private door: all 5 tools, on the tailnet. */
  private: { port: number; host: string; allowedHosts: readonly string[] };
  log?: LogFn;
  /** The checks of /readyz (tests only). Default: the real database and embedder. */
  readiness?: Readiness;
}

export interface RunningDoors {
  /** The ports that the doors listen on (the real port when the config gave 0). */
  ports: { private: number };
  /** Close the listeners and then the database pool. The SIGTERM handler calls it. */
  close(): Promise<void>;
}

/**
 * Start the doors. Phase 1 has the private door only. The public door comes
 * with task U2.
 */
export async function startDoors(config: DoorsConfig): Promise<RunningDoors> {
  // The private door always uses the PRIVATE profile (G20): no caller can give it another one.
  const app = createDoorApp({ profile: PRIVATE, allowedHosts: config.private.allowedHosts, log: config.log, readiness: config.readiness });
  const server = await listen(app, config.private.port, config.private.host);
  let closing: Promise<void> | null = null;
  return {
    ports: { private: (server.address() as AddressInfo).port },
    close() {
      // A second call (for example SIGTERM and then SIGINT) waits for the first one.
      closing ??= closeServer(server).then(() => closePool());
      return closing;
    },
  };
}
