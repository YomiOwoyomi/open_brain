#!/usr/bin/env node
/**
 * Save a single thought to the Open Brain DB (embed + insert).
 * Uses the same path as the MCP server. Run after: npm run build
 * Usage: node scripts/test-save.mjs "Your thought here" [scope]
 *    or: node scripts/test-save.mjs   (uses default text)
 * scope is house, work or general (default: general).
 */
import "dotenv/config";
import { embed, getEmbeddingModelName } from "../dist/embeddings.js";
import { insertThought } from "../dist/db.js";

const content = process.argv[2]?.trim() || "Test thought from Open Brain script";
const scope = process.argv[3]?.trim() || "general";
if (!["house", "work", "general"].includes(scope)) {
  console.error("FAIL: scope must be house, work or general.");
  process.exit(1);
}

async function main() {
  const vector = await embed(content);
  const row = await insertThought({
    content,
    embedding: vector,
    source: "test-script",
    scope,
    embedding_model: getEmbeddingModelName(),
  });
  console.log("Saved:", row.id, `(scope: ${row.scope})`, row.content);
  console.log("created_at:", row.created_at);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
