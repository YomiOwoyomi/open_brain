#!/usr/bin/env node
/**
 * Test that .env is loaded, DATABASE_URL is set, database is reachable,
 * thoughts table exists, and embeddings work (OpenAI, Google, or Ollama per EMBEDDING_PROVIDER).
 * Does not print secret values.
 */
import "dotenv/config";
import pg from "pg";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";

const has = (v) => typeof v === "string" && v.trim().length > 0;

/**
 * Select the provider with the same rules as src/embeddings.ts
 * (resolveProvider): the stub first, "gemini" as another name for "google",
 * the old default with no value, and null for an unknown value.
 */
function resolveProvider() {
  const raw = (process.env.EMBEDDING_PROVIDER || "").trim().toLowerCase();
  if (raw === "stub") return process.env.OPEN_BRAIN_TEST === "1" ? "stub" : "stub-outside-test";
  if (raw === "") return !has(process.env.OPENAI_API_KEY) && has(process.env.OLLAMA_HOST) ? "ollama" : "openai";
  if (raw === "gemini") return "google";
  if (raw === "openai" || raw === "google" || raw === "ollama") return raw;
  return null;
}

function main() {
  console.log("Checking .env and database...\n");

  const dbUrl = process.env.DATABASE_URL;
  const openaiKey = process.env.OPENAI_API_KEY;
  const googleKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
  const provider = resolveProvider();
  if (provider === "stub-outside-test") {
    console.error("FAIL: EMBEDDING_PROVIDER=stub is for tests only. It needs OPEN_BRAIN_TEST=1.");
    process.exit(1);
  }
  if (provider === null) {
    console.error("FAIL: EMBEDDING_PROVIDER has an unknown value. Use one of: openai, google, ollama, stub.");
    process.exit(1);
  }
  const useGoogleProvider = provider === "google";
  const ollama = provider === "ollama";
  const stub = provider === "stub";

  if (!has(dbUrl)) {
    console.error("FAIL: DATABASE_URL is missing or empty in .env");
    process.exit(1);
  }
  const connectionString = dbUrl.trim().replace(/^["']|["']$/g, "");
  if (!connectionString.startsWith("postgresql://") && !connectionString.startsWith("postgres://")) {
    console.error("FAIL: DATABASE_URL should start with postgresql:// or postgres://");
    process.exit(1);
  }
  console.log("OK: DATABASE_URL is set (length " + connectionString.length + ", format OK)");
  if (process.argv.includes("--debug")) {
    const redacted = connectionString.replace(
      /:\/\/([^:]+):([^@]+)@/,
      (_, user, _pass) => `://${user}:***@`
    );
    console.log("    (debug) " + redacted);
  }

  if (stub) {
    console.log("OK: Using the stub embedder (tests only; the HTTP modes refuse it outside test mode)");
  } else if (useGoogleProvider) {
    if (!has(googleKey)) {
      console.error("FAIL: GOOGLE_API_KEY (or GEMINI_API_KEY) is missing or empty. Set it in .env when EMBEDDING_PROVIDER=google.");
      process.exit(1);
    }
    console.log("OK: Using Google AI Studio for embeddings");
  } else if (ollama) {
    const host = process.env.OLLAMA_HOST || "http://localhost:11434";
    console.log("OK: Using Ollama for embeddings (" + host + ")");
  } else {
    if (!has(openaiKey)) {
      console.error("FAIL: OPENAI_API_KEY is missing or empty. Set it in .env or use EMBEDDING_PROVIDER=ollama or EMBEDDING_PROVIDER=google.");
      process.exit(1);
    }
    console.log("OK: OPENAI_API_KEY is set");
  }

  const pool = new pg.Pool({ connectionString });
  pool
    .query("SELECT 1 as ok")
    .then(() => pool.query(
      "SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'thoughts') as exists"
    ))
    .then((res) => {
      const tableExists = res.rows[0]?.exists;
      console.log("OK: Database connection works");
      if (tableExists) {
        console.log("OK: thoughts table exists");
      } else {
        const schemaHint = "Run: npm run migrate";
        console.log("WARN: thoughts table not found. " + schemaHint);
      }
      if (stub) return;
      if (useGoogleProvider) return testGoogle(googleKey);
      if (ollama) return testOllama();
      return testOpenAI(openaiKey);
    })
    .then(() => {
      console.log("\nEnv check passed.");
      pool.end();
    })
    .catch((err) => {
      if (err.code === "ERR_INVALID_URL" || err.message?.includes("Invalid URL")) {
        console.error("FAIL: DATABASE_URL is not a valid URL. In .env use exactly:");
        console.error("   DATABASE_URL=postgresql://user:password@host:5432/dbname");
        console.error("   - No quotes around the value");
        console.error("   - If your password has special chars (@ # / % etc), URL-encode them");
        console.error("   - No spaces before/after the = or at line end");
      } else if (err.message?.includes("429") || err.message?.includes("quota")) {
        console.error("FAIL: OpenAI API:", err.message);
        console.error("   (Check billing/quota at https://platform.openai.com/account/billing)");
      } else {
        console.error("FAIL:", err.message);
      }
      pool.end();
      process.exit(1);
    });
}

async function testOllama() {
  const base = (process.env.OLLAMA_HOST || "http://localhost:11434").replace(/\/$/, "");
  const res = await fetch(base + "/api/embed", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "nomic-embed-text", input: "test" }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error("Ollama embeddings failed: " + res.status + " " + err);
  }
  const data = await res.json();
  const vec = data.embeddings?.[0];
  if (!vec || !Array.isArray(vec) || vec.length !== 768) {
    throw new Error("Ollama returned invalid embedding (expected 768 dimensions)");
  }
  console.log("OK: Ollama API works (embedding test passed)");
}

async function testGoogle(apiKey) {
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.embedContent({
    model: "gemini-embedding-001",
    contents: "test",
    config: { outputDimensionality: 768 },
  });
  const vec = response.embeddings?.[0]?.values;
  if (!vec || !Array.isArray(vec) || vec.length !== 768) {
    throw new Error("Google returned invalid embedding (expected 768 dimensions)");
  }
  console.log("OK: Google AI Studio API works (embedding test passed)");
}

async function testOpenAI(apiKey) {
  const openai = new OpenAI({ apiKey });
  const res = await openai.embeddings.create({
    model: "text-embedding-3-small",
    input: "test",
    dimensions: 1536,
  });
  const vec = res.data[0]?.embedding;
  if (!vec || vec.length !== 1536) {
    throw new Error("OpenAI embeddings returned invalid response");
  }
  console.log("OK: OpenAI API key works (embedding test passed)");
}

main();
