/**
 * openai-overload-stack-lib.ts — what the MoFlux arm of the OpenAI overload
 * comparison needs beside the provider: an identity for each workload class
 * that Tyr will accept, the key set Tyr checks it against, and the wait for
 * Tyr to be ready.
 */
import {
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A key pair made for this run, its public half as a JWKS, and one signed
 * token per workload class. Tyr maps a token's `azp` to an admission class,
 * which is how the benchmark's "interactive" and "batch" requests are told
 * apart. A token is good for an hour.
 */
export function makeIdentityMaterial(runId: string) {
  const kid = `moflux-bench-${runId}`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const issuer = "moflux-bench-openai-overload";
  const audience = "moflux-bench-openai-overload";
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const mint = (applicationId: string) => {
    const now = Math.floor(Date.now() / 1_000);
    const header = encode({ alg: "RS256", kid, typ: "JWT" });
    const payload = encode({
      iss: issuer,
      aud: audience,
      sub: `moflux-bench-${applicationId}`,
      azp: applicationId,
      roles: ["tyr.invoke"],
      iat: now,
      exp: now + 3_600,
    });
    const signature = sign(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`, "ascii"),
      privateKey,
    ).toString("base64url");
    return `${header}.${payload}.${signature}`;
  };
  return {
    issuer,
    audience,
    jwks: { keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] },
    tokens: {
      interactive: mint("interactive"),
      batch: mint("batch"),
    },
  };
}

/**
 * Serves `jwks` at `/jwks` and nothing else. Tyr runs in a container and
 * reads it through the host gateway, so the default is to listen on every
 * address.
 */
export async function startJwksServer(jwks: unknown, port: number, host = "0.0.0.0"): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/jwks") {
      res.writeHead(404).end();
      return;
    }
    const body = JSON.stringify(jwks);
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
    });
    res.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return server;
}

/** Stops a server and waits for it. Nothing to do for a server that never started. */
export async function closeServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
}

/** Waits until the Tyr behind `mofluxUrl` answers its readiness check, and throws when it has not by `timeoutMs`. */
export async function waitForTyr(mofluxUrl: string, timeoutMs = 30_000, pollMs = 150): Promise<void> {
  const healthUrl = new URL(mofluxUrl);
  healthUrl.pathname = "/readyz";
  healthUrl.search = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl);
      if (response.ok) return;
    } catch {
      // retry
    }
    await sleep(pollMs);
  }
  throw new Error(`Tyr did not become ready at ${healthUrl} within ${timeoutMs}ms`);
}
