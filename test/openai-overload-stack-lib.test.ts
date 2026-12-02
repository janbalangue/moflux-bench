import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import type { TestContext } from "node:test";
import { closeServer, makeIdentityMaterial, startJwksServer, waitForTyr } from "../demo/openai-overload-stack-lib.ts";
import { closedPort, listening } from "./openai-overload-support.ts";

// Every expected claim, header and message here was recorded from the code as it stood in the JavaScript openai-overload script at v0.54.0.
// The servers listen on loopback ports of their own. The script's own JWKS server listens on every address, which a test does not.

const decoded = (part: string): unknown => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
const message = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); } catch (error) { assert.ok(error instanceof Error); return error.message; }
  return assert.fail("expected a rejection");
};
const portOf = (server: Server): number => {
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
};

describe("makeIdentityMaterial", () => {
  test("makes a key for the run and publishes its public half as a signing key", () => {
    const { issuer, audience, jwks } = makeIdentityMaterial("20261201T120000Z");
    assert.deepEqual([issuer, audience], ["moflux-bench-openai-overload", "moflux-bench-openai-overload"]);
    assert.equal(jwks.keys.length, 1);
    const [key] = jwks.keys;
    assert.deepEqual(Object.keys(key), ["kty", "n", "e", "kid", "alg", "use"]);
    assert.deepEqual([key.kty, key.e, key.kid, key.alg, key.use], ["RSA", "AQAB", "moflux-bench-20261201T120000Z", "RS256", "sig"]);
    // A 2048-bit modulus, in base64url.
    assert.equal(String(key.n).length, 342);
  });

  test("signs one token for each workload class, which the published key verifies", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1, 12, 0, 0) });
    const { jwks, tokens } = makeIdentityMaterial("run-7");
    assert.deepEqual(Object.keys(tokens), ["interactive", "batch"]);
    for (const [applicationId, token] of Object.entries(tokens)) {
      const [header, payload, signature] = token.split(".");
      assert.deepEqual(decoded(header), { alg: "RS256", kid: "moflux-bench-run-7", typ: "JWT" });
      assert.deepEqual(decoded(payload), {
        iss: "moflux-bench-openai-overload", aud: "moflux-bench-openai-overload", sub: `moflux-bench-${applicationId}`, azp: applicationId, roles: ["tyr.invoke"],
        iat: 1_796_126_400, exp: 1_796_130_000,
      });
      assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`, "ascii"), createPublicKey({ key: jwks.keys[0], format: "jwk" }), Buffer.from(signature, "base64url")), true);
    }
    assert.notEqual(tokens.interactive, tokens.batch);
  });

  test("makes a new key every time", () => {
    const first = makeIdentityMaterial("run"), second = makeIdentityMaterial("run");
    assert.notEqual(first.jwks.keys[0].n, second.jwks.keys[0].n);
    const [header, payload, signature] = first.tokens.batch.split(".");
    assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`, "ascii"), createPublicKey({ key: second.jwks.keys[0], format: "jwk" }), Buffer.from(signature, "base64url")), false);
  });
});

describe("startJwksServer", () => {
  const JWKS = { keys: [{ kty: "RSA", kid: "moflux-bench-run", n: "abc", e: "AQAB", alg: "RS256", use: "sig" }] };
  const started = async (t: TestContext) => {
    const server = await startJwksServer(JWKS, 0, "127.0.0.1");
    t.after(() => closeServer(server));
    return { server, origin: `http://127.0.0.1:${portOf(server)}` };
  };

  test("serves the key set at /jwks, uncached", async (t) => {
    const { origin } = await started(t);
    const response = await fetch(`${origin}/jwks`);
    const text = await response.text();
    assert.deepEqual([response.status, response.headers.get("content-type"), response.headers.get("cache-control"), response.headers.get("content-length")], [200, "application/json", "no-store", String(Buffer.byteLength(text))]);
    assert.deepEqual(JSON.parse(text), JWKS);
  });

  test("answers 404 to any other path or method", async (t) => {
    const { origin } = await started(t);
    for (const [method, path] of [["GET", "/"], ["GET", "/jwks/"], ["GET", "/jwks?x=1"], ["GET", "/other"], ["POST", "/jwks"], ["HEAD", "/jwks"]]) {
      const response = await fetch(`${origin}${path}`, { method });
      assert.deepEqual([response.status, await response.text()], [404, ""], `${method} ${path}`);
    }
  });

  test("listens where it is told to, and on every address when it is not told", async (t) => {
    const { server } = await started(t);
    assert.deepEqual(server.address(), { address: "127.0.0.1", family: "IPv4", port: portOf(server) });
    assert.equal(startJwksServer.length, 2, "the address is a third argument with a default");
  });

  test("fails when its port is taken", async (t) => {
    const { server } = await started(t);
    assert.equal(await message(() => startJwksServer(JWKS, portOf(server), "127.0.0.1")), `listen EADDRINUSE: address already in use 127.0.0.1:${portOf(server)}`);
  });
});

describe("closeServer", () => {
  test("stops a server and waits for it", async () => {
    const server = await startJwksServer({ keys: [] }, 0, "127.0.0.1");
    const port = portOf(server);
    assert.equal(await closeServer(server), undefined);
    assert.equal(server.listening, false);
    assert.equal(await message(() => fetch(`http://127.0.0.1:${port}/jwks`)), "fetch failed");
  });

  test("has nothing to do for a server that never started", async () => {
    assert.equal(await closeServer(null), undefined);
  });
});

describe("waitForTyr", () => {
  /** A stand-in for Tyr whose readiness check fails `refusals` times before it passes. It notes what it was asked. */
  async function tyr(t: TestContext, refusals: number, failure: "status" | "drop" = "status") {
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`);
      if (asked.length > refusals) { response.writeHead(200, { connection: "close" }).end(); return; }
      if (failure === "drop") { request.socket.destroy(); return; }
      response.writeHead(503, { connection: "close" }).end();
    });
    return { asked, url: `http://127.0.0.1:${await listening(t, server)}/v1/chat/completions?x=1` };
  }

  test("asks the readiness check of the server its address names, without the path or the query", async (t) => {
    const stand = await tyr(t, 0);
    assert.equal(await waitForTyr(stand.url, 1000, 10), undefined);
    assert.deepEqual(stand.asked, ["GET /readyz"]);
  });

  test("keeps asking while the check fails or the connection drops", async (t) => {
    for (const failure of ["status", "drop"] as const) {
      const stand = await tyr(t, 3, failure);
      await waitForTyr(stand.url, 2000, 5);
      assert.deepEqual(stand.asked, ["GET /readyz", "GET /readyz", "GET /readyz", "GET /readyz"], failure);
    }
  });

  test("gives up after the timeout, naming the address it asked", async (t) => {
    const stand = await tyr(t, Infinity);
    const origin = new URL(stand.url).origin;
    const started = performance.now();
    assert.equal(await message(() => waitForTyr(stand.url, 120, 10)), `Tyr did not become ready at ${origin}/readyz within 120ms`);
    assert.ok(performance.now() - started >= 110);
    assert.ok(stand.asked.length >= 2);
  });

  test("gives up the same way when nothing is listening", async () => {
    const port = await closedPort();
    assert.equal(await message(() => waitForTyr(`http://127.0.0.1:${port}/v1/chat/completions`, 60, 10)), `Tyr did not become ready at http://127.0.0.1:${port}/readyz within 60ms`);
  });

  test("needs only the address: the timeout and the interval have defaults", () => {
    assert.equal(waitForTyr.length, 1);
  });

  test("refuses an address that is not one before it asks anything", async () => {
    assert.equal(await message(() => waitForTyr("not an address", 60, 10)), "Invalid URL");
  });
});
