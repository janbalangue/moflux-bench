import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { providerPath } from "../load/loadgen-config-lib.ts";
import { createLoadRun, record } from "../load/run-state-lib.ts";
import { bindingConstraint, buildSummary, classSummary, percentile, phaseWindows, roundOrNull, sizeSummary } from "../load/summary-lib.ts";
import type { SummaryInputs } from "../load/summary-lib.ts";
import { buildTrace } from "../load/trace-lib.ts";
import type { PhaseSample } from "../types/summary.ts";
import { configFrom, entry, runFrom } from "./support.ts";

const COMPLETE: SummaryInputs = {
  drain: { startedAt: Date.now(), outcome: "complete", cause: null, censoredRequests: [] },
  traceHash: "hash-of-the-trace",
  burstReplayEnabled: false,
  burstSetup: null,
  clockSamples: null,
};

/** A completion that arrived at `arrivalMs`. */
function sample(arrivalMs: number | null, latencyMs: number, ttftMs: number, completedAtMs = (arrivalMs ?? 0) + latencyMs): PhaseSample {
  return { t: 0, offsetMs: completedAtMs, arrivalMs, responseHeadersAtMs: null, completedAtMs, latencyMs, ttftMs };
}

describe("percentile", () => {
  test("is the nearest-rank value of the finite inputs", () => {
    const values = [9, 1, 5, 3, 7, 10, 2, 8, 4, 6];
    assert.equal(percentile(values, 0.5), 6);
    assert.equal(percentile(values, 0.95), 10);
    assert.equal(percentile(values, 0.99), 10);
    assert.equal(percentile(values, 0), 1);
    assert.equal(percentile([42], 0.95), 42);
    assert.equal(percentile([3, Number.NaN, 1, Number.POSITIVE_INFINITY], 0.5), 3);
    assert.deepEqual(values, [9, 1, 5, 3, 7, 10, 2, 8, 4, 6], "the input is not reordered");
  });

  test("is null, not zero, when there is nothing to take one of", () => {
    assert.equal(percentile([], 0.95), null);
    assert.equal(percentile([Number.NaN], 0.5), null);
  });
});

describe("roundOrNull", () => {
  test("rounds a number and keeps a missing one missing", () => {
    assert.equal(roundOrNull(1.26), 1.3);
    assert.equal(roundOrNull(1.2346, 3), 1.235);
    assert.equal(roundOrNull(0), 0);
    assert.equal(roundOrNull(null), null);
    assert.equal(roundOrNull(Number.NaN), null);
  });
});

describe("sizeSummary", () => {
  test("describes the sizes one class actually drew", () => {
    const entries = [400, 100, 300, 200].map((inputChars, index) => entry(`interactive-${index}`, "interactive", { inputChars }));
    entries.push(entry("batch-1", "batch", { inputChars: 9000 }), entry("interactive-unsized"));
    assert.deepEqual(sizeSummary({ entries }, "interactive"), { n: 4, min: 100, p50: 200, p95: 400, max: 400, spread: 4 });
    assert.deepEqual(sizeSummary({ entries }, "batch"), { n: 1, min: 9000, p50: 9000, p95: 9000, max: 9000, spread: 1 });
  });

  test("is null for a class without per-request sizes", () => {
    assert.equal(sizeSummary({ entries: [entry("interactive-1")] }, "interactive"), null);
    assert.equal(sizeSummary({ entries: [] }, "batch"), null);
  });
});

describe("bindingConstraint", () => {
  test("splits live refusals into token and concurrency pressure", () => {
    assert.deepEqual(
      bindingConstraint({
        localRejectReasons: { budget_limit: 5, concurrency_limit: 2, queue_limit: 1, timeout: 3 },
        localRejectGrantUnavailable: { budget_limit: 1 },
      }),
      { budgetLimited: 4, concurrencyLimited: 3, grantUnavailable: 1, tokenBoundShare: 0.5714, exercisedTokenAwareness: true },
    );
  });

  test("reports no share when nothing was refused by a live limit", () => {
    assert.deepEqual(
      bindingConstraint({ localRejectReasons: { budget_limit: 2 }, localRejectGrantUnavailable: { budget_limit: 2 } }),
      { budgetLimited: 0, concurrencyLimited: 0, grantUnavailable: 2, tokenBoundShare: null, exercisedTokenAwareness: false },
    );
    assert.equal(bindingConstraint({ localRejectReasons: {}, localRejectGrantUnavailable: {} }).tokenBoundShare, null);
    assert.equal(
      bindingConstraint({ localRejectReasons: { concurrency_limit: 3 }, localRejectGrantUnavailable: {} }).tokenBoundShare,
      0,
    );
  });
});

describe("phaseWindows", () => {
  const config = { batchStartMs: 400, durationMs: 1000, interactiveResumeRps: 0, interactiveResumeStartMs: 0 };
  const phaseSamples = [sample(100, 10, 5), sample(300, 20, 6), sample(500, 30, 7), sample(900, 140, 8)];

  test("buckets completions by trace arrival around the batch start", () => {
    assert.deepEqual(phaseWindows(config, { phaseSamples }), {
      boundaryMs: 400,
      endMs: 1000,
      idle: { completed: 2, goodputRps: 5, p50Ms: 20, p95Ms: 20, ttftP50Ms: 6, ttftP95Ms: 6 },
      contended: { completed: 2, goodputRps: 3.333, p50Ms: 140, p95Ms: 140, ttftP50Ms: 8, ttftP95Ms: 8 },
      drainCompleted: 1,
    });
  });

  test("a second interactive window splits the contended span, in a fixed key order", () => {
    const windows = phaseWindows({ ...config, interactiveResumeRps: 4, interactiveResumeStartMs: 700 }, { phaseSamples });
    assert.ok(windows);
    assert.deepEqual(Object.keys(windows), ["boundaryMs", "endMs", "idle", "contended", "resumeMs", "borrow", "contention", "drainCompleted"]);
    assert.equal(windows.resumeMs, 700);
    assert.deepEqual(windows.borrow, { completed: 1, goodputRps: 3.333, p50Ms: 30, p95Ms: 30, ttftP50Ms: 7, ttftP95Ms: 7 });
    assert.deepEqual(windows.contention, { completed: 1, goodputRps: 3.333, p50Ms: 140, p95Ms: 140, ttftP50Ms: 8, ttftP95Ms: 8 });
    assert.equal(windows.contended.completed, 2, "the contended window still spans both");
  });

  test("a resume window outside the contended span is ignored", () => {
    for (const interactiveResumeStartMs of [400, 1000, 200]) {
      const windows = phaseWindows({ ...config, interactiveResumeRps: 4, interactiveResumeStartMs }, { phaseSamples });
      assert.ok(windows);
      assert.equal(Object.hasOwn(windows, "resumeMs"), false, String(interactiveResumeStartMs));
    }
  });

  test("an empty window has counts and no percentiles", () => {
    const windows = phaseWindows(config, { phaseSamples: [sample(100, 10, 5)] });
    assert.ok(windows);
    assert.deepEqual(windows.contended, { completed: 0, goodputRps: 0, p50Ms: null, p95Ms: null, ttftP50Ms: null, ttftP95Ms: null });
    assert.equal(windows.drainCompleted, 0);
  });

  test("a sample without an arrival falls in the idle window", () => {
    const windows = phaseWindows(config, { phaseSamples: [sample(null, 10, 5, 950)] });
    assert.ok(windows);
    assert.equal(windows.idle.completed, 1);
  });

  test("is null unless batch starts strictly inside the run", () => {
    for (const batchStartMs of [0, -5, 1000, 2000, Number.NaN]) {
      assert.equal(phaseWindows({ ...config, batchStartMs }, { phaseSamples }), null, String(batchStartMs));
    }
  });
});

describe("classSummary", () => {
  test("writes its fields in the order earlier releases wrote them", () => {
    const keys = Object.keys(classSummary(runFrom(), "interactive"));
    assert.deepEqual(keys, [
      "logical", "attempts", "success", "successRate", "retryAmplification", "localReject", "localRejectReasons",
      "localRejectPools", "localRejectConstraints", "localRejectDetails", "localRejectGrantUnavailable",
      "localRejectSnapshots", "admissionClassResponses", "upstreamReject", "borrowedDeadlineAbandoned",
      "borrowedDeadlineSnapshots", "serverError", "serverErrorSnapshots", "requestError", "requestErrorReasons",
      "requestErrorSnapshots", "transportError", "exhausted", "drainTimeoutCensored", "drainTimeoutSnapshots",
      "requestSizes", "bindingConstraint", "firstAttemptAtMs", "lastAttemptAtMs", "lastLocalRejectAtMs",
      "firstResponseHeadersAtMs", "firstSuccessAtMs", "responseHeadersGapMs", "firstSuccessGapMs", "windows",
      "retryHints", "outputTokens", "inputTokens", "inputTokensReported", "latencyMs", "ttftMs",
    ]);
    const withSamples = Object.keys(classSummary(runFrom("--emit-phase-samples", "--backend-availability"), "interactive"));
    assert.deepEqual(withSamples.slice(withSamples.indexOf("windows"), withSamples.indexOf("retryHints") + 1),
      ["windows", "phaseSamples", "attemptSamples", "retryHints"]);
  });

  test("a class that did nothing reports zero rates and missing distributions", () => {
    const summary = classSummary(runFrom(), "batch");
    assert.equal(summary.successRate, 0);
    assert.equal(summary.retryAmplification, 0);
    assert.deepEqual(summary.latencyMs, { p50: null, p95: null, p99: null });
    assert.deepEqual(summary.ttftMs, { p50: null, p95: null, p99: null });
    assert.equal(summary.responseHeadersGapMs, null);
    assert.equal(summary.firstSuccessGapMs, null);
    assert.equal(summary.requestSizes, null);
    assert.deepEqual(summary.retryHints, { received: 0, applied: 0, blindSleepMs: 0, hintedSleepMs: 0, totalSleepMs: 0 });
  });

  test("derives rates, gaps, rounded totals and whole-run percentiles from the stats", () => {
    const run = runFrom("--size-distribution=lognormal");
    const s = run.stats.interactive;
    Object.assign(s, { logical: 3, attempts: 8, success: 2, outputTokens: 12.6, inputTokens: 99.4, inputTokensReported: 2,
      firstAttemptAtMs: 10.2, firstResponseHeadersAtMs: 35.25, firstSuccessAtMs: 80.9 });
    s.retryHints = { received: 4, applied: 3, blindSleepMs: 10.4, hintedSleepMs: 20.4 };
    s.localRejectDetails["sim/budget_limit"] = { pool: "sim", reason: "budget_limit", grantUnavailable: false, count: 2,
      requestedMin: 1, requestedMax: 2, availableMin: 0, availableMax: 0, budgetMin: 5, budgetMax: 5 };
    for (const latencyMs of [100.04, 300.06, 200.05]) record(run, "interactive", 10, latencyMs, latencyMs / 2, null);
    s.samples.length = 0;
    const summary = classSummary(run, "interactive");
    assert.equal(summary.successRate, 0.6667);
    assert.equal(summary.retryAmplification, 2.667);
    assert.equal(summary.outputTokens, 13);
    assert.equal(summary.inputTokens, 99);
    assert.equal(summary.inputTokensReported, 2);
    assert.equal(summary.responseHeadersGapMs, 25.1);
    assert.equal(summary.firstSuccessGapMs, 70.7);
    assert.deepEqual(summary.retryHints, { received: 4, applied: 3, blindSleepMs: 10, hintedSleepMs: 20, totalSleepMs: 31 });
    assert.deepEqual(summary.latencyMs, { p50: 200.1, p95: 300.1, p99: 300.1 }, "taken from phaseSamples, not the pruned window");
    assert.deepEqual(summary.ttftMs, { p50: 100, p95: 150, p99: 150 });
    assert.deepEqual(summary.localRejectDetails, [s.localRejectDetails["sim/budget_limit"]]);
    assert.ok(summary.requestSizes && summary.requestSizes.n > 0);
    assert.equal(summary.localRejectSnapshots, s.localRejectSnapshots);
  });
});

describe("buildSummary", () => {
  test("echoes the configuration exactly as the JavaScript load generator did", () => {
    // Recorded from load/loadgen.mjs at v0.54.0 with these five flags.
    const config = configFrom("--metrics-port=0", "--interactive-rps=0", "--batch-rps=0", "--duration-ms=10", "--out=summary.json");
    const run = createLoadRun(config, buildTrace(config), providerPath(config));
    const summary = buildSummary(run, COMPLETE);
    assert.equal(
      JSON.stringify(summary.config),
      '{"targets":["http://127.0.0.1:8100"],"interactiveTargets":["http://127.0.0.1:8100"],"batchTargets":["http://127.0.0.1:8100"],' +
        '"metricsPort":0,"metricsRelayUrl":"","metricsPushIntervalMs":1000,"metricsRelayRequired":false,"armLabel":"unknown",' +
        '"providerApi":"openai","durationMs":10,"seed":1,"interactiveModel":"sim-model-interactive","batchModel":"sim-model-batch",' +
        '"interactiveRps":0,"interactiveInputChars":1200,"sizeDistribution":"uniform","interactiveSizeSigma":0.75,"batchSizeSigma":0,' +
        '"interactiveMaxTokens":400,"interactiveStartMs":0,"interactiveDurationMs":10,"interactiveResumeStartMs":0,' +
        '"interactiveResumeDurationMs":0,"interactiveResumeRps":0,"batchStartMs":20000,"batchDurationMs":25000,"batchRps":0,' +
        '"batchInputChars":40000,"batchMaxTokens":4000,"maxAttempts":4,"backoffBaseMs":250,"honorRetryHints":true,' +
        '"inFlightCeiling":3000,"drainIdleMs":20000,"drainMaxMs":180000,"drainTimeoutMode":"fail","windowMs":30000,' +
        '"temperature":null,"interactivePriority":null,"batchPriority":null,"forceOutputLength":false,"fixedOutputMinTokens":true,' +
        '"emitPhaseSamples":false,"backendAvailability":false,"traceFile":"","traceOut":"","out":"requested",' +
        '"interactiveIdentityToken":"","batchIdentityToken":"","providerCredentialConfigured":false}',
    );
    assert.deepEqual(Object.keys(summary), [
      "arm", "seed", "percentileScope", "drain", "config", "generatorSaturated", "startedAt", "startedAtEpochMs",
      "wallClockMs", "trace", "classes",
    ]);
    assert.deepEqual(Object.keys(summary.classes), ["interactive", "batch"]);
  });

  test("never writes a credential or a local path", () => {
    const run = runFrom("--provider-api-key=sk-secret-key", "--interactive-identity-token=tok-secret-i",
      "--batch-identity-token=tok-secret-b", "--trace-file=/home/someone/trace.json", "--trace-out=/home/someone/out-trace.json",
      "--out=/home/someone/summary.json");
    const summary = buildSummary(run, COMPLETE);
    const text = JSON.stringify(summary);
    for (const secret of ["sk-secret-key", "tok-secret-i", "tok-secret-b", "/home/someone"]) assert.equal(text.includes(secret), false, secret);
    assert.equal(Object.hasOwn(summary.config, "providerApiKey"), false);
    assert.equal(summary.config.providerCredentialConfigured, true);
    assert.equal(summary.config.interactiveIdentityToken, "provided");
    assert.equal(summary.config.batchIdentityToken, "provided");
    assert.equal(summary.config.traceFile, "provided");
    assert.equal(summary.config.traceOut, "requested");
    assert.equal(summary.config.out, "requested");
    assert.equal(summary.trace.source, "provided");
  });

  test("reports the run's identity, trace and drain", () => {
    const run = runFrom("--arm-label=arm-a", "--seed=11", "--drain-idle-ms=300", "--drain-max-ms=700", "--drain-timeout-mode=censor");
    run.generatorSaturated = 2;
    run.stats.interactive.drainTimeoutCensored = 1;
    const censored = { requestId: "interactive-10", class: "interactive" as const, arrivalMs: 705, attempt: 1, maxAttempts: 4,
      phase: "streaming", lastStatus: 200, inputChars: 300, maxTokens: 40, outputTokensObserved: 2, ageMs: 900 };
    const summary = buildSummary(run, {
      ...COMPLETE,
      drain: { startedAt: Date.now() - 50, outcome: "censored", cause: "hard_max", censoredRequests: [censored] },
    });
    assert.equal(summary.arm, "arm-a");
    assert.equal(summary.seed, 11);
    assert.equal(summary.percentileScope, "run");
    assert.equal(summary.generatorSaturated, 2);
    assert.equal(summary.startedAtEpochMs, run.startedAt);
    assert.equal(summary.startedAt, new Date(run.startedAt).toISOString());
    assert.ok(summary.wallClockMs >= 0);
    assert.deepEqual(summary.trace, { version: 1, hash: "hash-of-the-trace", planned: run.trace.planned, source: "generated" });
    assert.ok(summary.drain.elapsedMs >= 50);
    assert.deepEqual({ ...summary.drain, elapsedMs: 0 }, {
      elapsedMs: 0, idleMs: 300, maxMs: 700, timeoutMode: "censor", outcome: "censored", cause: "hard_max",
      censoredTotal: 1, censoredByClass: { interactive: 1, batch: 0 }, censoredRequests: [censored],
    });
  });

  test("adds the backend clock error and burst evidence only when asked", () => {
    const plain = buildSummary(runFrom(), COMPLETE);
    for (const key of ["backendClockErrorMs", "burstSetup", "clockSamples"]) assert.equal(Object.hasOwn(plain, key), false, key);
    assert.equal(Object.hasOwn(plain.config, "burstSetupReadinessUrl"), false);

    const availability = buildSummary(runFrom("--backend-availability"), COMPLETE);
    assert.ok(typeof availability.backendClockErrorMs === "number" && Math.abs(availability.backendClockErrorMs) < 1_000);
    assert.deepEqual(Object.keys(availability).slice(6, 10), ["startedAt", "startedAtEpochMs", "backendClockErrorMs", "wallClockMs"]);

    const clockSamples = [{ epochMs: 1, monotonicMs: 2, readSpanMs: 0 }];
    const burstSetup = { schemaVersion: 1 as const, status: "missed" as const, reasons: ["checkpoint_error"], error: "boom", observations: [] };
    const burst = buildSummary(
      runFrom("--backend-availability", "--burst-recovery-protocol=burst-recovery-v4", "--burst-setup-readiness-url=http://127.0.0.1:8123/ready"),
      { ...COMPLETE, burstReplayEnabled: true, burstSetup, clockSamples },
    );
    assert.equal(burst.burstSetup, burstSetup);
    assert.equal(burst.clockSamples, clockSamples);
    assert.equal(burst.config.burstSetupReadinessUrl, "provided");
    assert.equal(burst.config.burstRecoveryProtocol, "burst-recovery-v4");
    assert.deepEqual(Object.keys(burst).slice(8, 12), ["backendClockErrorMs", "burstSetup", "clockSamples", "wallClockMs"]);
  });
});
