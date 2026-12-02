/**
 * loadgen.ts — open-loop, multi-class load generator.
 *
 * OPEN-LOOP IS THE WHOLE POINT. A fixed worker pool ("send N, wait, send N
 * more") cannot generate more load than the system can absorb, so overload
 * hides inside the generator instead of showing up in the numbers. That is
 * coordinated omission, and it is the most common way a benchmark like this
 * quietly lies in the vendor's favor. Arrivals are generated once as an
 * immutable Poisson trace, then scheduled against absolute offsets without
 * waiting for any request to complete.
 *
 * If the generator itself ever runs out of headroom it increments
 * `generator_saturated_total`. Any run where that counter is non-zero must be
 * discarded — the bottleneck was the measuring instrument.
 *
 * Two competing classes, because the scenario under test is contention:
 *   interactive — small prompts, latency-sensitive, priority high
 *   batch       — large prompts, large max_tokens, arrives as a step function
 *
 * Retries use exponential backoff with jitter, which is what turns provider
 * rejection into retry amplification.
 *
 * This file is the run itself, top to bottom. The pieces it calls live beside
 * it: loadgen-config-lib (the command line), run-state-lib (counters and
 * clocks), request-lib (one logical request and its retries), metrics-lib,
 * drain-lib and summary-lib.
 */

import { createServer } from "node:http";
import type { Server } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { BURST_PRIME_REQUEST_ID, BURST_SETUP_REQUEST_ID, observeBurstSetup, pairedClockSample,
  validateBurstReplayOptions } from "./burst-replay-lib.ts";
import { drainOutstanding } from "./drain-lib.ts";
import { loadgenConfig, parseArgs, providerPath, validateLoadgenConfig } from "./loadgen-config-lib.ts";
import { pushMetricsToRelay, renderMetrics } from "./metrics-lib.ts";
import { issue } from "./request-lib.ts";
import { createLoadRun, offsetMs, sleep } from "./run-state-lib.ts";
import { buildSummary } from "./summary-lib.ts";
import { buildTrace, traceHash, validateTrace } from "./trace-lib.ts";
import type { BurstSetupError, BurstSetupResult, ClockSample } from "../types/summary.ts";
import type { TraceEntry } from "../types/trace.ts";

// ── args ─────────────────────────────────────────────────────────────

const CONFIG = loadgenConfig(parseArgs(process.argv.slice(2)));
validateLoadgenConfig(CONFIG);

// ── immutable request trace ──────────────────────────────────────────

const loadedTrace: unknown = CONFIG.traceFile
  ? JSON.parse(readFileSync(CONFIG.traceFile, "utf8"))
  : buildTrace(CONFIG);
const TRACE = validateTrace(loadedTrace, CONFIG);
const TRACE_HASH = traceHash(TRACE);
const BURST_REPLAY_ENABLED = validateBurstReplayOptions(CONFIG, TRACE);
if (CONFIG.traceOut) {
  writeFileSync(CONFIG.traceOut, JSON.stringify({ ...TRACE, hash: TRACE_HASH }, null, 2));
}

// ── state ────────────────────────────────────────────────────────────

const run = createLoadRun(CONFIG, TRACE, providerPath(CONFIG));
let burstSetup: BurstSetupResult | BurstSetupError | null = null;
const clockSamples: ClockSample[] | null = BURST_REPLAY_ENABLED ? [pairedClockSample()] : null;
const clockSampleTimer = clockSamples
  ? setInterval(() => clockSamples.push(pairedClockSample()), 250)
  : null;
clockSampleTimer?.unref();

// ── immutable open-loop arrival replay ───────────────────────────────

const activeIssues = new Set<Promise<void>>();

function scheduleEntry(entry: TraceEntry): Promise<void> {
  return new Promise((resolve) => {
    const delay = Math.max(0, entry.arrivalMs - (performance.now() - run.startedAtMonotonic));
    setTimeout(() => {
      if (run.inFlight >= CONFIG.inFlightCeiling) {
        // Never block the arrival process: record the breach loudly instead.
        run.generatorSaturated += 1;
      } else {
        const pending = issue(run, entry);
        activeIssues.add(pending);
        pending.finally(() => activeIssues.delete(pending));
      }
      resolve();
    }, delay);
  });
}

// ── metrics endpoint ─────────────────────────────────────────────────

let server: Server | null = null;
if (CONFIG.metricsPort > 0) {
  const metricsServer = createServer((req, res) => {
    if (req.url === "/metrics") {
      const body = renderMetrics(run);
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });
  server = metricsServer;
  await new Promise<void>((resolve, reject) => {
    metricsServer.once("error", reject);
    metricsServer.listen(CONFIG.metricsPort, "0.0.0.0", resolve);
  });
}

let metricsPushTimer: NodeJS.Timeout | null = null;
if (CONFIG.metricsRelayUrl) {
  await pushMetricsToRelay(run);
  metricsPushTimer = setInterval(() => {
    void pushMetricsToRelay(run).catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
    });
  }, CONFIG.metricsPushIntervalMs);
  metricsPushTimer.unref();
}

// ── run ──────────────────────────────────────────────────────────────

console.log(
  `loadgen arm=${CONFIG.armLabel} interactiveTargets=${CONFIG.interactiveTargets.length} batchTargets=${CONFIG.batchTargets.length} ` +
    `interactive=${CONFIG.interactiveRps}rps batch=${CONFIG.batchRps}rps@+${CONFIG.batchStartMs}ms ` +
    `duration=${CONFIG.durationMs}ms`,
);

// Observe-only: the checkpoint reads admission state beside the fixed arrival
// replay and reports its verdict the moment setup request 1 has been sent.
const burstSetupCheckpoint = BURST_REPLAY_ENABLED ? (async (): Promise<BurstSetupResult | BurstSetupError> => {
  const batchAttempt = (requestId: string) => run.stats.batch.attemptSamples.find((row) => row.requestId === requestId);
  // validateBurstReplayOptions has already required a loopback URL here.
  const readinessUrl = CONFIG.burstSetupReadinessUrl ?? "";
  const readiness = (init: RequestInit) => fetch(readinessUrl, { redirect: "error", ...init });
  let result: BurstSetupResult | BurstSetupError;
  try {
    result = await observeBurstSetup({ offsetMs: () => offsetMs(run), sleep,
      getPrimeAttempt: () => batchAttempt(BURST_PRIME_REQUEST_ID),
      getSetupAttempt: () => batchAttempt(BURST_SETUP_REQUEST_ID),
      readReadiness: async (timeoutMs) => {
        const response = await readiness({ signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) throw new Error(`readiness HTTP ${response.status}`);
        return response.json();
      },
    });
  } catch (error) {
    result = { schemaVersion: 1, status: "missed", reasons: ["checkpoint_error"],
      error: error instanceof Error ? error.message : String(error), observations: [] };
  }
  const line = `burst setup readiness ${result.status} at +${Math.round(offsetMs(run))}ms` +
    (result.reasons.length ? `: ${result.reasons.join(", ")}` : "");
  if (result.status === "ready") console.log(line); else console.error(`${line}; trial is invalid, arrivals continue unchanged`);
  // Best effort: let the runner show the verdict now, not after the trace.
  await readiness({ method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: result.status, reasons: result.reasons }),
    signal: AbortSignal.timeout(1_000) }).catch(() => {});
  return result;
})() : null;

await Promise.all(TRACE.entries.map(scheduleEntry));
if (burstSetupCheckpoint) burstSetup = await burstSetupCheckpoint;

const drain = await drainOutstanding(run, activeIssues);

if (clockSampleTimer) clearInterval(clockSampleTimer);
if (clockSamples) clockSamples.push(pairedClockSample());
const summary = buildSummary(run, {
  drain,
  traceHash: TRACE_HASH,
  burstReplayEnabled: BURST_REPLAY_ENABLED,
  burstSetup,
  clockSamples,
});

if (CONFIG.out) {
  writeFileSync(CONFIG.out, JSON.stringify(summary, null, 2));
  console.log(`wrote ${CONFIG.out}`);
}
console.log(JSON.stringify(summary.classes, null, 2));
if (run.generatorSaturated > 0) {
  console.error(
    `\nWARNING: generator saturated ${run.generatorSaturated} times — DISCARD this run.`,
  );
}
if (metricsPushTimer) clearInterval(metricsPushTimer);
await pushMetricsToRelay(run);
if (server) {
  const metricsServer = server;
  metricsServer.closeAllConnections?.();
  metricsServer.closeIdleConnections?.();
  await new Promise<void>((resolve, reject) => {
    metricsServer.close((error) => (error ? reject(error) : resolve()));
  });
}
