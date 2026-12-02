/**
 * provider-sim.ts — synthetic LLM provider with a parameterized
 * concurrency/throughput degradation curve.
 *
 * Models the constraint that actually bites a shared inference pool:
 * per-stream token rate falls as batch concurrency rises. The curve is the
 * Universal Scalability Law (Gunther), so it is a published model with two
 * interpretable parameters rather than an invented shape:
 *
 *   speedup(n)      = n / (1 + sigma*(n-1) + kappa*n*(n-1))
 *   aggregate(n)    = r1 * speedup(n)          tokens/sec across all streams
 *   perStream(n)    = aggregate(n) / n         tokens/sec for one stream
 *
 *   sigma = contention   (0 = linear scaling, 1 = fully serialized)
 *   kappa = coherency    (>0 makes aggregate throughput retrograde past a peak)
 *
 * sigma=0, kappa=0 is the null hypothesis: capacity is free, so token-aware
 * admission should show little benefit. Sweeping sigma upward is how you show
 * a result holds across a range instead of at one convenient point.
 *
 * Emission is simulated on a fixed tick. Each active request accrues tokens at
 * the current perStream(n) rate, so a request that starts alone and is later
 * joined by 40 others slows down mid-stream — which is what makes
 * reconciliation and overrun behavior worth measuring.
 *
 * Deliberately NOT leaked to the client: the sampled output length. The
 * estimator must not be able to see what it is trying to predict.
 *
 * This file is the server. The curve is in usl-lib, the pool and its tick in
 * pool-lib, the deterministic draws in sampling-lib.
 */

import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { dig } from "../load/json-lib.ts";
import { createSimPool, recordModelRequest, recordOccupancy, resetCounters, sendJson, tick, tryStart } from "./pool-lib.ts";
import { sampleOutputTokens, trueInputTokens, uniform } from "./sampling-lib.ts";
import { parseArgs, simConfig } from "./sim-config-lib.ts";
import { renderMetrics } from "./sim-metrics-lib.ts";
import { aggregateRate, perStreamRate } from "./usl-lib.ts";
import type { SimJob } from "../types/sim.ts";

/**
 * Identifies this specific simulator process.
 *
 * Binding a socket is not the same as owning the address a caller will dial.
 * On macOS a listener bound to `127.0.0.1:9000` and one bound to `0.0.0.0:9000`
 * can coexist, and the specific bind wins loopback — so this process can start
 * cleanly while every replica request lands somewhere else entirely. The id is
 * printed in the startup banner and served from `/admin/stats`, which lets the
 * presenter prove that the provider it dialed is the child it launched.
 */
const INSTANCE_ID = randomUUID();
const SERVICE_NAME = "moflux-provider-sim";

// ── args and state ───────────────────────────────────────────────────

const CONFIG = simConfig(parseArgs(process.argv.slice(2)));
const pool = createSimPool(CONFIG);
const { active, waiting, counters } = pool;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 64 * 1024 * 1024) throw new Error("payload too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const ticker = setInterval(() => tick(pool), CONFIG.tickMs);
ticker.unref?.();

// ── server ───────────────────────────────────────────────────────────

let sequence = 0;

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && req.url === "/metrics") {
    const body = renderMetrics(pool);
    res.writeHead(200, {
      "content-type": "text/plain; version=0.0.4",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  if (req.method === "GET" && req.url === "/admin/stats") {
    const n = active.size;
    sendJson(res, 200, {
      service: SERVICE_NAME,
      instance: INSTANCE_ID,
      config: CONFIG,
      active: n,
      queued: waiting.length,
      perStreamTokensPerSec: Number(perStreamRate(CONFIG, n, CONFIG.r1).toFixed(3)),
      aggregateTokensPerSec: Number(aggregateRate(CONFIG, n, CONFIG.r1).toFixed(3)),
      counters,
    });
    return;
  }

  if (req.method === "POST" && req.url === "/admin/reset") {
    resetCounters(counters);
    sendJson(res, 200, { ok: true });
    return;
  }

  const isChat = req.url === "/v1/chat/completions";
  const isResponses = req.url === "/v1/responses";
  const isMessages = req.url === "/v1/messages";
  if (req.method !== "POST" || !(isChat || isResponses || isMessages)) {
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

  const requestReceivedAt = Date.now();
  const bodyModel = dig(body, "model");
  const requestModel = typeof bodyModel === "string" && bodyModel !== ""
    ? bodyModel
    : "sim-model";
  counters.received += 1;
  recordModelRequest(counters, requestModel, requestReceivedAt);

  // Backpressure: envelope full and queue full -> provider-side 429.
  if (active.size >= CONFIG.envelope && waiting.length >= CONFIG.queue) {
    counters.rejected429 += 1;
    sendJson(
      res,
      429,
      { error: { type: "rate_limit_error", message: "simulated pool saturated" } },
      { "retry-after": "1" },
    );
    return;
  }

  sequence += 1;
  const directSeed = Number(dig(body, "seed"));
  const replayUser = dig(body, "metadata", "user_id");
  const anthropicReplayKey = typeof replayUser === "string"
    ? replayUser.trim()
    : "";
  const requestKey = Number.isFinite(directSeed)
    ? `trace-${directSeed}`
    : anthropicReplayKey !== ""
      ? `trace-${anthropicReplayKey}`
      : `untraced-${sequence}`;
  const inputTokens = trueInputTokens(CONFIG, body, requestKey);
  const cap = Number(dig(body, "max_tokens") ?? dig(body, "max_completion_tokens") ?? dig(body, "max_output_tokens") ?? 4096);

  const roll = uniform(CONFIG.seed, requestKey, "fault");
  const injectFault =
    roll < CONFIG.failRate ? "500" : roll < CONFIG.failRate + CONFIG.stallRate ? "stall" : null;

  const job: SimJob = {
    id: `${isMessages ? "simmsg" : isResponses ? "simresp" : "simcmpl"}_${requestKey}`,
    api: isMessages ? "anthropic" : isResponses ? "openai-responses" : "openai-chat",
    res,
    model: requestModel,
    stream: dig(body, "stream") === true,
    receivedAt: requestReceivedAt,
    enqueuedAt: requestReceivedAt,
    inputTokens,
    // sampled, and never disclosed to the caller
    targetOutput: sampleOutputTokens(CONFIG, Number.isFinite(cap) && cap > 0 ? cap : 4096, requestKey),
    prefillRemaining: inputTokens,
    notBefore: Date.now() + CONFIG.ttftBaseMs,
    tokenCredit: 0,
    emitted: 0,
    aborted: false,
    settled: false,
    headersSent: false,
    injectFault,
    timer: null,
  };

  // `req.on("aborted")` is deprecated and does not fire reliably on modern
  // Node. Without this, an abandoned request keeps its envelope slot forever
  // and silently steals throughput from live streams — which corrupts every
  // measurement taken afterwards.
  res.on("close", () => {
    if (job.settled) return;
    job.aborted = true;
    if (job.timer) clearTimeout(job.timer);
    let reclaimed = active.delete(job);
    const queued = waiting.indexOf(job);
    if (queued !== -1) {
      waiting.splice(queued, 1);
      reclaimed = true;
    }
    if (reclaimed) counters.disconnected += 1;
    tryStart(pool);
  });

  waiting.push(job);
  if (waiting.length > counters.peakQueue) counters.peakQueue = waiting.length;
  tryStart(pool);
});

// Occupancy is sampled on a timer as well as on admission: see recordOccupancy.
const occupancySampler = setInterval(() => recordOccupancy(pool), 200);
occupancySampler.unref();
// Without this, a taken port surfaces as an unhandled 'error' event: a stack
// trace from node:net that says nothing about which demo component collided
// with what. The supervisor reads this line back out of the child's output.
server.on("error", (error) => {
  const code = dig(error, "code");
  const detail = code === "EADDRINUSE"
    ? `port ${CONFIG.port} is already in use by another process`
    : `${code ?? "error"}: ${error?.message ?? String(error)}`;
  console.error(`provider-sim failed to start: ${detail}`);
  process.exit(1);
});
server.listen(CONFIG.port, "0.0.0.0", () => {
  console.log(
    `provider-sim :${CONFIG.port} envelope=${CONFIG.envelope} queue=${CONFIG.queue} ` +
      `sigma=${CONFIG.sigma} kappa=${CONFIG.kappa} r1=${CONFIG.r1} seed=${CONFIG.seed} ` +
      `instance=${INSTANCE_ID} APIs=openai-chat,openai-responses,anthropic`,
  );
});
