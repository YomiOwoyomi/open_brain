#!/usr/bin/env node
// The start file of Open Brain.
//
// OPEN_BRAIN_MODE selects the mode:
//   stdio (default) one MCP server on stdin and stdout, for a local client.
//   http            the private door on PRIVATE_PORT (default 8787), with all 5 tools.
// The tools are in src/tools.ts and the doors in src/http.ts, so the tests can
// use them without this file. Only this file calls process.exit.
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools, STDIO, NOOP_CONTEXT } from "./tools.js";
import { startDoors, parseHostList, type RunningDoors } from "./http.js";
import { VERSION } from "./version.js";

/** The default port of the private door. */
const DEFAULT_PRIVATE_PORT = 8787;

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

async function startHttp(env: NodeJS.ProcessEnv): Promise<void> {
  const port = env.PRIVATE_PORT?.trim() ? Number(env.PRIVATE_PORT) : DEFAULT_PRIVATE_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PRIVATE_PORT must be a port number from 1 to 65535.");
  }
  const doors: RunningDoors = await startDoors({
    private: { port, host: LISTEN_HOST, allowedHosts: parseHostList(env.PRIVATE_ALLOWED_HOSTS) },
  });

  // The shutdown handler: close the listeners and the pool, then exit.
  // docker stop sends SIGTERM; Ctrl+C sends SIGINT.
  const shutdown = (signal: string) => {
    process.stderr.write(`${JSON.stringify({ event: "shutdown", signal })}\n`);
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
