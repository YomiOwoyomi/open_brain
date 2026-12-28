// Error codes of Open Brain.
//
// Each tool error and each start error starts with a stable code. The file
// docs/errors.md has one anchor for each code, with the cause and the fix.
// This module has no imports, so each other module can use it with no cycle.

export const ERROR_CODES = [
  "OB_CONFIG_MISSING",
  "OB_CONFIG_INVALID",
  "OB_SCHEMA_OLD",
  "OB_VALIDATION",
  "OB_EMBEDDING_UNAVAILABLE",
  "OB_DB_UNAVAILABLE",
  "OB_SUPERSEDE_NOT_FOUND",
  "OB_SUPERSEDE_INVALID",
  "OB_SUPERSEDE_CONFLICT",
  "OB_INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Replace each text that looks like an API key with "[redacted]".
 *
 * An error of a library can quote the key that it used. The error text goes
 * into a log or a tool result, so the key must not stay in it. The patterns
 * are wide on purpose: a removed word costs less than a key in a log.
 */
export function redactKeys(text: string): string {
  return (
    text
      // The value of an Authorization header, of any type.
      .replace(/\b(Bearer)\s+[A-Za-z0-9._~+\/=*-]{8,}/gi, "$1 [redacted]")
      // An OpenAI key. OpenAI quotes a key with stars in the middle, so * is permitted.
      // The text before it must not be a letter or a digit ("task-management" is not a key).
      .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_*-]{8,}/g, "[redacted]")
      // A Google key.
      .replace(/AIza[A-Za-z0-9_*-]{8,}/g, "[redacted]")
  );
}

/**
 * An error with a stable code.
 *
 * `message` must hold no secret, no row content and no query text, because
 * the tool wrapper writes it to stderr and to the tool result. The
 * constructor removes key-like text, so no caller can forget it.
 * `next` is the next step for the user, for example "Run: npm run migrate".
 */
export class ObError extends Error {
  readonly code: ErrorCode;
  readonly next: string | null;

  constructor(code: ErrorCode, message: string, next: string | null = null) {
    super(redactKeys(message));
    this.name = "ObError";
    this.code = code;
    this.next = next;
  }
}

/** The link to the docs anchor of one code. */
export function docsLink(code: ErrorCode): string {
  return `See docs/errors.md#${code.toLowerCase()}`;
}

/** Error codes of node-postgres and of the OS that mean "the database can not be reached". */
const DB_UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P03", "53300"]);

/** SQLSTATEs that mean "the schema is older than the code". */
const SCHEMA_OLD_CODES = new Set(["42703", "42P01", "42704"]);

/**
 * Turn any error into an ObError. The message of the result has no
 * `detail`, no query parameter and no row content (redaction rule).
 */
export function classifyError(err: unknown): ObError {
  if (err instanceof ObError) return err;
  const e = err as { code?: unknown; message?: unknown; constraint?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : String(err);
  // A Postgres class 08 code is a connection error.
  if (DB_UNAVAILABLE_CODES.has(code) || code.startsWith("08") || /timeout exceeded when trying to connect/i.test(message)) {
    return new ObError("OB_DB_UNAVAILABLE", "The database is not reachable.", "Check that Postgres runs and that DATABASE_URL is correct.");
  }
  // 57014 = a statement ran longer than statement_timeout.
  if (code === "57014") {
    return new ObError("OB_DB_UNAVAILABLE", "The database did not answer in time.", "Check the load of Postgres, then try again.");
  }
  // 42703 = undefined column, 42P01 = undefined table, 42704 = undefined
  // object (for example, no vector type): the database is older than the code.
  if (SCHEMA_OLD_CODES.has(code)) {
    return new ObError("OB_SCHEMA_OLD", "The database schema is older than the code.", "Run: npm run migrate");
  }
  // A Postgres error (a 5-character SQLSTATE): the message can quote an input
  // value (for example: invalid input syntax for type uuid, then the value),
  // so only the code and the constraint name are kept. err.detail is never read.
  // Each SQLSTATE has a digit; a 5-letter Node code such as EPERM has none.
  if (/^(?=.*\d)[0-9A-Z]{5}$/.test(code)) {
    const constraint = typeof e?.constraint === "string" ? ` (constraint ${e.constraint})` : "";
    return new ObError("OB_INTERNAL", `Database error ${code}${constraint}.`);
  }
  // Another error (from this code or a library): its first line.
  return new ObError("OB_INTERNAL", message.split("\n")[0]);
}
