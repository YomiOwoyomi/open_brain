// The configuration check and the start checks of the HTTP mode (task H1b).
//
// checkHttpConfig() reads the environment and returns each problem that it
// finds, so the owner sees all of them in one start, not one at a time. It
// prints names, never values. runStartChecks() then checks the database: the
// schema version (with a retry while the database starts), the vector size and
// the count of rows of another model. Only src/index.ts calls process.exit.
import { resolveDatabaseUrl, checkSchemaVersion, readVectorDims, countOtherModelRows } from "./db.js";
import { resolveProvider, getEmbeddingDims, getEmbeddingModelName, type Provider } from "./embeddings.js";
import { ObError, classifyError, docsLink } from "./errors.js";

/**
 * Each variable that the server reads now or for the planned doors. The test
 * compares this list with the names in .env.example. TAILNET_IP and
 * POSTGRES_PASSWORD are only for the Compose file, so they are not here.
 */
export const CONFIG_VARIABLES = [
  "DATABASE_URL",
  "OPEN_BRAIN_MODE",
  "EMBEDDING_PROVIDER",
  "OLLAMA_HOST",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "PRIVATE_PORT",
  "PRIVATE_LISTEN_HOST",
  "PRIVATE_ALLOWED_HOSTS",
  "PUBLIC_DOOR",
  "PUBLIC_PORT",
  "PUBLIC_ALLOWED_HOSTS",
  "OAUTH_ISSUER",
  "OAUTH_AUDIENCE",
  "OAUTH_SUBJECT",
  "OAUTH_JWKS_URL",
  "PUBLIC_RATE_LIMIT",
  "OPEN_BRAIN_TEST",
  "TEST_DATABASE_URL",
] as const;

/**
 * Clean a host list: trim each name, change it to lower case (URL.hostname,
 * which the host check compares, is lower case), drop the empty ones.
 */
export function parseHostList(value: string | readonly string[] | undefined): string[] {
  const items = typeof value === "string" ? value.split(",") : (value ?? []);
  return items
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "")
    .map(normalizeBracketedHost);
}

/**
 * Write a bracketed IPv6 entry in the short form that URL.hostname gives
 * (for example [fd00:0:0::1] becomes [fd00::1]), so that it can match. Any
 * other entry, or one that URL can not read, stays as it is.
 */
function normalizeBracketedHost(h: string): string {
  if (!/^\[[^\]]*\]$/.test(h)) return h;
  try {
    return new URL(`http://${h}`).hostname;
  } catch {
    return h;
  }
}

/**
 * The default listen address of the private door (Gate 2 item L1): loopback
 * only, so a start outside Docker does not open the door on the LAN. The
 * Compose file sets 0.0.0.0 in the container and publishes the port on
 * TAILNET_IP only.
 */
export const DEFAULT_PRIVATE_LISTEN_HOST = "127.0.0.1";

/** The default port of the private door. */
export const DEFAULT_PRIVATE_PORT = 8787;

/** One configuration problem. The message names a variable, never its value. */
export interface ConfigProblem {
  code: "OB_CONFIG_MISSING" | "OB_CONFIG_INVALID";
  message: string;
}

/** The checked configuration of the HTTP mode. */
export interface HttpConfig {
  privatePort: number;
  /** The address that the private door listens on. Default 127.0.0.1; Compose sets 0.0.0.0. */
  privateListenHost: string;
  privateAllowedHosts: string[];
  provider: Provider;
}

/** The text of one problem line, for example "OB_CONFIG_MISSING: X is not set. Add it to .env. See docs/errors.md#ob_config_missing". */
export function formatProblem(p: ConfigProblem): string {
  return `${p.code}: ${p.message} ${docsLink(p.code)}`;
}

/** True when a variable has a value that is not only spaces. */
function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  return (env[name] ?? "").trim() !== "";
}

/**
 * Check the configuration of the HTTP mode. Returns the config, or null and
 * one problem for each fault.
 */
export function checkHttpConfig(env: NodeJS.ProcessEnv = process.env): { config: HttpConfig | null; problems: ConfigProblem[] } {
  const problems: ConfigProblem[] = [];
  const missing = (name: string, why = "") =>
    problems.push({ code: "OB_CONFIG_MISSING", message: `${name} is not set${why}. Add it to .env.` });
  const invalid = (message: string) => problems.push({ code: "OB_CONFIG_INVALID", message });

  // The database URL. The guard of src/db.ts has the rules (G13): in test mode
  // it needs TEST_DATABASE_URL and not DATABASE_URL. Its message has no value.
  try {
    resolveDatabaseUrl(env);
  } catch (err) {
    if (env.OPEN_BRAIN_TEST !== "1" && !isSet(env, "DATABASE_URL")) missing("DATABASE_URL");
    else invalid(err instanceof Error ? err.message : String(err));
  }

  // The provider. The implicit OpenAI default is for stdio only (G23): a
  // server that runs all day must name its provider.
  let provider: Provider | null = null;
  if (!isSet(env, "EMBEDDING_PROVIDER")) {
    missing("EMBEDDING_PROVIDER", " (http mode needs openai, google or ollama)");
  } else {
    try {
      // This also refuses the stub with no test flag.
      provider = resolveProvider(env);
    } catch (err) {
      invalid(classifyError(err).message);
    }
  }
  if (provider === "openai" && !isSet(env, "OPENAI_API_KEY")) missing("OPENAI_API_KEY", ", and the provider is openai");
  if (provider === "google" && !isSet(env, "GOOGLE_API_KEY") && !isSet(env, "GEMINI_API_KEY")) {
    missing("GOOGLE_API_KEY", ", and the provider is google");
  }

  // The port of the private door.
  let privatePort = DEFAULT_PRIVATE_PORT;
  if (isSet(env, "PRIVATE_PORT")) {
    const raw = env.PRIVATE_PORT!.trim();
    privatePort = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(privatePort) || privatePort < 1 || privatePort > 65535) {
      invalid("PRIVATE_PORT must be a port number from 1 to 65535.");
    }
  }

  // The listen address of the private door. Any address that Node can bind is
  // permitted; a wrong one fails at listen() with a clear error.
  const privateListenHost = (env.PRIVATE_LISTEN_HOST ?? "").trim() || DEFAULT_PRIVATE_LISTEN_HOST;

  // The host list of the private door. The host check compares the host name
  // only (as URL.hostname gives it: lower case, IPv6 in brackets), so an entry
  // with a port, or a bare IPv6 address, can never match.
  const privateAllowedHosts = parseHostList(env.PRIVATE_ALLOWED_HOSTS);
  if (privateAllowedHosts.length === 0) {
    missing("PRIVATE_ALLOWED_HOSTS", " (the host names that the private door accepts)");
  } else {
    for (const h of privateAllowedHosts) {
      // Two or more colons and no brackets: a bare IPv6 address.
      if (!h.startsWith("[") && (h.match(/:/g) ?? []).length >= 2) {
        invalid("PRIVATE_ALLOWED_HOSTS must write an IPv6 address in brackets, for example [fd00::1].");
        break;
      }
      // One colon after a name, or a colon after the closing bracket: a port.
      if (/^\[[^\]]*\]:/.test(h) || (!h.startsWith("[") && h.includes(":"))) {
        invalid("PRIVATE_ALLOWED_HOSTS must list host names with no port. Remove the :port part.");
        break;
      }
    }
  }

  // The public door comes with task U2. Until then, "on" is refused, so the
  // owner does not think that it runs.
  const publicDoor = (env.PUBLIC_DOOR ?? "").trim().toLowerCase();
  if (publicDoor === "on") {
    invalid("PUBLIC_DOOR=on is not available in this version. The public door comes in a later release. Set PUBLIC_DOOR=off.");
  } else if (publicDoor !== "" && publicDoor !== "off") {
    invalid("PUBLIC_DOOR must be off or on.");
  }

  if (problems.length > 0 || provider === null) return { config: null, problems };
  return { config: { privatePort, privateListenHost, privateAllowedHosts, provider }, problems };
}

/** The functions that the start checks use. A test gives its own. */
export interface StartDeps {
  checkSchema: () => Promise<number>;
  readDims: () => Promise<number | null>;
  countOther: (model: string) => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Called before each retry, for the log. */
  onRetry?: (error: ObError, attempt: number) => void;
}

export const DEFAULT_START_DEPS: StartDeps = {
  checkSchema: checkSchemaVersion,
  readDims: readVectorDims,
  countOther: countOtherModelRows,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** How long the start waits for a database that is not ready. */
export const START_RETRY_MS = 60_000;
/** The wait between two attempts. */
export const START_RETRY_INTERVAL_MS = 2_000;

export interface StartResult {
  schemaVersion: number;
  /** The count of valid rows whose model is not the active model. The server still starts. */
  otherModelRows: number;
}

/**
 * Check the database before a listener starts.
 *
 * 1. The schema version. Only OB_DB_UNAVAILABLE is tried again, for 60
 *    seconds at most (G39). Each other error (for example a wrong password,
 *    which gives OB_INTERNAL, or OB_SCHEMA_OLD) stops the start at once.
 * 2. The size of the vector column must be the size of the provider (G23).
 * 3. The count of rows of another model, for the start line.
 */
export async function runStartChecks(
  env: NodeJS.ProcessEnv = process.env,
  deps: StartDeps = DEFAULT_START_DEPS,
  retryMs: number = START_RETRY_MS,
): Promise<StartResult> {
  const start = deps.now();
  let schemaVersion: number;
  for (let attempt = 1; ; attempt++) {
    try {
      schemaVersion = await deps.checkSchema();
      break;
    } catch (err) {
      const ob = classifyError(err);
      if (ob.code !== "OB_DB_UNAVAILABLE" || deps.now() - start >= retryMs) throw ob;
      deps.onRetry?.(ob, attempt);
      await deps.sleep(START_RETRY_INTERVAL_MS);
    }
  }

  const dims = await deps.readDims();
  const expected = getEmbeddingDims(env);
  if (dims !== expected) {
    throw new ObError(
      "OB_CONFIG_INVALID",
      `The embedding column has ${dims ?? "no fixed"} values, and the provider ${resolveProvider(env)} makes ${expected}.`,
      "Set the EMBEDDING_PROVIDER of this database, or use a database made for this provider.",
    );
  }

  const otherModelRows = await deps.countOther(getEmbeddingModelName(env));
  return { schemaVersion, otherModelRows };
}

/** True when a start error is a configuration or schema fault (exit code 78), not a runtime fault (exit code 1). */
export function isConfigExit(err: ObError): boolean {
  return err.code === "OB_SCHEMA_OLD" || err.code === "OB_CONFIG_MISSING" || err.code === "OB_CONFIG_INVALID";
}
