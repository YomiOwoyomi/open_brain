// Embeddings for Open Brain.
//
// One resolver selects the provider from EMBEDDING_PROVIDER and rejects an
// unknown value. Each embedding call has a timeout. Each failure becomes an
// ObError with the code OB_EMBEDDING_UNAVAILABLE, and its text names the
// provider, the model and the next step.
import { createHash } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { ObError, redactKeys } from "./errors.js";

export type Provider = "openai" | "google" | "ollama" | "stub";

/** The model of each provider. The stub "model" name marks stub rows in the database. */
const MODELS: Record<Provider, string> = {
  openai: "text-embedding-3-small",
  google: "gemini-embedding-001",
  ollama: "nomic-embed-text",
  stub: "stub",
};

/** The vector size of each provider. */
const DIMS: Record<Provider, number> = { openai: 1536, google: 768, ollama: 768, stub: 768 };

/** Each embedding call fails after this time. */
export const EMBED_TIMEOUT_MS = 15_000;

/** The texts that the providers accept are cut at this length (OpenAI: one less). The tool schemas use the same limit. */
export const MAX_EMBED_INPUT = 8192;

let openaiClient: OpenAI | null = null;
let googleClient: GoogleGenAI | null = null;

/**
 * Select the provider from the environment.
 *
 * - The stub check is first. The stub is for tests only: it needs OPEN_BRAIN_TEST=1.
 * - "gemini" is another name for "google".
 * - With no value, the old rule applies: Ollama when OLLAMA_HOST is set and
 *   no OpenAI key is set, else OpenAI.
 * - Each other value throws OB_CONFIG_INVALID. Before this change, an
 *   unknown value fell through to OpenAI with no message.
 */
export function resolveProvider(env: NodeJS.ProcessEnv = process.env): Provider {
  const raw = (env.EMBEDDING_PROVIDER ?? "").trim().toLowerCase();
  if (raw === "stub") {
    // The stub stores hash vectors with no meaning, so a real server must never use it.
    if (env.OPEN_BRAIN_TEST !== "1") {
      throw new ObError(
        "OB_CONFIG_INVALID",
        "EMBEDDING_PROVIDER=stub is for tests only. It needs OPEN_BRAIN_TEST=1.",
        "Use openai, google or ollama in .env.",
      );
    }
    return "stub";
  }
  if (raw === "") {
    if (!env.OPENAI_API_KEY?.trim() && env.OLLAMA_HOST?.trim()) return "ollama";
    return "openai";
  }
  if (raw === "gemini") return "google";
  if (raw === "openai" || raw === "google" || raw === "ollama") return raw;
  throw new ObError(
    "OB_CONFIG_INVALID",
    "EMBEDDING_PROVIDER has an unknown value. Use one of: openai, google, ollama, stub.",
    "Correct EMBEDDING_PROVIDER in .env.",
  );
}

/** The model name of the active provider. insertThought records it on each row. */
export function getEmbeddingModelName(env: NodeJS.ProcessEnv = process.env): string {
  return MODELS[resolveProvider(env)];
}

/** The vector size of the active provider. */
export function getEmbeddingDims(env: NodeJS.ProcessEnv = process.env): number {
  return DIMS[resolveProvider(env)];
}

/**
 * The stub embedder: a fixed 768-value vector made from a SHA-256 hash of
 * the text. The same text always gives the same vector. The vector has
 * length 1, so it is never a zero vector (a zero vector has no cosine distance).
 */
export function stubEmbedding(text: string): number[] {
  const values: number[] = [];
  for (let block = 0; values.length < DIMS.stub; block++) {
    const digest = createHash("sha256").update(`${block}:${text}`).digest();
    for (let i = 0; i + 1 < digest.length && values.length < DIMS.stub; i += 2) {
      // Two bytes give one value from -1 to 1.
      values.push(digest.readUInt16BE(i) / 32767.5 - 1);
    }
  }
  const norm = Math.sqrt(values.reduce((s, v) => s + v * v, 0)) || 1;
  return values.map((v) => v / norm);
}

/** An Ollama answer that is not 2xx. The status selects the next step. */
class OllamaHttpError extends Error {
  constructor(readonly status: number) {
    super(`Ollama answered ${status}`);
  }
}

function getOpenAIClient(): OpenAI {
  const key = process.env.OPENAI_API_KEY;
  if (!key?.trim()) {
    throw new ObError("OB_CONFIG_MISSING", "OPENAI_API_KEY is not set, and the provider is openai.", "Add it to .env.");
  }
  if (!openaiClient) openaiClient = new OpenAI({ apiKey: key });
  return openaiClient;
}

function getGoogleClient(): GoogleGenAI {
  const key = process.env.GOOGLE_API_KEY?.trim() || process.env.GEMINI_API_KEY?.trim();
  if (!key) {
    throw new ObError("OB_CONFIG_MISSING", "GOOGLE_API_KEY is not set, and the provider is google.", "Add it to .env.");
  }
  if (!googleClient) googleClient = new GoogleGenAI({ apiKey: key });
  return googleClient;
}

async function embedGoogle(text: string, signal: AbortSignal): Promise<number[]> {
  const ai = getGoogleClient();
  const response = await ai.models.embedContent({
    model: MODELS.google,
    contents: text.slice(0, MAX_EMBED_INPUT),
    config: { outputDimensionality: DIMS.google, abortSignal: signal },
  });
  const vec = response.embeddings?.[0]?.values;
  if (!vec || !Array.isArray(vec) || vec.length !== DIMS.google) {
    throw new Error(`invalid response (expected ${DIMS.google} values)`);
  }
  return vec;
}

async function embedOllama(text: string, signal: AbortSignal): Promise<number[]> {
  const base = (process.env.OLLAMA_HOST || "http://localhost:11434").replace(/\/$/, "");
  const res = await fetch(`${base}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODELS.ollama, input: text.slice(0, MAX_EMBED_INPUT) }),
    signal,
  });
  // The response body is not put in the error: only the status is needed.
  if (!res.ok) throw new OllamaHttpError(res.status);
  const data = (await res.json()) as { embeddings?: number[][] };
  const vec = data.embeddings?.[0];
  if (!vec || !Array.isArray(vec) || vec.length !== DIMS.ollama) {
    throw new Error(`invalid response (expected ${DIMS.ollama} values)`);
  }
  return vec;
}

async function embedOpenAI(text: string, signal: AbortSignal): Promise<number[]> {
  const openai = getOpenAIClient();
  const res = await openai.embeddings.create(
    { model: MODELS.openai, input: text.slice(0, MAX_EMBED_INPUT - 1), dimensions: DIMS.openai },
    // One retry for a short 429 or 5xx. The abort signal still ends the call at the timeout.
    { signal, maxRetries: 1 },
  );
  const vec = res.data[0]?.embedding;
  if (!vec || vec.length !== DIMS.openai) throw new Error(`invalid response (expected ${DIMS.openai} values)`);
  return vec;
}

/** A function that embeds one text. Tests can put one in place of the provider. */
export type Embedder = (text: string, signal: AbortSignal) => Promise<number[]>;

let testEmbedder: Embedder | null = null;
let testTimeoutMs: number | null = null;

/**
 * Tests only: use `fn` in place of the provider, and an optional shorter
 * timeout. Call it with null to go back to the provider. It throws when the
 * test mode (OPEN_BRAIN_TEST=1) is off, so a server can never use it.
 */
export function setTestEmbedder(fn: Embedder | null, timeoutMs: number | null = null): void {
  if (process.env.OPEN_BRAIN_TEST !== "1") throw new Error("setTestEmbedder needs OPEN_BRAIN_TEST=1.");
  testEmbedder = fn;
  testTimeoutMs = timeoutMs;
}

/** The text of an embedding failure. It names the provider, the model and the next step. */
function embeddingError(provider: Provider | "test", err: unknown, timedOut: boolean, timeoutMs: number): ObError {
  if (err instanceof ObError) return err;
  const model = provider === "test" ? "test" : MODELS[provider];
  let reason: string;
  if (timedOut) reason = `no answer in ${Math.round(timeoutMs / 1000)} seconds`;
  // Redact before the cut: a key that the cut makes short does not look like a key.
  else reason = redactKeys(err instanceof Error ? err.message.split("\n")[0] : String(err)).slice(0, 200);
  let next: string;
  if (provider === "ollama") {
    next = "Check that Ollama runs and that OLLAMA_HOST is correct.";
    if (err instanceof OllamaHttpError && err.status === 404) {
      next = "Pull the model: docker compose exec ollama ollama pull nomic-embed-text";
    }
  } else if (provider === "openai") {
    next = "Check that OPENAI_API_KEY is valid.";
  } else if (provider === "google") {
    next = "Check that GOOGLE_API_KEY is valid.";
  } else {
    next = "Check the embedding provider.";
  }
  return new ObError("OB_EMBEDDING_UNAVAILABLE", `The embedding call to ${provider} (model ${model}) failed: ${reason}.`, next);
}

/**
 * Embed one text with the active provider. The call fails after
 * EMBED_TIMEOUT_MS, also when the provider ignores the abort signal.
 */
export async function embed(text: string): Promise<number[]> {
  const provider: Provider | "test" = testEmbedder ? "test" : resolveProvider();
  const timeoutMs = testTimeoutMs ?? EMBED_TIMEOUT_MS;
  // A normal timer, not AbortSignal.timeout(): that timer does not keep the
  // event loop alive, so a process with nothing else to do could end before
  // the timeout fires and leave the call with no result. finally clears it.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The embedding call timed out.", "TimeoutError")), timeoutMs);
  const signal = controller.signal;
  const run = (): Promise<number[]> => {
    if (testEmbedder) return testEmbedder(text, signal);
    switch (provider) {
      case "stub":
        return Promise.resolve(stubEmbedding(text));
      case "google":
        return embedGoogle(text, signal);
      case "ollama":
        return embedOllama(text, signal);
      default:
        return embedOpenAI(text, signal);
    }
  };
  // The race stops the wait even for a provider that does not read the signal.
  let onAbort: (() => void) | null = null;
  const timeout = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([run(), timeout]);
  } catch (err) {
    throw embeddingError(provider, err, signal.aborted, timeoutMs);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
