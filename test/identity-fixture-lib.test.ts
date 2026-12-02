import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  IDENTITY_AUDIENCE,
  IDENTITY_ISSUER,
  IDENTITY_PORT,
  IDENTITY_REFRESH_SKEW_SECONDS,
  IDENTITY_TOKEN_TTL_SECONDS,
  NOISY_TENANT,
  PREMIUM_TENANT,
  generateIdentityTls,
  startIdentityFixture,
  tokenFingerprint,
} from "../demo/identity-fixture-lib.ts";
import type { IdentityFixture } from "../demo/identity-fixture-lib.ts";
import { dig } from "../load/json-lib.ts";

const temp = mkdtempSync(path.join(tmpdir(), "moflux-test-identity-"));
after(() => rmSync(temp, { recursive: true, force: true }));

/** The fixture signs its certificates with the openssl command, as the demos do. */
const noOpenSsl = spawnSync("openssl", ["version"]).status !== 0 && "the openssl command is not available";

/** A token's header and claims. */
const decode = (token: string): unknown[] => token.split(".").slice(0, 2).map((part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);

/** GETs a path of the fixture over TLS, trusting only the fixture's own CA. */
function get(fixture: IdentityFixture, route: string): Promise<{ status: number | undefined; type: string | undefined; cache: string | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port: fixture.port, path: route, ca: readFileSync(fixture.tls.ca), agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, type: response.headers["content-type"], cache: response.headers["cache-control"], body }));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("identity constants", () => {
  test("name the issuer, the audience, the tenants and the token lifetime", () => {
    assert.deepEqual(
      [IDENTITY_ISSUER, IDENTITY_AUDIENCE, IDENTITY_PORT, PREMIUM_TENANT, NOISY_TENANT, IDENTITY_TOKEN_TTL_SECONDS, IDENTITY_REFRESH_SKEW_SECONDS],
      ["https://moflux-bench.local/", "moflux-bench", 9010, "tenant-premium", "tenant-noisy", 3600, 600],
    );
  });
});

describe("tokenFingerprint", () => {
  test("is twelve hex characters of the token's SHA-256", () => {
    assert.equal(tokenFingerprint("token"), "3c469e9d6c58");
    assert.notEqual(tokenFingerprint("another token"), tokenFingerprint("token"));
  });

  test("has nothing to say about what is not a token", () => {
    for (const token of ["", null, undefined, 5]) assert.equal(tokenFingerprint(token), null);
  });
});

describe("generateIdentityTls", { skip: process.platform === "win32" }, () => {
  /** Runs `fn` with only `bin` on the path, so that `openssl` is whatever is there, or nothing. */
  function withPath(bin: string, fn: () => void): void {
    const saved = process.env.PATH;
    process.env.PATH = bin;
    try { fn(); } finally { process.env.PATH = saved; }
  }

  test("says so when openssl cannot start", () => {
    const empty = path.join(temp, "empty-bin");
    mkdirSync(empty);
    withPath(empty, () => {
      assert.throws(() => generateIdentityTls(path.join(temp, "no-openssl")), { message: "openssl could not start: spawnSync openssl ENOENT" });
    });
  });

  test("reports a failing openssl command with what it wrote", () => {
    const bin = path.join(temp, "failing-bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "openssl"), "#!/bin/sh\necho 'no entropy' >&2\nexit 3\n");
    chmodSync(path.join(bin, "openssl"), 0o755);
    withPath(bin, () => {
      assert.throws(() => generateIdentityTls(path.join(temp, "failing-openssl")), {
        message: "openssl req -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out ca.pem -days 2 -subj /CN=MoFlux Bench Ephemeral CA " +
          "failed with exit code 3: no entropy\n",
      });
    });
  });
});

describe("startIdentityFixture", { skip: noOpenSsl }, () => {
  const runtime = path.join(temp, "runtime");
  let started: IdentityFixture | undefined;
  /** The fixture every test here shares. */
  const fixture = (): IdentityFixture => {
    assert.ok(started, "the fixture has started");
    return started;
  };
  before(async () => { started = await startIdentityFixture(runtime, { port: 0 }); });
  after(async () => { await started?.close(); });

  test("refuses a lifetime or a refresh margin that makes no sense, before doing any work", async () => {
    const unused = path.join(temp, "unused");
    for (const tokenTtlSeconds of [0, NaN]) {
      await assert.rejects(startIdentityFixture(unused, { tokenTtlSeconds }), { message: "startIdentityFixture requires a positive tokenTtlSeconds" });
    }
    for (const refreshSkewSeconds of [-1, Infinity]) {
      await assert.rejects(startIdentityFixture(unused, { refreshSkewSeconds }), { message: "startIdentityFixture requires a non-negative refreshSkewSeconds" });
    }
    assert.throws(() => statSync(unused), { code: "ENOENT" });
  });

  test("describes itself and cannot be changed", () => {
    const identity = fixture();
    assert.deepEqual(Object.keys(identity), ["port", "url", "jwks", "tokens", "tls", "tokenTtlSeconds", "refreshSkewSeconds", "credentialState", "refresh", "close"]);
    assert.equal(identity.url, `https://127.0.0.1:${identity.port}`);
    assert.deepEqual([identity.tokenTtlSeconds, identity.refreshSkewSeconds], [3600, 600]);
    for (const part of [identity, identity.tokens, identity.jwks, identity.jwks.keys, identity.tls]) assert.ok(Object.isFrozen(part));
  });

  test("writes a one-run CA and server certificate that only the owner can read the keys of", () => {
    const identity = fixture();
    assert.deepEqual(identity.tls, { ca: path.join(runtime, "ca.pem"), key: path.join(runtime, "server-key.pem"), cert: path.join(runtime, "server.pem") });
    assert.deepEqual(readdirSync(runtime).filter((name) => name !== "ca.srl").sort(), ["ca-key.pem", "ca.pem", "server-key.pem", "server.cnf", "server.csr", "server.pem"]);
    assert.deepEqual([mode(runtime), mode(path.join(runtime, "ca-key.pem")), mode(path.join(runtime, "server-key.pem")), mode(path.join(runtime, "server.cnf"))], ["700", "600", "600", "600"]);
  });

  test("mints a token for each identity, with that identity's claims", () => {
    const identity = fixture();
    assert.deepEqual(Object.keys(identity.tokens), ["premium", "noisy", "operator"]);
    const [header, claims] = decode(identity.tokens.premium);
    assert.deepEqual(header, { alg: "RS256", typ: "JWT", kid: "moflux-bench-identity" });
    assert.deepEqual(
      [dig(claims, "iss"), dig(claims, "aud"), dig(claims, "sub"), dig(claims, "tenant_id"), dig(claims, "azp"), dig(claims, "roles")],
      ["https://moflux-bench.local/", "moflux-bench", "premium-user", "tenant-premium", "latency-sensitive-app", ["tyr.invoke", "tier.premium"]],
    );
    // Issued five seconds in the past, to absorb clock skew, and valid for the full lifetime from now.
    assert.equal(Number(dig(claims, "exp")) - Number(dig(claims, "iat")), 3605);
    assert.match(String(dig(claims, "jti")), /^moflux-bench-\d+$/);
    const [, noisy] = decode(identity.tokens.noisy);
    assert.deepEqual([dig(noisy, "sub"), dig(noisy, "tenant_id"), dig(noisy, "roles")], ["noisy-worker", "tenant-noisy", ["tyr.invoke"]]);
    const [, operator] = decode(identity.tokens.operator);
    assert.deepEqual([dig(operator, "sub"), dig(operator, "tenant_id"), dig(operator, "roles")], ["moflux-bench-harness", undefined, ["tyr.operator"]]);
    assert.equal(identity.tokens.stranger, undefined);
  });

  test("serves the key its tokens verify against, over TLS", async () => {
    const identity = fixture();
    const jwks = await get(identity, "/jwks");
    assert.deepEqual([jwks.status, jwks.type, jwks.cache], [200, "application/json", "public, max-age=60"]);
    assert.equal(jwks.body, JSON.stringify(identity.jwks));
    const [key] = identity.jwks.keys;
    assert.deepEqual([key.kty, key.kid, key.alg, key.use, key.e], ["RSA", "moflux-bench-identity", "RS256", "sig", "AQAB"]);
    assert.equal("d" in key, false, "the private exponent is not published");
    const token = identity.tokens.premium;
    const [signingInput, signature] = [token.split(".").slice(0, 2).join("."), token.split(".")[2]];
    assert.equal(verify("RSA-SHA256", Buffer.from(signingInput), createPublicKey({ key, format: "jwk" }), Buffer.from(signature, "base64url")), true);
    assert.deepEqual(await get(identity, "/healthz"), { status: 200, type: "application/json", cache: undefined, body: '{"ok":true}' });
    assert.deepEqual(await get(identity, "/nope"), { status: 404, type: "application/json", cache: undefined, body: '{"error":"not_found"}' });
  });

  test("hands out the same token until it is refreshed, and says so without revealing it", () => {
    const identity = fixture();
    const first = identity.tokens.premium;
    assert.equal(identity.tokens.premium, first);
    const before = identity.credentialState("premium");
    assert.deepEqual(Object.keys(before), ["identity", "fingerprint", "issuedAtMs", "issuedAt", "expiresAtMs", "expiresAt", "expiresInMs", "expired", "mintCount", "lastMintReason"]);
    assert.ok(Object.isFrozen(before));
    assert.deepEqual([before.identity, before.fingerprint, before.expired, before.lastMintReason], ["premium", tokenFingerprint(first), false, "initial"]);
    assert.deepEqual([before.expiresAtMs - before.issuedAtMs, before.issuedAt, before.expiresAt],
      [3_605_000, new Date(before.issuedAtMs).toISOString(), new Date(before.expiresAtMs).toISOString()]);
    assert.ok(before.expiresInMs > 3_590_000 && before.expiresInMs <= 3_600_000);

    const refreshed = identity.refresh("premium");
    assert.deepEqual([refreshed.mintCount, refreshed.lastMintReason], [before.mintCount + 1, "forced"]);
    assert.notEqual(identity.tokens.premium, first);
    assert.equal(refreshed.fingerprint, tokenFingerprint(identity.tokens.premium));
    assert.equal(identity.refresh("noisy", "http_401").lastMintReason, "http_401");
  });

  test("does not know an identity it was not given", () => {
    const identity = fixture();
    assert.throws(() => identity.credentialState("stranger"), { message: 'unknown benchmark identity "stranger"' });
    assert.throws(() => identity.refresh("stranger"), { message: 'unknown benchmark identity "stranger"' });
  });

  test("replaces a token that is about to expire each time it is read", async () => {
    // A 30-second lifetime is always inside a 60-second refresh margin.
    const shortLived = await startIdentityFixture(path.join(temp, "short-lived"), { port: 0, tokenTtlSeconds: 30, refreshSkewSeconds: 60 });
    try {
      const first = shortLived.tokens.operator;
      assert.notEqual(shortLived.tokens.operator, first);
      const state = shortLived.credentialState("operator");
      assert.deepEqual([state.lastMintReason, state.expiresAtMs - state.issuedAtMs], ["expiry-approaching", 35_000]);
      assert.ok(state.mintCount > 3);
    } finally {
      await shortLived.close();
    }
    // Closing a second time reports that the server is not running.
    await assert.rejects(shortLived.close(), { code: "ERR_SERVER_NOT_RUNNING" });
  });
});
