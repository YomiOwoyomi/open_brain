/**
 * Phase 0b sign-in spike (task S0b). Throwaway code: this branch never merges.
 *
 * Purpose: prove that the Claude connector (Claude web and the phone app)
 * can sign in through the identity provider (WorkOS AuthKit) and then call
 * one tool on the home server, with the token checks of src/auth.ts. The
 * spike records which paths the connector requests and which claim NAMES
 * the token has.
 *
 * Safety: the server has one tool, brain_stats, with fixed zero counts. It
 * has no database and no data. The sign-in runs before the body is read
 * (Gate 1 item G1).
 *
 * Log rule: one JSON line on stderr for each request: the method, the path
 * (no query string), the status, the header NAMES, and for a request with a
 * token, the token's claim NAMES, its algorithm, and two yes/no flags (issuer
 * and audience match). It never writes a header value, a token, a claim
 * value or the body. Keep the log on the home server: do not commit it.
 *
 * Configuration (environment variables; set them in the shell, never in git):
 *   OAUTH_ISSUER     the AuthKit domain, for example https://<your-domain>.authkit.app
 *   OAUTH_AUDIENCE   the public MCP address, https://<funnel-host>/mcp
 *   OAUTH_SUBJECT    your WorkOS user id (user_...)
 *   OAUTH_JWKS_URL   optional; default <OAUTH_ISSUER>/oauth2/jwks
 *   SPIKE_PROXY_AS_METADATA  optional; 1 = also serve the provider's metadata
 *                    at /.well-known/oauth-authorization-server
 *   SPIKE_HOST       default 127.0.0.1
 *   SPIKE_PORT       default 8788
 *
 * Usage: npx tsx spike/auth-server.ts 2> auth-funnel.log
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  createTokenVerifier,
  metadataPaths,
  metadataRouter,
  remoteKeySet,
  requireSubject,
  resourceMetadataUrl,
  type AuthConfig,
} from "../src/auth.js";

const HOST = process.env.SPIKE_HOST || "127.0.0.1";
const PORT = Number(process.env.SPIKE_PORT || 8788);

// Check the configuration first. Print variable names, never values.
const missing = ["OAUTH_ISSUER", "OAUTH_AUDIENCE", "OAUTH_SUBJECT"].filter((name) => !process.env[name]?.trim());
if (missing.length > 0) {
  for (const name of missing) process.stderr.write(`OB_CONFIG_MISSING: ${name} is not set.\n`);
  process.exit(78);
}
const config: AuthConfig = {
  issuer: process.env.OAUTH_ISSUER!.trim().replace(/\/$/, ""),
  audience: process.env.OAUTH_AUDIENCE!.trim(),
  subject: process.env.OAUTH_SUBJECT!.trim(),
};
const jwksUrl = process.env.OAUTH_JWKS_URL?.trim() || `${config.issuer}/oauth2/jwks`;

/** Header names that can carry the client address behind the tunnel. */
const ADDRESS_HEADERS = ["x-forwarded-for", "x-real-ip", "forwarded", "tailscale-user-login", "tailscale-user-name"];

/** The token facts for the log: names and yes/no flags only. Null when there is no bearer token. */
function tokenFacts(req: Request): Record<string, unknown> | null {
  const header = req.headers.authorization;
  if (!header?.toLowerCase().startsWith("bearer ")) return null;
  const raw = header.slice(7).trim();
  try {
    const claims = decodeJwt(raw);
    const { alg, kid } = decodeProtectedHeader(raw);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    return {
      alg: alg ?? null,
      has_kid: typeof kid === "string",
      claim_names: Object.keys(claims).sort(),
      issuer_matches: claims.iss === config.issuer,
      audience_matches: aud.includes(config.audience),
      audience_count: aud.filter(Boolean).length,
      subject_matches: claims.sub === config.subject,
      seconds_to_expiry: typeof claims.exp === "number" ? claims.exp - Math.floor(Date.now() / 1000) : null,
    };
  } catch {
    return { decodable: false };
  }
}

/** Write one log line when the response finishes. */
function logRequests(req: Request, res: Response, next: NextFunction): void {
  const started = Date.now();
  const facts = tokenFacts(req);
  res.on("finish", () => {
    const line = {
      time: new Date().toISOString(),
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration_ms: Date.now() - started,
      user_agent: req.headers["user-agent"] ?? null,
      address_headers: ADDRESS_HEADERS.filter((h) => h in req.headers),
      header_names: Object.keys(req.headers).sort(),
      token: facts,
    };
    process.stderr.write(`${JSON.stringify(line)}\n`);
  });
  next();
}

/** A new MCP server with one tool. One for each request (stateless). */
function makeMcpServer(): McpServer {
  const server = new McpServer({ name: "open-brain-auth-spike", version: "0.0.0" });
  server.registerTool(
    "brain_stats",
    { title: "Brain stats", description: "Sign-in spike: returns fixed zero counts. There is no database behind this server.", inputSchema: {} },
    async () => ({ content: [{ type: "text", text: "Total thoughts: 0\nLast 7 days: 0\nLast 30 days: 0" }] }),
  );
  return server;
}

const app = express();
app.disable("x-powered-by");
app.use(logRequests);

// No token: the liveness check and the metadata.
app.get("/healthz", (_req, res) => {
  res.json({ status: "ok", spike: "phase-0b" });
});
app.use(metadataRouter(config));

// Optional: the provider's authorization server metadata, for a client that
// does not read the protected resource metadata. Off by default, so the log
// shows whether the connector asks for it.
if (process.env.SPIKE_PROXY_AS_METADATA === "1") {
  app.get("/.well-known/oauth-authorization-server", async (_req, res) => {
    try {
      const upstream = await fetch(`${config.issuer}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(5_000) });
      res.status(upstream.status).json(await upstream.json());
    } catch {
      res.status(502).json({ error: "the metadata of the identity provider can not be read" });
    }
  });
}

// /mcp: the sign-in chain, then the body parser, then MCP.
const verifier = createTokenVerifier(config, remoteKeySet(jwksUrl));
app.post(
  "/mcp",
  requireBearerAuth({ verifier, resourceMetadataUrl: resourceMetadataUrl(config.audience) }),
  requireSubject(config.subject),
  express.json({ limit: "100kb" }),
  async (req, res) => {
    const server = makeMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), error: (err as Error).message })}\n`);
      if (!res.headersSent) res.status(500).json({ error: "internal error" });
    }
  },
);
app.all("/mcp", (_req, res) => {
  res.set("allow", "POST").status(405).json({ error: "method not allowed" });
});

// Each other path gets 404. The log records it.
app.use((_req, res) => {
  res.status(404).json({ error: "not found" });
});

const httpServer = app.listen(PORT, HOST, () => {
  process.stderr.write(
    `${JSON.stringify({ time: new Date().toISOString(), listening: `${HOST}:${PORT}`, metadata: metadataPaths(config.audience) })}\n`,
  );
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
