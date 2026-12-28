// The 5 MCP tools of Open Brain, and the door profiles.
//
// registerTools(server, profile, ctx) adds the tools of one profile to one
// McpServer. The start file (src/index.ts) calls it for stdio. The HTTP doors
// (src/http.ts) call it once for each request, with a new ctx. The tests
// call it with an in-memory transport, so a test can use the tools with no
// process and no port.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { embed, getEmbeddingModelName, MAX_EMBED_INPUT } from "./embeddings.js";
import { ObError, classifyError, docsLink, type ErrorCode } from "./errors.js";
import { partTokens, wordTokens } from "./search.js";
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

/**
 * The scope values that a row can have. The database check thoughts_scope_check
 * (migration 002) has the same list, so a new value also needs a new migration.
 */
export const SCOPES = ["house", "work", "career", "personal", "general"] as const;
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
 * One line that a tool writes to the log: an error detail, or the note of a
 * degraded search. It has the code and the message only, never row content,
 * a query or a token (redaction rule).
 */
export interface ToolLogEntry {
  event: "tool_error" | "search_degraded";
  tool: ToolName;
  code: ErrorCode;
  message: string;
}

/**
 * The context of one request. Each HTTP request gets its own ctx, so two
 * parallel requests never share it. Stdio uses NOOP_CONTEXT.
 */
export interface RequestContext {
  readonly requestId: string;
  record(result: CallRecord): void;
  /**
   * Write one tool log line (Gate 1 item G36). A door writes it as JSON with
   * request_id. With no log function, the line goes to stderr as plain text.
   */
  log?(entry: ToolLogEntry): void;
}

export const NOOP_CONTEXT: RequestContext = Object.freeze({
  requestId: "stdio",
  record() {},
});

/** The plain stderr text of one tool log line (stdio, and a ctx with no log function). */
export function plainLogLine(entry: ToolLogEntry, requestId: string): string {
  const what = entry.event === "tool_error" ? "failed" : "is degraded";
  return `${entry.code}: ${entry.tool} ${what} (request ${requestId}): ${entry.message}`;
}

/** Write one tool log line through ctx.log, or as plain text to stderr. */
function writeToolLog(ctx: RequestContext, entry: ToolLogEntry): void {
  if (ctx.log) ctx.log(entry);
  else console.error(plainLogLine(entry, ctx.requestId));
}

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

// classifyError() is in src/errors.ts, so the start code (a later task) can
// use it with no import of the tool layer. Tests import it from here too.
export { classifyError };

/** The codes of a capture error that can come after the write started. */
const RESULT_UNKNOWN_CODES: ReadonlySet<ErrorCode> = new Set(["OB_DB_UNAVAILABLE", "OB_INTERNAL"]);

/** The text for such an error, in place of "Nothing was stored." */
export const RESULT_UNKNOWN_TEXT = "The result is unknown. Run list_recent before you try again.";

/** The text of a tool result for one error. */
export function errorText(tool: ToolName, err: ObError, publicErrors: boolean): string {
  if (publicErrors) return PUBLIC_ERROR_TEXT;
  const parts = [`${err.code}: ${OPERATION[tool]} failed. ${err.message}`];
  // A capture runs in one statement or one transaction, so it stores all or
  // nothing. But after a lost connection or a database error, the client can
  // not know if the COMMIT happened, so the text says that the result is unknown.
  if (tool === "capture_thought") {
    parts.push(RESULT_UNKNOWN_CODES.has(err.code) ? RESULT_UNKNOWN_TEXT : "Nothing was stored.");
  }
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
      writeToolLog(ctx, { event: "tool_error", tool, code: ob.code, message: ob.message });
      ctx.record({ is_error: true, error_code: ob.code, degraded: false });
      return { content: [{ type: "text", text: errorText(tool, ob, p.publicErrors) }], isError: true };
    }
  };
}

/** The maximum length of content and query in characters: the length at which the embedders cut a text. */
export const MAX_TEXT = MAX_EMBED_INPUT;

/** The maximum number of words in a note. A longer note goes into a Google Doc, and the brain stores a summary with its link. */
export const MAX_NOTE_WORDS = 800;

/** The Drive folder for the long notes. The client makes the document: the server does not connect to Google. */
const NOTES_FOLDER = "Open Brain Notes";

/** The maximum value of list_recent days (10 years). A larger value overflows the date math in Postgres. */
export const MAX_DAYS = 3650;

/** The maximum length of the source value that the client sends. */
export const MAX_SOURCE = 64;

/** What each scope is for. The type makes a new scope with no text here a compile error. */
const SCOPE_USE: Record<Scope, string> = {
  house: "home facts",
  work: "project facts",
  career: "the job search",
  personal: "private facts such as family and health",
  general: "other facts that are not private",
};

/**
 * The guidance line of each tool description. It names only the scopes of the
 * door, so a public door does not tell a client about a scope that it refuses.
 */
function scopeGuidance(p: DoorProfile): string {
  const uses = p.allowedScopes.map((s) => `\`${s}\` for ${SCOPE_USE[s]}`);
  const last = uses.pop();
  // Two items get "a and b". Three or more get "a, b, and c".
  const list = uses.length > 1 ? `${uses.join(", ")}, and ${last}` : [...uses, last].join(" and ");
  return `Use ${list}. Use \`all\` only when the user asks across topics.`;
}

/** The validation message for scope. It lists the scopes of the door. */
function scopeMessage(p: DoorProfile): string {
  return `scope is required. Use one of: ${p.allowedScopes.join(", ")} (search and list also accept all) (OB_VALIDATION)`;
}

/** The scope field of capture_thought: one scope of the door. */
function captureScope(p: DoorProfile) {
  const message = scopeMessage(p);
  return z
    .enum(p.allowedScopes as [Scope, ...Scope[]], { errorMap: () => ({ message }) })
    .describe(`The scope of the fact: ${p.allowedScopes.join(", ")}. ${scopeGuidance(p)}`);
}

/** The scope field of search_brain and list_recent: one scope of the door, or all. */
function readScope(p: DoorProfile) {
  const message = scopeMessage(p);
  return z
    .enum(["all", ...p.allowedScopes] as [string, ...string[]], { errorMap: () => ({ message }) })
    .describe(`The scope to read: ${p.allowedScopes.join(", ")} or all. ${scopeGuidance(p)}`);
}

/** A text field with a minimum of 1 character, and the messages for a missing, a wrong and an empty value. */
function requiredText(field: string) {
  return z
    .string({
      errorMap: (issue, ctx) => {
        if (issue.code === "too_big") {
          return { message: `${field} is too long: ${String(ctx.data).length} characters. The limit is ${issue.maximum} (OB_VALIDATION)` };
        }
        if (issue.code === "too_small") return { message: `${field} is empty. Give at least 1 character (OB_VALIDATION)` };
        if (issue.code === "invalid_type") {
          // ctx.data is undefined for a missing field, and another type for a wrong value.
          const what = ctx.data === undefined ? "is required" : "must be text";
          return { message: `${field} ${what} (OB_VALIDATION)` };
        }
        return { message: ctx.defaultError };
      },
    })
    .min(1);
}

/**
 * A text field with a length of 1 to `max` characters. The message names the
 * limit and the actual length. (A length counts UTF-16 units, as JavaScript does.)
 */
function boundedText(field: string, max: number) {
  return requiredText(field).max(max);
}

/** The number of words in a text. A word is a piece of text between white space. */
function countWords(text: string): number {
  return text.trim().split(/\s+/u).length;
}

/**
 * The content field of capture_thought. A note above one of the two limits is
 * refused, and the message tells the client to make a Google Doc.
 *
 * One check tests both limits, words first, so a refused note gets one message
 * only. With .max() and a second check, zod gives two messages. For that
 * reason the published schema has no maxLength, and the description gives the limits.
 * The folder name has single quotes: the SDK shows the message as JSON, which
 * puts a backslash before a double quote.
 */
function noteField() {
  return requiredText("content")
    .superRefine((text, ctx) => {
      const words = countWords(text);
      let excess: string;
      if (words > MAX_NOTE_WORDS) excess = `${words} words. The limit is ${MAX_NOTE_WORDS}.`;
      else if (text.length > MAX_TEXT) excess = `${text.length} characters. The limit is ${MAX_TEXT}.`;
      else return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `content is too long: ${excess} Save the full note as a Google Doc in the Drive folder '${NOTES_FOLDER}'. ` +
          "Then capture a short summary with the link of the document (OB_VALIDATION)",
      });
    })
    .describe(`The thought or note to save: a maximum of ${MAX_NOTE_WORDS} words and ${MAX_TEXT} characters`);
}

/** The supersedes field of capture_thought (only on a profile with allowSupersede). */
const SUPERSEDES_FIELD = z
  .string()
  .uuid({ message: "supersedes must be the id (a UUID) of a stored fact (OB_VALIDATION)" })
  .optional()
  .describe(
    "Optional: the id of a fact that this fact replaces (for example an old filter size). The old fact becomes invalid in the same step.",
  );

/** The source that a public capture with no source stores (after the prefix). */
const UNKNOWN_SOURCE = "unknown";

/**
 * The source field. The client value has a maximum of 64 characters in each
 * mode, before a prefix is added. With no prefix (private door and stdio), a
 * value that starts with "public:" fails, with no regard to case or outer
 * spaces, so only the public door can store a public source.
 */
function sourceField(p: DoorProfile) {
  const text = boundedText("source", MAX_SOURCE);
  const field =
    p.sourcePrefix === null
      ? // Format characters (for example a zero-width space) are removed first, so they can not hide the prefix.
        text.refine((v) => !/^public:/i.test(v.replace(/\p{Cf}/gu, "").trim()), {
          message: "source must not start with public: on this door (OB_VALIDATION)",
        })
      : text;
  return field.optional().describe("Where this thought came from (e.g. cursor, claude)");
}

/** The source to store: the prefix of the door and the client value (or "unknown"). */
function storedSource(p: DoorProfile, source: string | undefined): string | null {
  if (p.sourcePrefix === null) return source ?? null;
  return `${p.sourcePrefix}${source ?? UNKNOWN_SOURCE}`;
}

/** The first line of a degraded search result. */
export const DEGRADED_NOTE =
  "Note: the vector search is not available (OB_EMBEDDING_UNAVAILABLE). These results come from the text match only.";

/** The scope list for a read: all means each scope of the door. */
function scopesFor(p: DoorProfile, scope: string): readonly string[] {
  return scope === "all" ? p.allowedScopes : [scope];
}

/**
 * Add the tools of one profile to the server. The profile and ctx have no
 * default (Gate 2 item G20): a caller that forgot them would get all 5 tools,
 * each scope and the full error text, so each caller must name a profile.
 */
export function registerTools(server: McpServer, p: DoorProfile, ctx: RequestContext): void {
  const has = (t: ToolName) => p.tools.includes(t);

  // capture_thought: add a thought (content, scope, optional source); embed and store in Postgres
  if (has("capture_thought")) {
    server.registerTool(
      "capture_thought",
      {
        title: "Capture thought",
        description:
          "Save a thought into your Open Brain. The content is embedded and stored so it can be found by semantic search later. " +
          `scope is required. ${scopeGuidance(p)} Optional: set source (e.g. 'cursor', 'claude', 'slack'). ` +
          `A note has a maximum of ${MAX_NOTE_WORDS} words. If a note is longer, save the full note as a Google Doc in the Drive folder '${NOTES_FOLDER}'. ` +
          "Then capture a title, a short summary with the exact values, and the link of the document. " +
          "If you can not make the document, tell the user. Do not cut or split the note.",
        // .strict(): an unknown key (for example a misspelled one) fails
        // validation. The public profile has no supersedes field, so a public
        // call that sends it fails and stores nothing.
        inputSchema: z
          .object({
            content: noteField(),
            scope: captureScope(p),
            source: sourceField(p),
            ...(p.allowSupersede ? { supersedes: SUPERSEDES_FIELD } : ({} as { supersedes?: typeof SUPERSEDES_FIELD })),
          })
          .strict(),
      },
      wrap(
        "capture_thought",
        p,
        ctx,
        async ({ content, scope, source, supersedes }: { content: string; scope: Scope; source?: string; supersedes?: unknown }) => {
          // The schema has a supersedes field only when the profile permits it.
          const oldId = p.allowSupersede && typeof supersedes === "string" ? supersedes : null;
          // The embedding comes first, before a transaction opens: if it fails, nothing is stored.
          const vector = await embed(content);
          const row = await insertThought({
            content,
            embedding: vector,
            source: storedSource(p, source),
            scope,
            embedding_model: getEmbeddingModelName(),
            supersedes: oldId,
          });
          const replaced = oldId ? ` It replaces ${oldId}, which is now invalid.` : "";
          return {
            text: `Captured thought (id: ${row.id}, scope: ${row.scope}).${replaced} You can find it later with search_brain or list_recent.`,
          };
        },
      ),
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

  // search_brain: search by meaning in the given scope
  if (has("search_brain")) {
    server.registerTool(
      "search_brain",
      {
        title: "Search brain",
        description:
          "Search your Open Brain by meaning. Give a natural language query (e.g. 'furnace filter size', 'meeting with Sarah'); returns the most relevant thoughts. " +
          `scope is required. ${scopeGuidance(p)} ` +
          `If a result links to a Google Doc in '${NOTES_FOLDER}' and you need the full text, open that document.`,
        inputSchema: z
          .object({
            query: boundedText("query", MAX_TEXT).describe("What to search for (by meaning)"),
            scope: readScope(p),
            limit: z.number().int().min(1).max(50).optional().default(10),
          })
          .strict(),
      },
      wrap("search_brain", p, ctx, async ({ query, scope, limit }: { query: string; scope: string; limit: number }) => {
        // If the embedding fails, the search is degraded: it returns the text list only.
        let queryVector: number[] | null = null;
        try {
          queryVector = await embed(query);
        } catch (err) {
          const ob = classifyError(err);
          // Only a failed or slow embedding call degrades the search. A configuration
          // error (for example no API key) fails, so it does not stay hidden.
          if (ob.code !== "OB_EMBEDDING_UNAVAILABLE") throw ob;
          writeToolLog(ctx, { event: "search_degraded", tool: "search_brain", code: ob.code, message: ob.message });
        }
        const degraded = queryVector === null;
        if (degraded && partTokens(query).length === 0 && wordTokens(query).length === 0) {
          return { text: `${DEGRADED_NOTE}\n\nNo searchable word in the query.`, degraded };
        }
        const thoughts = await searchThoughts({
          query,
          embedding: queryVector,
          scopes: scopesFor(p, scope),
          model: getEmbeddingModelName(),
          limit,
        });
        const body = thoughts.length === 0 ? "No matching thoughts found." : thoughts.map(formatThoughtForOutput).join("\n\n---\n\n");
        return { text: degraded ? `${DEGRADED_NOTE}\n\n${body}` : body, degraded };
      }),
    );
  }

  // list_recent: list recent thoughts of the given scope (optionally filter by days)
  if (has("list_recent")) {
    server.registerTool(
      "list_recent",
      {
        title: "List recent thoughts",
        description:
          "List thoughts you captured recently. Optionally limit to the last N days (e.g. 7 for this week). " +
          `scope is required. ${scopeGuidance(p)}`,
        inputSchema: z
          .object({
            scope: readScope(p),
            limit: z.number().int().min(1).max(100).optional().default(20),
            days: z.number().int().min(1).max(MAX_DAYS).optional().describe("Only show thoughts from the last N days"),
          })
          .strict(),
      },
      wrap("list_recent", p, ctx, async ({ scope, limit, days }: { scope: string; limit: number; days?: number }) => {
        const thoughts = await listRecentThoughts(scopesFor(p, scope), limit, days);
        return {
          text: thoughts.length === 0 ? "No thoughts in this range." : thoughts.map(formatThoughtForOutput).join("\n\n---\n\n"),
        };
      }),
    );
  }

  // brain_stats: counts and activity of the scopes of the door
  if (has("brain_stats")) {
    server.registerTool(
      "brain_stats",
      {
        title: "Brain stats",
        description: "See how many thoughts are in your Open Brain and recent activity (last 7 and 30 days).",
        inputSchema: z.object({}).strict(),
      },
      wrap("brain_stats", p, ctx, async () => {
        const stats = await getBrainStats(p.allowedScopes);
        return { text: `Total thoughts: ${stats.total}\nLast 7 days: ${stats.last_7_days}\nLast 30 days: ${stats.last_30_days}` };
      }),
    );
  }
}
