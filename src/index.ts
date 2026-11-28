#!/usr/bin/env node
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools, STDIO, NOOP_CONTEXT } from "./tools.js";

const server = new McpServer({
  name: "open-brain",
  version: "1.0.0",
});

// The tools are in src/tools.ts, so the tests can use them without this file.
registerTools(server, STDIO, NOOP_CONTEXT);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Open Brain MCP server error:", err);
  process.exit(1);
});
