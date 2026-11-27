// MCP client helper for the tool tests.
//
// connectTools() makes one McpServer, adds the tools with registerTools(),
// and connects a real SDK client through an in-memory transport pair. The
// tests then call the tools as a real client does, with no process and no port.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../../src/tools.js";

export interface ToolClient {
  client: Client;
  /** Call one tool and return the text of the first content item and the error flag. */
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

export async function connectTools(): Promise<ToolClient> {
  const server = new McpServer({ name: "open-brain-test", version: "0.0.0" });
  registerTools(server);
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
