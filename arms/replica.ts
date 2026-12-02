/**
 * replica.ts — one application replica with a pluggable admission policy.
 *
 * Every arm sits in the same position in the request path and forwards
 * identically; the ONLY thing that varies is the admission decision. That is
 * what makes the latency and goodput numbers comparable — if the arms differed
 * in their proxy implementation, the comparison would measure the proxy.
 *
 *   --arm=passthrough   Arm 1. No admission control. The baseline.
 *   --arm=static-cap    Arms 2 and 3. Local semaphore, no coordination.
 *                       Arm 2: --max-concurrent = envelope / replicaCount
 *                       Arm 3: --max-concurrent = envelope  (the pathology:
 *                       every replica believes it owns the whole envelope)
 *   --arm=redis         Arm 4. Fleet-coordinated concurrency AND token budget
 *                       via an atomic Lua script, with TTL leak recovery.
 *                       This is the buy-vs-build competitor, built properly.
 *
 * Deliberate limitations of the redis arm, which are the point of including it:
 *   - a Redis round trip on every admission (latency + a new hard dependency)
 *   - no priority reserve: batch traffic can starve interactive traffic
 *   - no reconciliation: max_tokens stays held for the whole call, so the
 *     budget is mostly phantom reservation
 *   - crash leaks capacity until the lease TTL expires
 *
 * The policies are in admission-policy-lib, the command line in
 * replica-config-lib and the counters in replica-metrics-lib.
 */

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dig } from "../load/json-lib.ts";
import { createClassPolicies, estimateReservation } from "./admission-policy-lib.ts";
import { parseArgs, replicaConfig, replicaConfigProblem } from "./replica-config-lib.ts";
import { createReplicaState, renderMetrics } from "./replica-metrics-lib.ts";

// ── args ─────────────────────────────────────────────────────────────

const CONFIG = replicaConfig(parseArgs(process.argv.slice(2)));
const problem = replicaConfigProblem(CONFIG);
if (problem !== null) {
  console.error(problem);
  process.exit(2);
}

// ── metrics and admission policies ───────────────────────────────────

const state = createReplicaState();
const { counters } = state;
const { policies, coordinator } = await createClassPolicies(CONFIG, state);

// ── server ───────────────────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    sendJson(res, 200, { ok: true, arm: CONFIG.arm, id: CONFIG.id });
    return;
  }
  if (req.method === "GET" && req.url === "/metrics") {
    const body = renderMetrics(CONFIG, state);
    res.writeHead(200, {
      "content-type": "text/plain; version=0.0.4",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  const path = req.url ?? "";
  if (req.method !== "POST" || !(path === "/v1/chat/completions" || path === "/v1/messages")) {
    sendJson(res, 404, { error: { type: "not_found" } });
    return;
  }

  let body: unknown;
  try {
    body = await readJson(req);
  } catch {
    sendJson(res, 400, { error: { type: "invalid_request_error" } });
    return;
  }

  counters.received += 1;
  const reserved = CONFIG.arm === "redis" ? estimateReservation(CONFIG, body) : 0;
  const requestClass = dig(body, "model") === "sim-model-batch" ? "batch" : "interactive";
  const requestPolicy = policies[requestClass];

  const waitStart = performance.now();
  const decision = await requestPolicy.acquire(reserved);
  counters.admissionWaitMsSum += performance.now() - waitStart;

  if (!decision.ok) {
    if (decision.reason === "budget_limit") counters.rejectedBudget += 1;
    else if (decision.reason === "queue_timeout") counters.rejectedQueueTimeout += 1;
    else counters.rejectedConcurrency += 1;
    // 429 with a reason the load generator can classify: a *cheap local
    // reject*, structurally different from a 429 earned after burning
    // upstream capacity.
    sendJson(
      res,
      429,
      { error: { type: "capacity_rejected", reason: decision.reason, local: true } },
      { "x-bench-reject": decision.reason, "x-bench-local": "1" },
    );
    return;
  }

  counters.admitted += 1;
  counters.tokensReserved += decision.reserved;
  state.inFlight += 1;

  let released = false;
  const finish = () => {
    if (released) return;
    released = true;
    state.inFlight -= 1;
    decision.release();
  };

  // The request body has already been fully consumed by readJson(req). Do not
  // use IncomingMessage's `close` event as a client-disconnect signal here:
  // modern Node also emits it when the request itself completes normally. A
  // premature ServerResponse `close` is the signal that the caller can no
  // longer receive this response, so only that should cancel the provider call.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      counters.clientDisconnects += 1;
      controller.abort();
    }
    finish();
  });

  try {
    const upstream = await fetch(`${CONFIG.upstream}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (upstream.status === 429) counters.upstream429 += 1;
    else if (upstream.status >= 500) counters.upstream5xx += 1;
    else if (upstream.ok) counters.upstream2xx += 1;

    const headers: Record<string, string> = { "content-type": upstream.headers.get("content-type") ?? "application/json" };
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) headers["retry-after"] = retryAfter;
    res.writeHead(upstream.status, headers);

    if (!upstream.body) {
      res.end();
      finish();
      return;
    }

    // Stream through, sniffing usage so actual-vs-reserved is measurable.
    const decoder = new TextDecoder();
    let tail = "";
    for await (const chunk of upstream.body) {
      const text = decoder.decode(chunk, { stream: true });
      tail = (tail + text).slice(-4096);
      res.write(chunk);
    }
    res.end();

    const usage = /"usage"\s*:\s*\{[^}]*"total_tokens"\s*:\s*(\d+)/.exec(tail);
    if (usage) counters.tokensActual += Number(usage[1]);
  } catch (err) {
    if (dig(err, "name") !== "AbortError") {
      counters.transportErrors += 1;
      if (!res.headersSent) sendJson(res, 502, { error: { type: "upstream_unreachable" } });
      else res.end();
    }
  } finally {
    finish();
  }
});

server.on("error", (error) => {
  const code = dig(error, "code");
  const detail = code === "EADDRINUSE"
    ? `port ${CONFIG.port} is already in use by another process`
    : `${code ?? "error"}: ${error?.message ?? String(error)}`;
  console.error(`replica ${CONFIG.id} failed to start: ${detail}`);
  process.exit(1);
});
server.listen(CONFIG.port, "0.0.0.0", () => {
  console.log(
    `replica ${CONFIG.id} :${CONFIG.port} arm=${CONFIG.arm} ` +
      `maxConcurrent=${CONFIG.maxConcurrent} tokenBudget=${CONFIG.tokenBudget} -> ${CONFIG.upstream}`,
  );
});

const stopSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
for (const signal of stopSignals) {
  process.on(signal, () => {
    server.close();
    coordinator?.close();
    process.exit(0);
  });
}
