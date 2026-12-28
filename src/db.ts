import pg from "pg";
import pgvector from "pgvector/pg";
import type { Pool } from "pg";
import { ObError, redactKeys } from "./errors.js";
import { REQUIRED_SCHEMA_VERSION, readSchemaVersion } from "./migrate.js";
import { candidateCount, escapeLike, fuseResults, partTokens, toTsQuery, wordTokens } from "./search.js";

export interface ThoughtRow {
  id: string;
  content: string;
  embedding: number[];
  people: string[];
  topics: string[];
  type: string | null;
  action_items: string[];
  source: string | null;
  /** One of the values of SCOPES (src/tools.ts). */
  scope: string;
  created_at: Date;
}

/** The columns that each read returns, in the form that parseThoughtRow() reads. */
const ROW_COLUMNS = "id, content, embedding::text, people, topics, type, action_items, source, scope, created_at";

let pool: Pool | null = null;
/** The URL that the current pool uses. getPool() compares it with each call. */
let poolUrl: string | null = null;

/** The parts of a database URL that name one database. */
export interface DatabaseIdentity {
  host: string;
  port: string;
  database: string;
}

/** Host names that all mean "this machine" (the 127.x.x.x range is checked separately). */
const LOCAL_HOSTS = new Set(["localhost", "0.0.0.0", "::1", "[::1]", "host.docker.internal"]);

/** Give each name for "this machine" one form, so two forms of one address compare as equal. */
function normalizeHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (LOCAL_HOSTS.has(host) || /^127\./.test(host)) return "localhost";
  return host;
}

/** Query parameters that the pg driver reads to change the host, port, user or database. */
const OVERRIDE_PARAMS = ["host", "hostaddr", "port", "db", "database", "dbname", "user"];

/**
 * Read the host, port and database name from a test database URL.
 *
 * The test guard must check the same database that the pg driver connects
 * to. For that reason the function refuses each URL form where the driver
 * can take the database from a different place than the URL path:
 *   - a protocol other than postgres:// or postgresql:// (for example socket:)
 *   - a query parameter that sets the host, port, user or database
 *   - a "%" in the database name, because two decoders can read it differently
 */
export function describeTestDatabase(url: string): DatabaseIdentity {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("TEST_DATABASE_URL must start with postgres:// or postgresql://.");
  }
  for (const name of OVERRIDE_PARAMS) {
    if (parsed.searchParams.has(name)) {
      throw new Error(`TEST_DATABASE_URL must not set "${name}" as a query parameter. Put it in the URL itself.`);
    }
  }
  const rawName = parsed.pathname.replace(/^\//, "");
  if (rawName.includes("%")) {
    throw new Error("The test database name must not contain encoded characters.");
  }
  // With no host or port in the URL, pg reads PGHOST and PGPORT, so the guard
  // could check a different server than the one pg connects to.
  if (!parsed.hostname || !parsed.port) {
    throw new Error("TEST_DATABASE_URL must name the host and the port, for example localhost:54329.");
  }
  // pg reads an encoded host (for example %2Ftmp) as a Unix socket folder.
  if (parsed.hostname.includes("%")) {
    throw new Error("The test database host must not contain encoded characters.");
  }
  return {
    host: normalizeHost(parsed.hostname),
    port: parsed.port,
    database: rawName,
  };
}

/**
 * Read the host, port and database name of DATABASE_URL, to compare it with
 * the test URL. Returns null when DATABASE_URL is not set. Throws when it is
 * set but can not be read, because then the comparison could not protect it.
 */
function describeRealDatabase(env: NodeJS.ProcessEnv): DatabaseIdentity | null {
  const url = env.DATABASE_URL;
  if (!url?.trim()) return null;
  // A query parameter can move pg to another host, port or database, so the
  // comparison below would check the wrong database. Refuse it in test mode.
  let params: URLSearchParams | null = null;
  try {
    params = new URL(url.trim()).searchParams;
  } catch {
    // The parse error is reported below.
  }
  for (const name of OVERRIDE_PARAMS) {
    if (params?.has(name)) {
      throw new Error(
        `DATABASE_URL sets "${name}" as a query parameter, so test mode can not prove that the test database is a different one. Unset DATABASE_URL for the test run.`,
      );
    }
  }
  try {
    const parsed = new URL(url.trim());
    // With no host or port in the URL, pg uses PGHOST and PGPORT, then
    // localhost and 5432. Use the same defaults, so the comparison checks
    // the server that pg would connect to.
    return {
      host: normalizeHost(parsed.hostname || env.PGHOST || "localhost"),
      port: parsed.port || env.PGPORT || "5432",
      database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    };
  } catch {
    throw new Error(
      "DATABASE_URL can not be read, so test mode can not prove that the test database is a different one. Unset DATABASE_URL for the test run.",
    );
  }
}

/**
 * Select the database URL from the environment.
 *
 * Normal mode: use DATABASE_URL.
 * Test mode (OPEN_BRAIN_TEST=1): use TEST_DATABASE_URL only, and throw unless
 *   1. TEST_DATABASE_URL is set,
 *   2. its database name ends in "_test" (see describeTestDatabase), and
 *   3. it does not name the same database as DATABASE_URL. The check compares
 *      host, port and name, so "localhost" and "127.0.0.1" count as the same.
 * These rules make sure that a test can never change the real database.
 *
 * The function takes the environment as a parameter, so a test can call it
 * with no change to process.env.
 */
export function resolveDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPEN_BRAIN_TEST === "1") {
    const testUrl = env.TEST_DATABASE_URL?.trim();
    if (!testUrl) {
      throw new Error("OPEN_BRAIN_TEST=1 needs TEST_DATABASE_URL. The real DATABASE_URL is not used in test mode.");
    }
    const test = describeTestDatabase(testUrl);
    if (!/^[A-Za-z0-9_]+_test$/.test(test.database)) {
      throw new Error("The test database name must end in _test. The test mode refuses to use this database.");
    }
    const real = describeRealDatabase(env);
    if (real && real.host === test.host && real.port === test.port && real.database === test.database) {
      throw new Error("TEST_DATABASE_URL names the same database as DATABASE_URL. Tests need a separate database.");
    }
    return testUrl;
  }
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is required");
  return url;
}

/** The default number of connections in the pool. */
export const DEFAULT_POOL_MAX = 5;
let poolMax = DEFAULT_POOL_MAX;

/**
 * Set the number of connections of the next pool (Gate 1 item G37). A wait for
 * a free connection counts against connectionTimeoutMillis and then shows as
 * OB_DB_UNAVAILABLE, so the test of 10 parallel calls sets a size of 10 and a
 * slow runner can not fail it. Call it before the first query or after
 * closePool(): a pool that exists keeps its size, so the call throws.
 */
export function setPoolMax(max: number): void {
  if (!Number.isInteger(max) || max < 1) throw new Error("The pool size must be a whole number of 1 or more.");
  if (pool) throw new Error("The pool exists. Call closePool() before setPoolMax().");
  poolMax = max;
}

function getPool(): Pool {
  // Read the URL again on each call. If the mode or the URL changed after the
  // pool was made (for example, test mode turned on late), refuse to use the
  // old pool, because it can point at the real database.
  const url = resolveDatabaseUrl();
  if (pool && url !== poolUrl) {
    throw new Error("The database URL changed after the pool was made. Call closePool() first.");
  }
  if (!pool) {
    poolUrl = url;
    pool = new pg.Pool({
      connectionString: url,
      max: poolMax,
      // Fail a connection attempt after 5 seconds, not after the OS timeout.
      connectionTimeoutMillis: 5_000,
      // Postgres stops a statement that runs longer than 10 seconds.
      statement_timeout: 10_000,
    });
    // An idle connection can fail (for example, when Postgres restarts).
    // Without this handler the error would stop the whole process.
    pool.on("error", (err) => {
      console.error(`Database pool error: ${redactKeys(err.message)}`);
    });
    // A connection that is in use can fail too (for example, Postgres ends it
    // during a query). The query gets the error, but the client can also emit
    // an "error" event after it is released. With no listener, that event
    // would stop the whole process, so each new connection gets one.
    pool.on("connect", (client) => {
      client.on("error", (err) => {
        console.error(`Database connection error: ${redactKeys(err.message)}`);
      });
    });
  }
  return pool;
}

/**
 * Close the pool and its connections. Tests call it at the end, so Node can
 * exit. A later call of getPool() makes a new pool.
 */
export async function closePool(): Promise<void> {
  if (pool) {
    const current = pool;
    pool = null;
    poolUrl = null;
    await current.end();
  }
}

/**
 * Check that the database has the schema version that the code needs.
 * Throws OB_SCHEMA_OLD when the version is lower (for example, a database
 * that has no schema_migrations table is version 0). The HTTP mode calls it
 * at start (task H1b).
 */
export async function checkSchemaVersion(): Promise<number> {
  const version = await readSchemaVersion(getPool());
  if (version < REQUIRED_SCHEMA_VERSION) {
    throw new ObError(
      "OB_SCHEMA_OLD",
      `The database is at schema version ${version}, and the code needs version ${REQUIRED_SCHEMA_VERSION}.`,
      "Run: npm run migrate",
    );
  }
  return version;
}

export async function insertThought(params: {
  content: string;
  embedding: number[];
  people?: string[];
  topics?: string[];
  type?: string | null;
  action_items?: string[];
  source?: string | null;
  scope: string;
  /** The model that made the embedding (getEmbeddingModelName()). */
  embedding_model: string;
  /**
   * The id of a valid fact that the new fact replaces, or null. The read,
   * the insert and the invalidation of the old row run in one transaction.
   */
  supersedes?: string | null;
}): Promise<ThoughtRow> {
  const client = await getPool().connect();
  try {
    if (params.supersedes) return await insertSuperseding(client, params, params.supersedes);
    return await insertRow(client, params);
  } finally {
    releaseClient(client);
  }
}

/**
 * Connections whose ROLLBACK failed. Such a connection can still be inside an
 * open or aborted transaction, so releaseClient() destroys it and the pool
 * never gives it to the next caller.
 */
const brokenClients = new WeakSet<pg.PoolClient>();

/** Roll back the transaction of the client. A failure marks the client as broken and is not thrown, so the real error stays. */
async function rollback(client: pg.PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    brokenClients.add(client);
  }
}

/** Give the client back to the pool, or destroy it when its ROLLBACK failed. */
function releaseClient(client: pg.PoolClient): void {
  client.release(brokenClients.has(client));
}

/** The next step of a supersede error that a new id can fix. */
const SUPERSEDE_NEXT = "Run search_brain to find the current fact, then try again with its id.";

/**
 * Insert a fact that replaces the fact `oldId`, in one transaction:
 *   1. Read the old row. No row gives OB_SUPERSEDE_NOT_FOUND. An invalid row
 *      gives OB_SUPERSEDE_INVALID. Another scope gives OB_VALIDATION.
 *   2. Insert the new row.
 *   3. Invalidate the old row with a guarded UPDATE (WHERE invalidated_at
 *      IS NULL). 0 rows means that a parallel capture replaced it first:
 *      OB_SUPERSEDE_CONFLICT.
 * Each error rolls back, so nothing is stored and the old row stays as it was.
 * The read takes no row lock: with a lock, the second of two parallel
 * captures would wait and then get OB_SUPERSEDE_INVALID, not the conflict.
 */
async function insertSuperseding(
  client: pg.PoolClient,
  params: Parameters<typeof insertThought>[0],
  oldId: string
): Promise<ThoughtRow> {
  await client.query("BEGIN");
  try {
    const old = await client.query<{ scope: string; invalidated_at: Date | null; superseded_by: string | null }>(
      "SELECT scope, invalidated_at, superseded_by FROM thoughts WHERE id = $1::uuid",
      [oldId]
    );
    const row = old.rows[0];
    if (!row) {
      throw new ObError("OB_SUPERSEDE_NOT_FOUND", `The fact ${oldId} to replace was not found.`, SUPERSEDE_NEXT);
    }
    if (row.invalidated_at) {
      const by = row.superseded_by ? `, replaced by ${row.superseded_by}` : "";
      throw new ObError("OB_SUPERSEDE_INVALID", `The fact ${oldId} to replace is already invalid${by}.`, SUPERSEDE_NEXT);
    }
    if (row.scope !== params.scope) {
      throw new ObError(
        "OB_VALIDATION",
        `The new fact has scope ${params.scope}, and the fact ${oldId} has scope ${row.scope}. A fact can replace only a fact of the same scope.`,
        // The old scope can be the wrong one (for example a private fact in general), so the text gives both ways.
        `If the old scope is correct, capture it again with scope ${row.scope}. ` +
          "To change the scope, capture the new fact with no supersedes, then call invalidate_thought with the old id."
      );
    }
    const inserted = await insertRow(client, params);
    const upd = await client.query(
      `UPDATE thoughts
         SET invalidated_at = now(), updated_at = now(), superseded_by = $2::uuid
       WHERE id = $1::uuid AND invalidated_at IS NULL`,
      [oldId, inserted.id]
    );
    if ((upd.rowCount ?? 0) === 0) {
      throw new ObError("OB_SUPERSEDE_CONFLICT", `Another capture replaced the fact ${oldId}; read it first.`);
    }
    await client.query("COMMIT");
    return inserted;
  } catch (err) {
    await rollback(client);
    throw err;
  }
}

/** Insert one row with the given client. */
async function insertRow(client: pg.PoolClient, params: Parameters<typeof insertThought>[0]): Promise<ThoughtRow> {
  const embeddingSql = pgvector.toSql(params.embedding);
  const res = await client.query<ThoughtRow>(
    `INSERT INTO thoughts (content, embedding, people, topics, type, action_items, source, scope, embedding_model)
     VALUES ($1, $2::vector, $3::text[], $4::text[], $5, $6::text[], $7, $8, $9)
     RETURNING ${ROW_COLUMNS}`,
    [
      params.content,
      embeddingSql,
      params.people ?? [],
      params.topics ?? [],
      params.type ?? null,
      params.action_items ?? [],
      params.source ?? null,
      params.scope,
      params.embedding_model,
    ]
  );
  const row = res.rows[0];
  if (!row) throw new Error("Insert failed");
  return parseThoughtRow(row as unknown as Record<string, unknown>);
}

// Soft-delete a thought by id: mark it invalidated so it stops appearing in reads.
// Idempotent — re-invalidating an already-invalid (or missing) row affects 0 rows.
export async function invalidateThought(id: string): Promise<number> {
  const client = await getPool().connect();
  try {
    const res = await client.query(
      `UPDATE thoughts
         SET invalidated_at = now(), updated_at = now()
       WHERE id = $1::uuid AND invalidated_at IS NULL`,
      [id]
    );
    return res.rowCount ?? 0;
  } finally {
    releaseClient(client);
  }
}

function parseThoughtRow(row: Record<string, unknown>): ThoughtRow {
  let vec: number[] = [];
  const e = row.embedding;
  if (Array.isArray(e)) vec = e as number[];
  else if (typeof e === "string") vec = e.startsWith("[") ? JSON.parse(e) : parsePgVector(e);
  return {
    id: row.id as string,
    content: row.content as string,
    embedding: vec,
    people: (row.people as string[]) ?? [],
    topics: (row.topics as string[]) ?? [],
    type: (row.type as string | null) ?? null,
    action_items: (row.action_items as string[]) ?? [],
    source: (row.source as string | null) ?? null,
    scope: row.scope as string,
    created_at: new Date(row.created_at as string),
  };
}

function parsePgVector(s: string): number[] {
  if (typeof s !== "string") return [];
  const trimmed = s.replace(/^\[|\]$/g, "").trim();
  if (!trimmed) return [];
  return trimmed.split(",").map((n) => parseFloat(n.trim()));
}

/** The input of one hybrid search. */
export interface SearchParams {
  /** The query text, for the part tokens and the word tokens. */
  query: string;
  /** The query embedding, or null for a degraded search (text list only). */
  embedding: number[] | null;
  /** The scopes to search. */
  scopes: readonly string[];
  /** The active embedding model. The vector list uses only its rows. */
  model: string;
  /** The count of rows to return. */
  limit: number;
}

/**
 * Hybrid search: one vector list and one text list, merged with reciprocal
 * rank fusion (see src/search.ts). Each list has max(20, limit) rows.
 *
 * - Vector list: the rows of the active model with the smallest cosine
 *   distance. The query runs with index scans off, so Postgres applies the
 *   scope filter before the limit. (The HNSW index filters after its scan
 *   and can return too few rows for a small scope.)
 * - Text list: the rows whose content contains a part token (ILIKE, with
 *   % and _ escaped), or that match a word token in the full-text index.
 *   Substring matches come first (the longest part token, then the newest
 *   row), then the full-text matches by ts_rank. Rows of each model count.
 */
export async function searchThoughts(params: SearchParams): Promise<ThoughtRow[]> {
  const n = candidateCount(params.limit);
  const parts = partTokens(params.query);
  const tsQuery = toTsQuery(wordTokens(params.query));
  const client = await getPool().connect();
  try {
    let vectorRows: Record<string, unknown>[] = [];
    if (params.embedding) {
      await client.query("BEGIN");
      try {
        // SET LOCAL ends with the transaction, so the pool connection is not changed.
        await client.query("SET LOCAL enable_indexscan = off");
        const res = await client.query<Record<string, unknown>>(
          `SELECT ${ROW_COLUMNS}
           FROM thoughts
           WHERE invalidated_at IS NULL AND scope = ANY($2::text[]) AND embedding_model = $3
           ORDER BY embedding <=> $1::vector
           LIMIT $4`,
          [pgvector.toSql(params.embedding), params.scopes, params.model, n]
        );
        await client.query("COMMIT");
        vectorRows = res.rows;
      } catch (err) {
        await rollback(client);
        throw err;
      }
    }

    let textRows: Record<string, unknown>[] = [];
    if (parts.length > 0 || tsQuery !== null) {
      const res = await client.query<Record<string, unknown>>(
        `SELECT ${ROW_COLUMNS}, m.sub_len
         FROM thoughts t
         LEFT JOIN LATERAL (
           SELECT max(char_length(p.tok)) AS sub_len
           FROM unnest($2::text[], $3::text[]) AS p(tok, pat)
           WHERE t.content ILIKE '%' || p.pat || '%' ESCAPE '\\'
         ) m ON true
         WHERE t.invalidated_at IS NULL AND t.scope = ANY($1::text[])
           AND (m.sub_len IS NOT NULL
                OR ($4::text IS NOT NULL AND t.content_tsv @@ to_tsquery('simple', $4::text)))
         ORDER BY (m.sub_len IS NOT NULL) DESC,
                  m.sub_len DESC NULLS LAST,
                  CASE WHEN m.sub_len IS NOT NULL THEN t.created_at END DESC,
                  CASE WHEN $4::text IS NOT NULL THEN ts_rank(t.content_tsv, to_tsquery('simple', $4::text)) ELSE 0 END DESC,
                  t.created_at DESC
         LIMIT $5`,
        [params.scopes, parts, parts.map(escapeLike), tsQuery, n]
      );
      textRows = res.rows;
    }

    // Merge the two lists by id.
    const byId = new Map<string, ThoughtRow>();
    for (const r of [...vectorRows, ...textRows]) byId.set(r.id as string, parseThoughtRow(r));
    const order = fuseResults(
      vectorRows.map((r) => r.id as string),
      textRows.map((r) => ({ id: r.id as string, substring: r.sub_len != null })),
      params.limit
    );
    return order.map((id) => byId.get(id)!);
  } finally {
    releaseClient(client);
  }
}

/** The newest rows of the given scopes, optionally only of the last `days` days. */
export async function listRecentThoughts(
  scopes: readonly string[],
  limit: number = 20,
  days?: number
): Promise<ThoughtRow[]> {
  const client = await getPool().connect();
  try {
    if (days != null) {
      const res = await client.query<Record<string, unknown>>(
        `SELECT ${ROW_COLUMNS}
         FROM thoughts
         WHERE invalidated_at IS NULL AND scope = ANY($3::text[])
           AND created_at >= now() - ($2::text || ' days')::interval
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit, days, scopes]
      );
      return res.rows.map(parseThoughtRow);
    }
    const res = await client.query<Record<string, unknown>>(
      `SELECT ${ROW_COLUMNS}
       FROM thoughts
       WHERE invalidated_at IS NULL AND scope = ANY($2::text[])
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit, scopes]
    );
    return res.rows.map(parseThoughtRow);
  } finally {
    releaseClient(client);
  }
}

/** Counts of the valid rows of the given scopes (the scope list of the door). */
export async function getBrainStats(scopes: readonly string[]): Promise<{
  total: number;
  last_7_days: number;
  last_30_days: number;
}> {
  const client = await getPool().connect();
  try {
    const res = await client.query<{ total: string; last_7: string; last_30: string }>(
      `SELECT
         count(*)::text AS total,
         count(*) FILTER (WHERE created_at >= now() - interval '7 days')::text AS last_7,
         count(*) FILTER (WHERE created_at >= now() - interval '30 days')::text AS last_30
       FROM thoughts
       WHERE invalidated_at IS NULL AND scope = ANY($1::text[])`,
      [scopes]
    );
    const row = res.rows[0];
    return {
      total: parseInt(row?.total ?? "0", 10),
      last_7_days: parseInt(row?.last_7 ?? "0", 10),
      last_30_days: parseInt(row?.last_30 ?? "0", 10),
    };
  } finally {
    releaseClient(client);
  }
}

/**
 * The size of the vector column `thoughts.embedding` (G23), or null when the
 * column has no fixed size. For the pgvector type, the type modifier in the
 * catalog is the size: vector(768) has atttypmod 768.
 */
export async function readVectorDims(): Promise<number | null> {
  const res = await getPool().query<{ dims: number }>(
    "SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'thoughts'::regclass AND attname = 'embedding' AND NOT attisdropped",
  );
  const dims = res.rows[0]?.dims;
  return typeof dims === "number" && dims > 0 ? dims : null;
}

/**
 * The count of valid rows whose embedding_model is not the active model
 * (NULL counts as another model). The vector search does not see these rows.
 * The HTTP mode prints this count in the start line and in /readyz.
 */
export async function countOtherModelRows(model: string): Promise<number> {
  const res = await getPool().query<{ n: string }>(
    "SELECT count(*)::text AS n FROM thoughts WHERE invalidated_at IS NULL AND embedding_model IS DISTINCT FROM $1",
    [model]
  );
  return parseInt(res.rows[0]?.n ?? "0", 10);
}

export function formatThoughtForOutput(t: ThoughtRow): string {
  const meta: string[] = [];
  if (t.people?.length) meta.push(`People: ${t.people.join(", ")}`);
  if (t.topics?.length) meta.push(`Topics: ${t.topics.join(", ")}`);
  if (t.type) meta.push(`Type: ${t.type}`);
  if (t.action_items?.length) meta.push(`Action items: ${t.action_items.join("; ")}`);
  const metaLine = meta.length ? `[${meta.join(" | ")}]\n` : "";
  return `${metaLine}${t.content}\n— ${t.created_at.toISOString().slice(0, 10)}${t.source ? ` (${t.source})` : ""} · scope: ${t.scope} · id: ${t.id}`;
}
