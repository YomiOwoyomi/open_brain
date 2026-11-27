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
 * An error with a stable code.
 *
 * `message` must hold no secret, no row content and no query text, because
 * the tool wrapper writes it to stderr and to the tool result.
 * `next` is the next step for the user, for example "Run: npm run migrate".
 */
export class ObError extends Error {
  readonly code: ErrorCode;
  readonly next: string | null;

  constructor(code: ErrorCode, message: string, next: string | null = null) {
    super(message);
    this.name = "ObError";
    this.code = code;
    this.next = next;
  }
}

/** The link to the docs anchor of one code. */
export function docsLink(code: ErrorCode): string {
  return `See docs/errors.md#${code.toLowerCase()}`;
}
