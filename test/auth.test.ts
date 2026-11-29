// Tests of the sign-in code (spike S0b): the 5 token checks, the subject
// middleware (G2), the expiry with no tolerance (G7), the key fetch rule and
// the metadata route. The key pairs are made when the tests run, so no key
// and no token is in git. No network: the server listens on port 0 on
// 127.0.0.1, and the key sets are local.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import {
  SignJWT,
  createLocalJWKSet,
  errors as joseErrors,
  exportJWK,
  exportSPKI,
  generateKeyPair,
  type JWTVerifyGetKey,
  type KeyObject,
} from "jose";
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

const CONFIG: AuthConfig = {
  issuer: "https://idp.example.test",
  audience: "https://door.example.test/mcp",
  subject: "user_owner",
};
const KID = "test-key-1";

let privateKey: KeyObject | CryptoKey;
let publicKey: KeyObject | CryptoKey;
let otherPrivateKey: KeyObject | CryptoKey;
let localKeys: JWTVerifyGetKey;

before(async () => {
  ({ privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true }));
  ({ privateKey: otherPrivateKey } = await generateKeyPair("RS256"));
  const jwk = await exportJWK(publicKey);
  localKeys = createLocalJWKSet({ keys: [{ ...jwk, kid: KID, alg: "RS256", use: "sig" }] });
});

/** Sign a token with the test key. Each argument changes one claim from the valid default. */
async function token(
  claims: Record<string, unknown> = {},
  opts: { key?: KeyObject | CryptoKey; kid?: string; exp?: number | null; iss?: string; aud?: string | string[] } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ client_id: "claude", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? KID })
    .setIssuer(opts.iss ?? CONFIG.issuer)
    .setAudience(opts.aud ?? CONFIG.audience)
    .setSubject((claims.sub as string | undefined) ?? CONFIG.subject)
    .setIssuedAt(now - 5);
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? now + 300);
  return jwt.sign(opts.key ?? privateKey);
}

/** base64url of a JSON value. */
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Start a door with the sign-in chain on port 0, run fn with its base URL, and close it. */
async function withDoor(keys: JWTVerifyGetKey, fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(metadataRouter(CONFIG));
  app.post(
    "/mcp",
    requireBearerAuth({ verifier: createTokenVerifier(CONFIG, keys), resourceMetadataUrl: resourceMetadataUrl(CONFIG.audience) }),
    requireSubject(CONFIG.subject),
    (_req, res) => {
      res.json({ ok: true });
    },
  );
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** POST /mcp with an optional bearer token. */
async function call(base: string, bearer?: string, path = "/mcp") {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: "{}",
  });
  return { status: res.status, auth: res.headers.get("www-authenticate"), body: await res.text() };
}

test("a valid token of the permitted subject passes", async () => {
  await withDoor(localKeys, async (base) => {
    const res = await call(base, await token());
    assert.equal(res.status, 200, res.body);
  });
});

test("check 1: no token or a malformed token gets 401 with WWW-Authenticate and the metadata URL", async () => {
  await withDoor(localKeys, async (base) => {
    for (const bearer of [undefined, "not-a-jwt", "a.b.c"]) {
      const res = await call(base, bearer);
      assert.equal(res.status, 401, String(bearer));
      assert.match(res.auth ?? "", /^Bearer error="invalid_token"/);
      assert.ok(res.auth?.includes(`resource_metadata="${resourceMetadataUrl(CONFIG.audience)}"`), res.auth ?? "");
    }
  });
});

test("check 1: a token in the query string is not read", async () => {
  await withDoor(localKeys, async (base) => {
    const res = await call(base, undefined, `/mcp?access_token=${await token()}`);
    assert.equal(res.status, 401);
  });
});

test("check 2: alg none, HS256 signed with the public key, and an unknown kid get 401", async () => {
  const spki = await exportSPKI(publicKey);
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: CONFIG.issuer, aud: CONFIG.audience, sub: CONFIG.subject, exp: now + 300 };
  const none = `${b64({ alg: "none", typ: "JWT" })}.${b64(claims)}.`;
  const hs256 = await new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", kid: KID })
    .sign(new TextEncoder().encode(spki));
  const unknownKid = await token({}, { kid: "not-in-the-key-set" });
  await withDoor(localKeys, async (base) => {
    for (const [name, bearer] of [["none", none], ["HS256", hs256], ["unknown kid", unknownKid]]) {
      assert.equal((await call(base, bearer)).status, 401, name);
    }
  });
});

test("check 3: a signature of another key gets 401", async () => {
  await withDoor(localKeys, async (base) => {
    assert.equal((await call(base, await token({}, { key: otherPrivateKey }))).status, 401);
  });
});

test("check 4: a wrong issuer or a wrong audience gets 401, and an audience list with the door passes", async () => {
  await withDoor(localKeys, async (base) => {
    const wrongIss = await call(base, await token({}, { iss: "https://other-idp.example.test" }));
    assert.equal(wrongIss.status, 401);
    assert.doesNotMatch(wrongIss.body, /other-idp/, "the response does not repeat a claim value");
    assert.equal((await call(base, await token({}, { aud: "https://other.example.test/mcp" }))).status, 401);
    assert.equal((await call(base, await token({}, { aud: ["https://other.example.test", CONFIG.audience] }))).status, 200);
  });
});

test("check 5: a token that expired 10 seconds ago gets 401 (no tolerance, G7), and a token with no expiry gets 401", async () => {
  const now = Math.floor(Date.now() / 1000);
  await withDoor(localKeys, async (base) => {
    assert.equal((await call(base, await token({}, { exp: now - 10 }))).status, 401);
    assert.equal((await call(base, await token({}, { exp: null }))).status, 401);
  });
});

test("check 6: a valid token of another subject gets 403 in the OAuth JSON form, with no subject in it", async () => {
  await withDoor(localKeys, async (base) => {
    const res = await call(base, await token({ sub: "user_someone_else" }));
    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(res.body), { error: "access_denied", error_description: "This account is not permitted on this server." });
    assert.doesNotMatch(res.body, /someone_else|user_owner/);
  });
});

test("a key fetch that fails on the network or times out gets 500, not 401", async () => {
  const network: JWTVerifyGetKey = async () => {
    throw new TypeError("fetch failed");
  };
  const timeout: JWTVerifyGetKey = async () => {
    throw new joseErrors.JWKSTimeout();
  };
  for (const keys of [network, timeout, remoteKeySet("http://127.0.0.1:1/jwks")]) {
    await withDoor(keys, async (base) => {
      const res = await call(base, await token());
      assert.equal(res.status, 500, res.body);
      assert.equal(res.auth, null, "a 500 has no WWW-Authenticate, so the connector does not start a new sign-in");
    });
  }
});

test("the metadata answers at both addresses with no token, and names the resource and the issuer", async () => {
  assert.deepEqual(metadataPaths(CONFIG.audience), [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]);
  assert.equal(resourceMetadataUrl(CONFIG.audience), "https://door.example.test/.well-known/oauth-protected-resource/mcp");
  await withDoor(localKeys, async (base) => {
    for (const path of metadataPaths(CONFIG.audience)) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
      assert.deepEqual(await res.json(), {
        resource: CONFIG.audience,
        authorization_servers: [CONFIG.issuer],
        bearer_methods_supported: ["header"],
      });
    }
  });
});
