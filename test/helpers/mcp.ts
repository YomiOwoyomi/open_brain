// MCP client helper for the tool tests.
//
// connectTools() makes one McpServer, adds the tools of one profile with
// registerTools(), and connects a real SDK client through an in-memory
// transport pair. The tests then call the tools as a real client does, with
// no process and no port.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools, STDIO, NOOP_CONTEXT, type DoorProfile, type RequestContext } from "../../src/tools.js";

export interface ToolClient {
  client: Client;
  /** Call one tool and return the text of the first content item and the error flag. */
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

export async function connectTools(profile: DoorProfile = STDIO, ctx: RequestContext = NOOP_CONTEXT): Promise<ToolClient> {
  const server = new McpServer({ name: "open-brain-test", version: "0.0.0" });
  registerTools(server, profile, ctx);
  return connectServer(server);
}

/** Connect a client to a server that the test made. */
export async function connectServer(server: McpServer): Promise<ToolClient> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tools-test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      return { text: content?.[0]?.text ?? "", isError: result.isError === true };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/**
 * Run fn and return each line that it writes to stderr. The lines are also
 * kept from the terminal, so a test that expects an error does not print it.
 */
export async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const original = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return out;
}
