// The 5 MCP tools of Open Brain, and the door profiles.
//
// registerTools(server, profile, ctx) adds the tools of one profile to one
// McpServer. The start file (src/index.ts) calls it for stdio. The HTTP doors
// (a later task) call it once for each request, with a new ctx. The tests
// call it with an in-memory transport, so a test can use the tools with no
// process and no port.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { embed } from "./embeddings.js";
import { ObError, docsLink, type ErrorCode } from "./errors.js";
import {
  insertThought,
  invalidateThought,
  searchThoughts,
  listRecentThoughts,
  getBrainStats,
  formatThoughtForOutput,
} from "./db.js";

/** The names of the 5 tools. */
export const TOOL_NAMES = ["capture_thought", "invalidate_thought", "search_brain", "list_recent", "brain_stats"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** The scope values that a row can have. */
export const SCOPES = ["house", "work", "general"] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * One door profile holds each switch of one door. The profiles are constants
 * in the code, so a wrong value in .env can not open a write tool.
 */
export interface DoorProfile {
  /** The door name for the log line. */
  readonly name: "stdio" | "private" | "public";
  /** The tools that the door registers. A tool that is not here can not be called. */
  readonly tools: readonly ToolName[];
  /** True when capture_thought has the supersedes parameter. */
  readonly allowSupersede: boolean;
  /** A prefix for the stored source (public door), or null. */
  readonly sourcePrefix: string | null;
  /** The scopes that the door can read and write. */
  readonly allowedScopes: readonly Scope[];
  /** True when a tool error shows a fixed text with no detail. */
  readonly publicErrors: boolean;
}

/** Make the profile and its lists read-only at run time too. */
function profile(p: DoorProfile): DoorProfile {
  return Object.freeze({ ...p, tools: Object.freeze([...p.tools]), allowedScopes: Object.freeze([...p.allowedScopes]) });
}

export const STDIO: DoorProfile = profile({
  name: "stdio",
  tools: TOOL_NAMES,
  allowSupersede: true,
  sourcePrefix: null,
  allowedScopes: SCOPES,
  publicErrors: false,
});

export const PRIVATE: DoorProfile = profile({ ...STDIO, name: "private" });

/** Public door in Phase 2: the 3 read tools only. */
export const PUBLIC_READ: DoorProfile = profile({
  name: "public",
  tools: ["search_brain", "list_recent", "brain_stats"],
  allowSupersede: false,
  sourcePrefix: "public:",
  allowedScopes: ["house", "general"],
  publicErrors: true,
});

/** Public door in Phase 3: the 3 read tools and capture_thought with no supersedes. */
export const PUBLIC_CAPTURE: DoorProfile = profile({
  ...PUBLIC_READ,
  tools: ["capture_thought", "search_brain", "list_recent", "brain_stats"],
});

/** The values of one tool call that the request log line needs. */
export interface CallRecord {
  is_error: boolean;
  error_code: ErrorCode | null;
  degraded: boolean;
}

/**
 * The context of one request. Each HTTP request gets its own ctx, so two
 * parallel requests never share it. Stdio uses NOOP_CONTEXT.
 */
export interface RequestContext {
  readonly requestId: string;
  record(result: CallRecord): void;
}

export const NOOP_CONTEXT: RequestContext = Object.freeze({
  requestId: "stdio",
  record() {},
});

/** The fixed text of a tool error on the public door. */
export const PUBLIC_ERROR_TEXT = "Error: the request failed.";

/** The operation name of each tool, for the error text. */
const OPERATION: Record<ToolName, string> = {
  capture_thought: "Capture",
  invalidate_thought: "Invalidate",
  search_brain: "Search",
  list_recent: "List",
  brain_stats: "Stats",
};

/** Error codes of node-postgres and of the OS that mean "the database can not be reached". */
const DB_UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P03"]);

/**
 * Turn any error into an ObError. The message of the result has no
 * `detail`, no query parameter and no row content (redaction rule).
 */
export function classifyError(err: unknown): ObError {
  if (err instanceof ObError) return err;
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : String(err);
  // A Postgres class 08 code is a connection error.
  if (DB_UNAVAILABLE_CODES.has(code) || code.startsWith("08") || /timeout exceeded when trying to connect/i.test(message)) {
    return new ObError("OB_DB_UNAVAILABLE", "The database is not reachable.", "Check that Postgres runs and that DATABASE_URL is correct.");
  }
  // 42703 = undefined column: the database is older than the code.
  if (code === "42703") {
    return new ObError("OB_SCHEMA_OLD", "The database schema is older than the code.", "Run: npm run migrate");
  }
  // The pg message is one line and names the constraint or the cause.
  // err.detail (which can hold the row) is never read.
  return new ObError("OB_INTERNAL", message.split("\n")[0]);
}

/** The text of a tool result for one error. */
export function errorText(tool: ToolName, err: ObError, publicErrors: boolean): string {
  if (publicErrors) return PUBLIC_ERROR_TEXT;
  const parts = [`${err.code}: ${OPERATION[tool]} failed. ${err.message}`];
  // A failed capture never stores a row: each insert runs in one statement or one transaction.
  if (tool === "capture_thought") parts.push("Nothing was stored.");
  if (err.next) parts.push(err.next);
  parts.push(docsLink(err.code));
  return parts.join(" ");
}

type TextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** The value that a tool body returns: the text, and true for a degraded search. */
interface ToolOutput {
  text: string;
  degraded?: boolean;
}

/**
 * The one error wrapper for each tool. It runs the body, records the result
 * in ctx, and turns an error into a tool result. The error detail line on
 * stderr has the code and the message only.
 */
function wrap<A>(tool: ToolName, p: DoorProfile, ctx: RequestContext, body: (args: A) => Promise<ToolOutput>) {
  return async (args: A): Promise<TextResult> => {
    try {
      const out = await body(args);
      ctx.record({ is_error: false, error_code: null, degraded: out.degraded === true });
      return { content: [{ type: "text", text: out.text }] };
    } catch (err) {
      const ob = classifyError(err);
      console.error(`${ob.code}: ${tool} failed (request ${ctx.requestId}): ${ob.message}`);
      ctx.record({ is_error: true, error_code: ob.code, degraded: false });
      return { content: [{ type: "text", text: errorText(tool, ob, p.publicErrors) }], isError: true };
    }
  };
}

/** Add the tools of one profile to the server. */
export function registerTools(server: McpServer, p: DoorProfile = STDIO, ctx: RequestContext = NOOP_CONTEXT): void {
  const has = (t: ToolName) => p.tools.includes(t);

  // capture_thought: add a thought (content + optional source); embed and store in Postgres
  if (has("capture_thought")) {
    server.registerTool(
      "capture_thought",
      {
        title: "Capture thought",
        description:
          "Save a thought into your Open Brain. The content is embedded and stored so it can be found by semantic search later. Optional: set source (e.g. 'cursor', 'claude', 'slack').",
        // .strict(): an unknown key (for example a misspelled one) fails validation.
        inputSchema: z
          .object({
            content: z.string().describe("The thought or note to save"),
            source: z.string().optional().describe("Where this thought came from (e.g. cursor, claude)"),
          })
          .strict(),
      },
      wrap("capture_thought", p, ctx, async ({ content, source }: { content: string; source?: string }) => {
        const vector = await embed(content);
        const row = await insertThought({ content, embedding: vector, source: source ?? null });
        return { text: `Captured thought (id: ${row.id}). You can find it later with search_brain or list_recent.` };
      }),
    );
  }

  // invalidate_thought: soft-delete a thought by id so it stops appearing in search/list/stats
  if (has("invalidate_thought")) {
    server.registerTool(
      "invalidate_thought",
      {
        title: "Invalidate thought",
        description:
          "Mark a stored thought as invalid/obsolete by its id (soft-delete). It stops appearing in search_brain, list_recent, and brain_stats. The id comes from search_brain, list_recent, or capture_thought.",
        inputSchema: z
          .object({
            id: z.string().uuid().describe("Thought id from search_brain / list_recent / capture_thought"),
          })
          .strict(),
      },
      wrap("invalidate_thought", p, ctx, async ({ id }: { id: string }) => {
        const n = await invalidateThought(id);
        return {
          text:
            n > 0
              ? `Invalidated thought ${id}. It will no longer appear in search or recent lists.`
              : `No active thought ${id} (already invalidated or not found).`,
        };
      }),
    );
  }

  // search_brain: semantic search by meaning
  if (has("search_brain")) {
    server.registerTool(
      "search_brain",
      {
        title: "Search brain",
        description:
          "Search your Open Brain by meaning. Give a natural language query (e.g. 'career change', 'meeting with Sarah'); returns the most relevant thoughts.",
        inputSchema: z
          .object({
            query: z.string().describe("What to search for (by meaning)"),
            limit: z.number().min(1).max(50).optional().default(10),
          })
          .strict(),
      },
      wrap("search_brain", p, ctx, async ({ query, limit }: { query: string; limit: number }) => {
        const queryVector = await embed(query);
        const thoughts = await searchThoughts(queryVector, limit);
        return {
          text: thoughts.length === 0 ? "No matching thoughts found." : thoughts.map(formatThoughtForOutput).join("\n\n---\n\n"),
        };
      }),
    );
  }

  // list_recent: list recent thoughts (optionally filter by days)
  if (has("list_recent")) {
    server.registerTool(
      "list_recent",
      {
        title: "List recent thoughts",
        description: "List thoughts you captured recently. Optionally limit to the last N days (e.g. 7 for this week).",
        inputSchema: z
          .object({
            limit: z.number().min(1).max(100).optional().default(20),
            days: z.number().min(1).optional().describe("Only show thoughts from the last N days"),
          })
          .strict(),
      },
      wrap("list_recent", p, ctx, async ({ limit, days }: { limit: number; days?: number }) => {
        const thoughts = await listRecentThoughts(limit, days);
        return {
          text: thoughts.length === 0 ? "No thoughts in this range." : thoughts.map(formatThoughtForOutput).join("\n\n---\n\n"),
        };
      }),
    );
  }

  // brain_stats: counts and activity
  if (has("brain_stats")) {
    server.registerTool(
      "brain_stats",
      {
        title: "Brain stats",
        description: "See how many thoughts are in your Open Brain and recent activity (last 7 and 30 days).",
        inputSchema: z.object({}).strict(),
      },
      wrap("brain_stats", p, ctx, async () => {
        const stats = await getBrainStats();
        return { text: `Total thoughts: ${stats.total}\nLast 7 days: ${stats.last_7_days}\nLast 30 days: ${stats.last_30_days}` };
      }),
    );
  }
}
