// Sign-in for the public door (spike S0b; task U1 takes it over in the form
// that Phase 0b proves).
//
// An external identity provider issues the tokens. This server only checks
// them. The checks are split in two parts (Gate 1 item G2):
//
//   1. The token verifier (createTokenVerifier) runs inside requireBearerAuth
//      of the MCP SDK. It does the 5 token checks: the token is well formed,
//      the algorithm is in the allowlist, the signature is valid for the key
//      set, the issuer and the audience match, and the token is not expired.
//      Each failure is an InvalidTokenError, so the SDK sends 401 with the
//      WWW-Authenticate header. Only a key fetch that fails on the network or
//      times out is a ServerError (500), so the connector does not start a
//      new sign-in for a problem of the server.
//   2. The subject middleware (requireSubject) runs after it and does the
//      sixth check: the subject is the one permitted user. A wrong subject
//      gets 403, because the token itself is valid.
//
// The metadata route (protectedResourceMetadata, metadataRouter) needs no
// token. It tells the connector which identity provider to use.
import { Router, type NextFunction, type Request, type Response } from "express";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

/**
 * The asymmetric algorithms that a token can use. "none" and the HMAC
 * algorithms (HS256 and others) are not in the list: an HMAC token signed
 * with the public key as the secret must fail.
 */
export const ALLOWED_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

/** The clock tolerance of the jose checks. requireBearerAuth checks the expiry again with no tolerance (G7). */
export const CLOCK_TOLERANCE_SECONDS = 30;

/** The time limit of one key set fetch. */
export const KEY_FETCH_TIMEOUT_MS = 5_000;

/** The values that the sign-in needs. They come from the ignored .env file. */
export interface AuthConfig {
  /** The issuer URL of the identity provider (the "iss" claim). */
  issuer: string;
  /** The public resource address of the door, for example https://<public-host>/mcp (the "aud" claim). */
  audience: string;
  /** The one permitted subject (user id). */
  subject: string;
}

/** The key source of the identity provider: its published key set (JWKS). */
export function remoteKeySet(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: KEY_FETCH_TIMEOUT_MS });
}

/**
 * True when the error comes from the key fetch and not from the token: a
 * network failure, a timeout, or a key set that is not valid JSON. An unknown
 * key id is a token error (the token names a key that the provider does not
 * have), so it is not in this group.
 */
function isKeyFetchFailure(err: unknown): boolean {
  if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid) return true;
  // fetch() fails with a TypeError (for example "fetch failed") when the host can not be reached.
  return err instanceof TypeError;
}

/**
 * The token verifier for requireBearerAuth. It does checks 1 to 5. The
 * subject is not checked here (see requireSubject): it goes into
 * AuthInfo.extra.sub.
 *
 * `keys` is injected, so the tests can use a local key set and a key source
 * that fails, with no network.
 */
export function createTokenVerifier(config: Pick<AuthConfig, "issuer" | "audience">, keys: JWTVerifyGetKey): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer: config.issuer,
          audience: config.audience,
          algorithms: ALLOWED_ALGORITHMS,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        }));
      } catch (err) {
        if (isKeyFetchFailure(err)) {
          throw new ServerError("The key set of the identity provider can not be read.");
        }
        // The message names the failed check only, never a claim value.
        const code = err instanceof joseErrors.JOSEError ? err.code : "ERR_INVALID_TOKEN";
        throw new InvalidTokenError(`The token is not valid (${code}).`);
      }
      if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        throw new InvalidTokenError("The token has no subject.");
      }
      const clientId =
        typeof payload.client_id === "string" ? payload.client_id : typeof payload.azp === "string" ? payload.azp : "unknown";
      const scopes = typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [];
      return {
        token,
        clientId,
        scopes,
        // requireBearerAuth rejects a token with no expiry (expiresAt not a number).
        expiresAt: payload.exp,
        extra: { sub: payload.sub },
      };
    },
  };
}

/**
 * The subject middleware: the sixth check. It runs after requireBearerAuth,
 * which put the AuthInfo in req.auth. A different subject gets 403 in the
 * OAuth JSON form. The response never names the subject of the token.
 */
export function requireSubject(subject: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const auth = (req as Request & { auth?: AuthInfo }).auth;
    if (auth?.extra?.sub === subject) {
      next();
      return;
    }
    res.status(403).json({ error: "access_denied", error_description: "This account is not permitted on this server." });
  };
}

/** The protected resource metadata (RFC 9728) of the door. */
export function protectedResourceMetadata(config: Pick<AuthConfig, "issuer" | "audience">) {
  return {
    resource: config.audience,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
  };
}

/**
 * The two addresses of the metadata. RFC 9728 puts the path of the resource
 * after the well-known name (/.well-known/oauth-protected-resource/mcp), and
 * some clients ask for the bare form. The router serves both, with no token.
 */
export function metadataPaths(audience: string): string[] {
  const path = new URL(audience).pathname.replace(/\/$/, "");
  const bare = "/.well-known/oauth-protected-resource";
  return path && path !== "/" ? [bare, `${bare}${path}`] : [bare];
}

/** The URL of the metadata with the path of the resource, for the WWW-Authenticate header. */
export function resourceMetadataUrl(audience: string): string {
  const url = new URL(audience);
  const paths = metadataPaths(audience);
  return `${url.origin}${paths[paths.length - 1]}`;
}

/** An express router that serves the metadata at its two addresses. */
export function metadataRouter(config: Pick<AuthConfig, "issuer" | "audience">): Router {
  const router = Router();
  const body = protectedResourceMetadata(config);
  for (const path of metadataPaths(config.audience)) {
    router.get(path, (_req, res) => {
      res.json(body);
    });
  }
  return router;
}
