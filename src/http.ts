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
//   1. the host check (hostHeaderValidation of the SDK),
//   2. GET /healthz,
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
import { registerTools, PRIVATE, type DoorProfile, type RequestContext } from "./tools.js";
import { closePool } from "./db.js";
import { VERSION } from "./version.js";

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
}

/** A JSON-RPC error body with no id, as the SDK writes it. */
function jsonRpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

/** Clean a host list: trim each name, drop the empty ones. */
export function parseHostList(value: string | readonly string[] | undefined): string[] {
  const items = typeof value === "string" ? value.split(",") : (value ?? []);
  return items.map((h) => h.trim()).filter((h) => h !== "");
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

  const app = express();
  // The X-Powered-By header names the framework, which no client needs.
  app.disable("x-powered-by");

  // 1. The host check runs first, so each route (also /healthz) needs a
  //    permitted Host header. This blocks DNS rebinding from a web page.
  app.use(hostHeaderValidation(allowedHosts));

  // 2. The liveness check. It does not call the database.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", version: VERSION });
  });

  // 4. The body parser. It reads only a JSON content type, so a POST with
  //    another content type reaches the transport with no body, and the
  //    transport rejects it with 415.
  app.use(express.json({ limit: BODY_LIMIT }));

  // 5. The MCP route.
  app.post("/mcp", (req, res) => {
    void handleMcpPost(req, res, profile, log);
  });
  // A stateless door has no SSE stream (GET) and no session (DELETE).
  app.all("/mcp", (_req, res) => {
    res.status(405).set("Allow", "POST").json(jsonRpcError(-32000, "Method not allowed."));
  });

  // Errors of the body parser: bad JSON gets 400, a large body gets 413.
  // Each other error gets 500 with no detail in the body.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const type = (err as { type?: unknown } | null)?.type;
    if (type === "entity.parse.failed") {
      res.status(400).json(jsonRpcError(-32700, "Parse error: Invalid JSON"));
    } else if (type === "entity.too.large") {
      res.status(413).json(jsonRpcError(-32000, `The request body is larger than ${BODY_LIMIT}.`));
    } else {
      log({ door: profile.name, event: "request_error", message: firstLine(err) });
      res.status(500).json(jsonRpcError(-32603, "Internal server error"));
    }
  });

  return app;
}

/** The first line of an error message, for the log. */
function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split("\n")[0];
}

/** Handle one POST /mcp with a new server, transport and ctx. */
async function handleMcpPost(req: Request, res: Response, profile: DoorProfile, log: LogFn): Promise<void> {
  // A JSON-RPC batch (an array) is refused: one request holds one message, so
  // the request log can have one line for each call.
  if (Array.isArray(req.body)) {
    res.status(400).json(jsonRpcError(-32600, "A batch request is not supported. Send one JSON-RPC message for each request."));
    return;
  }

  const requestId = randomUUID();
  const ctx: RequestContext = {
    requestId,
    // Task H1c keeps the record for the request log line.
    record() {},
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
  const app = createDoorApp({ profile: PRIVATE, allowedHosts: config.private.allowedHosts, log: config.log });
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
