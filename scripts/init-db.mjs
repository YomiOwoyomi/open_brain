#!/usr/bin/env node
/**
 * Create the thoughts table (and pgvector extension) in the database.
 * Chooses schema from EMBEDDING_PROVIDER: OpenAI (default) → schema.sql (1536 dims),
 * Ollama/Google → schema-ollama.sql (768 dims).
 * Usage: node scripts/init-db.mjs
 * Requires: .env with DATABASE_URL set.
 */
import "dotenv/config";
import pg from "pg";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const provider = (process.env.EMBEDDING_PROVIDER || "").trim().toLowerCase();
if (!["", "openai", "google", "gemini", "ollama", "stub"].includes(provider)) {
  console.error("FAIL: EMBEDDING_PROVIDER has an unknown value. Use one of: openai, google, ollama, stub.");
  process.exit(1);
}
// The same rule as resolveProvider() in src/embeddings.ts: with no value,
// Ollama when OLLAMA_HOST is set and no OpenAI key is set.
const has = (v) => typeof v === "string" && v.trim().length > 0;
const ollamaByDefault = provider === "" && !has(process.env.OPENAI_API_KEY) && has(process.env.OLLAMA_HOST);
if (provider === "stub" && process.env.OPEN_BRAIN_TEST !== "1") {
  console.error("FAIL: EMBEDDING_PROVIDER=stub is for tests only. It needs OPEN_BRAIN_TEST=1.");
  process.exit(1);
}
const use768 =
  ollamaByDefault || provider === "ollama" || provider === "google" || provider === "gemini" || provider === "stub";
const schemaFile = use768 ? "schema-ollama.sql" : "schema.sql";
const schemaPath = join(__dirname, "..", schemaFile);
const dims = use768 ? 768 : 1536;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url?.trim()) {
    console.error("FAIL: DATABASE_URL is missing. Set it in .env");
    process.exit(1);
  }

  const sql = readFileSync(schemaPath, "utf8");
  const client = new pg.Client({ connectionString: url });

  try {
    await client.connect();
    await client.query(sql);
    console.log(`OK: thoughts table created (${dims} dimensions, ${schemaFile}).`);
    console.log("Next: run npm run migrate. It applies the schema and the migrations (scope, search), and it is safe to run again.");
  } catch (err) {
    console.error("FAIL:", err.message);
    process.exit(1);
  } finally {
    await client.end();
  }
}

main();
