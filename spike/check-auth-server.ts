/**
 * Local check of the sign-in spike (task S0b). Throwaway code: this branch never merges.
 *
 * It starts a fake identity provider (a key set on a free local port), then
 * spike/auth-server.ts with that provider, then:
 *   1. a real MCP client with a valid token lists the tools and calls brain_stats
 *   2. no token gets 401 with WWW-Authenticate; a wrong subject gets 403
 *   3. the metadata answers at both addresses with no token
 *   4. the log has claim names, and no token, no subject and no issuer value
 * Each key and token is made when the check runs. No network beyond 127.0.0.1.
 * Exit code 0 when each check passes, 1 when a check fails.
 *
 * Usage: npx tsx spike/check-auth-server.ts
 */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

/** Listen on a free port and return the port. */
function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

/** A free port for the spike server. */
async function freePort(): Promise<number> {
  const s = createServer();
  const port = await listen(s);
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

// The fake identity provider: one RS256 key in a key set.
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "check-1", alg: "RS256", use: "sig" };
const idp = createServer((req, res) => {
  if (req.url === "/oauth2/jwks") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] }));
    return;
  }
  res.writeHead(404).end();
});
const idpPort = await listen(idp);
const issuer = `http://127.0.0.1:${idpPort}`;

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const audience = `${base}/mcp`;
const subject = "user_check_owner";

const serverPath = fileURLToPath(new URL("./auth-server.ts", import.meta.url));
const child = spawn(process.execPath, ["--import", "tsx", serverPath], {
  env: { ...process.env, SPIKE_HOST: "127.0.0.1", SPIKE_PORT: String(port), OAUTH_ISSUER: issuer, OAUTH_AUDIENCE: audience, OAUTH_SUBJECT: subject },
  stdio: ["ignore", "ignore", "pipe"],
});
let log = "";
child.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 100 && !log.includes("listening"); i++) await new Promise((r) => setTimeout(r, 100));

/** Sign a token for the spike. */
async function token(sub = subject): Promise<string> {
  return new SignJWT({ client_id: "check-client", sid: "session-1" })
    .setProtectedHeader({ alg: "RS256", kid: "check-1" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
}

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail = "") => results.push({ name, ok, detail });
let goodToken = "";

try {
  // 1. A real MCP client with a valid token.
  goodToken = await token();
  const client = new Client({ name: "auth-check", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(audience), { requestInit: { headers: { authorization: `Bearer ${goodToken}` } } }));
  const tools = await client.listTools();
  check("a signed-in client lists exactly brain_stats", tools.tools.length === 1 && tools.tools[0].name === "brain_stats");
  const result = await client.callTool({ name: "brain_stats", arguments: {} });
  const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "";
  check("brain_stats returns zero counts", text.includes("Total thoughts: 0"), text);
  await client.close();

  // 2. No token and a wrong subject.
  const post = (auth?: string) =>
    fetch(audience, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  const none = await post();
  check("no token gets 401", none.status === 401, String(none.status));
  check("the 401 names the metadata URL", (none.headers.get("www-authenticate") ?? "").includes(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`));
  const other = await post(await token("user_somebody_else"));
  check("a valid token of another subject gets 403", other.status === 403, String(other.status));

  // 3. The metadata with no token.
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const res = await fetch(`${base}${path}`);
    const body = (await res.json()) as { resource?: string; authorization_servers?: string[] };
    check(`metadata at ${path}`, res.status === 200 && body.resource === audience && body.authorization_servers?.[0] === issuer);
  }
  const unknown = await fetch(`${base}/.well-known/oauth-authorization-server`);
  check("the authorization server metadata is off by default (404)", unknown.status === 404);
  const health = await fetch(`${base}/healthz`);
  check("/healthz gives 200 with no token", health.status === 200);

  // 4. The log rule.
  await new Promise((r) => setTimeout(r, 200));
  const lines = log.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  const signedIn = lines.filter((l) => l.token && l.token.subject_matches === true);
  check("the log has the claim names of a signed-in request", signedIn.some((l) => l.token.claim_names.includes("sid") && l.token.audience_matches));
  check("the log holds no token", !log.includes(goodToken.split(".")[2]));
  check("the log holds no subject and no issuer value", !log.includes(subject) && !log.includes("somebody_else") && !log.includes(`127.0.0.1:${idpPort}`));
} catch (err) {
  check("no unexpected error", false, (err as Error).message);
} finally {
  child.kill();
  idp.close();
}

for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? ` (${r.detail})` : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed === 0 ? `All ${results.length} checks passed.` : `${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
