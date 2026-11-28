#!/usr/bin/env node
/**
 * Apply the base schema and the migrations to the database of DATABASE_URL.
 *
 * Usage: npm run build, then npm run migrate
 *
 * The logic is in src/migrate.ts (applyMigrations). This file only selects
 * the database and the schema file. The server never runs it: the owner runs
 * it by hand after approval.
 *
 * The script refuses to run in test mode (OPEN_BRAIN_TEST=1). It loads .env,
 * so in test mode it could change the real database. The tests call
 * applyMigrations() with the guarded test URL instead (Gate 2 item G11).
 */

/** Stop with a message and exit code 1. */
function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

// Check the test flag before .env is read, and again after.
if (process.env.OPEN_BRAIN_TEST === "1") {
  fail("npm run migrate refuses to run with OPEN_BRAIN_TEST=1. The tests apply the migrations themselves.");
}
await import("dotenv/config");
if (process.env.OPEN_BRAIN_TEST === "1") {
  fail("OPEN_BRAIN_TEST=1 is set in .env. Remove it: it is for a test shell only.");
}

// The provider selects the vector size of a new table (1536 for openai, 768
// for the others). With no value, the old default could make a 1536-value
// table on an Ollama server, and each capture would then fail. So migrate
// needs an explicit value (Gate 2 item G23).
if (!process.env.EMBEDDING_PROVIDER?.trim()) {
  fail("EMBEDDING_PROVIDER is not set. Set it in .env (openai, google or ollama), then run npm run migrate again.");
}

// The compiled code is in dist/. Give a clear step when it is missing.
let migrate, db, embeddings;
try {
  migrate = await import("../dist/migrate.js");
  db = await import("../dist/db.js");
  embeddings = await import("../dist/embeddings.js");
} catch {
  fail("dist/ is missing or old. Run: npm run build");
}

const pg = (await import("pg")).default;

let url;
let schemaFile;
let backfill;
try {
  url = db.resolveDatabaseUrl();
  // OpenAI vectors have 1536 values (schema.sql); the other providers have 768.
  schemaFile = embeddings.resolveProvider() === "openai" ? "schema.sql" : "schema-ollama.sql";
  // Rows with no model get the model of the active provider, if the vector size agrees.
  backfill = { model: embeddings.getEmbeddingModelName(), dims: embeddings.getEmbeddingDims() };
} catch (err) {
  fail(err.message);
}

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
try {
  await client.connect();
  const { applied, labeled } = await migrate.applyMigrations(client, schemaFile, backfill);
  const version = await migrate.readSchemaVersion(client);
  if (applied.length === 0) {
    console.log(`OK: the database is current (schema version ${version}, ${schemaFile}).`);
  } else {
    console.log(`OK: applied migration ${applied.join(", ")} (schema version ${version}, ${schemaFile}).`);
  }
  if (labeled > 0) console.log(`OK: ${labeled} row(s) with no model now have the model ${backfill.model}.`);
} catch (err) {
  // The message only: a pg error detail can hold row content.
  fail(err.message);
} finally {
  await client.end().catch(() => {});
}
