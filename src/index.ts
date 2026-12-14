#!/usr/bin/env node
// The start file of Open Brain.
//
// OPEN_BRAIN_MODE selects the mode:
//   stdio (default) one MCP server on stdin and stdout, for a local client.
//   http            the private door on PRIVATE_PORT (default 8787), with all 5 tools.
//                   The start checks the configuration (exit code 78 for each
//                   fault) and the database (exit code 78 for an old schema,
//                   1 for a database that is down after 60 seconds).
// The tools are in src/tools.ts and the doors in src/http.ts, so the tests can
// use them without this file. Only this file calls process.exit.
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools, STDIO, PRIVATE, NOOP_CONTEXT } from "./tools.js";
import { startDoors, type RunningDoors } from "./http.js";
import { checkHttpConfig, formatProblem, runStartChecks, DEFAULT_START_DEPS, isConfigExit } from "./config.js";
import { classifyError, docsLink } from "./errors.js";
import { closePool } from "./db.js";
import { VERSION } from "./version.js";

/**
 * The address that the private door listens on. In the container it is each
 * interface of the container. The Compose file publishes the port on the
 * tailnet address only (TAILNET_IP), so the port is not open on the LAN.
 */
const LISTEN_HOST = "0.0.0.0";

async function startStdio(): Promise<void> {
  const server = new McpServer({ name: "open-brain", version: VERSION });
  registerTools(server, STDIO, NOOP_CONTEXT);
  await server.connect(new StdioServerTransport());
}

/** The exit code for a configuration or schema fault (EX_CONFIG of sysexits.h). */
const EXIT_CONFIG = 78;

/** Write one JSON line to stderr. */
function logLine(line: Record<string, unknown>): void {
  process.stderr.write(`${JSON.stringify(line)}\n`);
}

async function startHttp(env: NodeJS.ProcessEnv): Promise<void> {
  // 1. The configuration check: one line for each problem, names only.
  const { config, problems } = checkHttpConfig(env);
  if (!config) {
    for (const p of problems) console.error(formatProblem(p));
    process.exit(EXIT_CONFIG);
  }

  // 2. The database checks, with a retry while the database starts.
  let result;
  try {
    result = await runStartChecks(env, {
      ...DEFAULT_START_DEPS,
      onRetry: (err, attempt) => logLine({ event: "start_retry", attempt, error_code: err.code }),
    });
  } catch (err) {
    const ob = classifyError(err);
    console.error(`${ob.code}: ${ob.message}${ob.next ? ` ${ob.next}` : ""} ${docsLink(ob.code)}`);
    await closePool().catch(() => {});
    process.exit(isConfigExit(ob) ? EXIT_CONFIG : 1);
  }

  // 3. The listeners.
  const doors: RunningDoors = await startDoors({
    private: { port: config.privatePort, host: LISTEN_HOST, allowedHosts: config.privateAllowedHosts },
  });

  // 4. The start line: no secret and no address.
  logLine({
    event: "start",
    mode: "http",
    version: VERSION,
    doors: [{ name: PRIVATE.name, port: doors.ports.private, tools: PRIVATE.tools, scopes: PRIVATE.allowedScopes }],
    embedding_provider: config.provider,
    schema_version: result.schemaVersion,
    other_model_rows: result.otherModelRows,
  });

  // The shutdown handler: close the listeners and the pool, then exit.
  // docker stop sends SIGTERM; Ctrl+C sends SIGINT.
  const shutdown = (signal: string) => {
    logLine({ event: "shutdown", signal });
    doors.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

async function main(): Promise<void> {
  const mode = process.env.OPEN_BRAIN_MODE?.trim() || "stdio";
  if (mode === "stdio") return startStdio();
  if (mode === "http") return startHttp(process.env);
  throw new Error(`OPEN_BRAIN_MODE must be stdio or http, not ${JSON.stringify(mode)}.`);
}

main().catch((err) => {
  console.error("Open Brain MCP server error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
