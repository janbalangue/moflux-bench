import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MAX_REQUEST_ERROR_BODY_CHARS,
  MAX_REQUEST_ERROR_SNAPSHOTS,
  REQUEST_CLASSES,
  boundedErrorBody,
  createClassStats,
  createLoadRun,
  markAttempt,
  markResponseHeaders,
  markSuccess,
  offsetMs,
  pruneWindows,
  record,
  recordRequestError,
  sleep,
} from "../load/run-state-lib.ts";
import { configFrom, entry, runFrom } from "./support.ts";

describe("createClassStats", () => {
  test("starts every counter at zero and every first-seen time at null", () => {
    const stats = createClassStats();
    for (const key of ["logical", "attempts", "success", "localReject", "upstreamReject", "borrowedDeadlineAbandoned",
      "serverError", "requestError", "transportError", "exhausted", "drainTimeoutCensored", "outputTokens",
      "inputTokens", "inputTokensReported"] as const) {
      assert.equal(stats[key], 0, key);
    }
    for (const key of ["firstAttemptAtMs", "lastAttemptAtMs", "lastLocalRejectAtMs", "firstResponseHeadersAtMs",
      "firstSuccessAtMs"] as const) {
      assert.equal(stats[key], null, key);
    }
    assert.deepEqual(stats.retryHints, { received: 0, applied: 0, blindSleepMs: 0, hintedSleepMs: 0 });
    assert.deepEqual(stats.localRejectDetails, {});
    assert.deepEqual(stats.phaseSamples, []);
  });

  test("gives each class its own collections", () => {
    const a = createClassStats();
    const b = createClassStats();
    a.phaseSamples.push({ t: 1, offsetMs: 1, arrivalMs: 1, responseHeadersAtMs: 1, completedAtMs: 1, latencyMs: 1, ttftMs: 1 });
    a.localRejectReasons.timeout = 1;
    assert.deepEqual(b.phaseSamples, []);
    assert.deepEqual(b.localRejectReasons, {});
  });
});

describe("createLoadRun", () => {
  test("starts both clocks and holds stats for both classes", () => {
    const beforeWall = Date.now();
    const beforeMonotonic = performance.now();
    const run = runFrom();
    assert.deepEqual(Object.keys(run.stats), ["interactive", "batch"]);
    assert.deepEqual(REQUEST_CLASSES, ["interactive", "batch"]);
    assert.ok(run.startedAt >= beforeWall && run.startedAt <= Date.now());
    assert.ok(run.startedAtMonotonic >= beforeMonotonic && run.startedAtMonotonic <= performance.now());
    assert.equal(run.inFlight, 0);
    assert.equal(run.generatorSaturated, 0);
    assert.equal(run.metricsRelayPushFailures, 0);
    assert.equal(run.liveRequests.size, 0);
    assert.equal(run.runAbort.signal.aborted, false);
    assert.equal(run.providerPath, "/v1/chat/completions");
    assert.notEqual(run.stats.interactive, run.stats.batch);
  });

  test("keeps the configuration, trace and provider path it was given", () => {
    const config = configFrom("--provider-api=anthropic");
    const run = runFrom("--provider-api=anthropic");
    assert.equal(run.config.providerApi, config.providerApi);
    assert.equal(run.providerPath, "/v1/messages");
    assert.equal(run.trace.planned.total, run.trace.entries.length);
    const other = createLoadRun(config, run.trace, "/custom");
    assert.equal(other.providerPath, "/custom");
    assert.equal(other.trace, run.trace);
  });
});

describe("boundedErrorBody", () => {
  const config = configFrom("--provider-api-key=sk-provider", "--interactive-identity-token=tok-interactive",
    "--batch-identity-token=tok-batch");

  test("redacts the configured credentials and bearer tokens", () => {
    assert.equal(
      boundedErrorBody(config, "key sk-provider tokens tok-interactive tok-batch and Bearer other.token"),
      "key [REDACTED] tokens [REDACTED] [REDACTED] and Bearer [REDACTED]",
    );
  });

  test("serializes a body that is not a string, and null for a missing one", () => {
    assert.equal(boundedErrorBody(config, { type: "overloaded", message: "busy" }), '{"type":"overloaded","message":"busy"}');
    assert.equal(boundedErrorBody(config, undefined), "null");
    assert.equal(boundedErrorBody(config, null), "null");
  });

  test("cuts the body to the retained length", () => {
    assert.equal(MAX_REQUEST_ERROR_BODY_CHARS, 2048);
    assert.equal(boundedErrorBody(config, "x".repeat(3000)).length, 2048);
  });
});

describe("recordRequestError", () => {
  test("counts by reason and keeps a redacted snapshot", () => {
    const run = runFrom("--provider-api-key=sk-provider");
    const s = run.stats.interactive;
    recordRequestError(run, s, {
      entry: entry("interactive-4"), requestClass: "interactive", attempt: 1, status: 400, reason: "http_400", body: "bad sk-provider",
    });
    assert.equal(s.requestError, 1);
    assert.deepEqual(s.requestErrorReasons, { http_400: 1 });
    assert.deepEqual(s.requestErrorSnapshots, [
      { requestId: "interactive-4", requestClass: "interactive", attempt: 2, status: 400, reason: "http_400", body: "bad [REDACTED]" },
    ]);
  });

  test("keeps counting after the snapshot cap", () => {
    const run = runFrom();
    const s = run.stats.batch;
    for (let index = 0; index < MAX_REQUEST_ERROR_SNAPSHOTS + 5; index += 1) {
      recordRequestError(run, s, {
        entry: entry(`batch-${index}`, "batch"), requestClass: "batch", attempt: 0, status: 200, reason: "stream_error", body: { index },
      });
    }
    assert.equal(s.requestError, 25);
    assert.deepEqual(s.requestErrorReasons, { stream_error: 25 });
    assert.equal(s.requestErrorSnapshots.length, 20);
    assert.equal(s.requestErrorSnapshots[19].body, '{"index":19}');
  });
});

describe("sleep", () => {
  test("resolves after the delay", async () => {
    const started = performance.now();
    await sleep(30);
    assert.ok(performance.now() - started >= 25);
  });

  test("resolves at once when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = performance.now();
    await sleep(5_000, controller.signal);
    assert.ok(performance.now() - started < 1_000);
  });

  test("resolves as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const started = performance.now();
    const pending = sleep(5_000, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await pending;
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 15 && elapsed < 1_000, `${elapsed}ms`);
  });
});

describe("run clocks and marks", () => {
  test("offsetMs counts from the run's monotonic start", async () => {
    const run = runFrom();
    const first = offsetMs(run);
    await sleep(10);
    assert.ok(first >= 0);
    assert.ok(offsetMs(run) > first);
  });

  test("the first attempt, headers and success are kept; the last attempt moves", async () => {
    const run = runFrom();
    const s = run.stats.interactive;
    markAttempt(run, "interactive");
    const firstAttempt = s.firstAttemptAtMs;
    assert.ok(firstAttempt !== null && firstAttempt >= 0);
    assert.equal(s.lastAttemptAtMs, firstAttempt);
    markResponseHeaders(run, "interactive");
    markSuccess(run, "interactive");
    const firstHeaders = s.firstResponseHeadersAtMs;
    const firstSuccess = s.firstSuccessAtMs;
    assert.ok(firstHeaders !== null && firstSuccess !== null);
    await sleep(15);
    markAttempt(run, "interactive");
    markResponseHeaders(run, "interactive");
    markSuccess(run, "interactive");
    assert.equal(s.firstAttemptAtMs, firstAttempt);
    assert.ok(s.lastAttemptAtMs !== null && s.lastAttemptAtMs > firstAttempt);
    assert.equal(s.firstResponseHeadersAtMs, firstHeaders);
    assert.equal(s.firstSuccessAtMs, firstSuccess);
    assert.equal(run.stats.batch.firstAttemptAtMs, null, "the other class is untouched");
  });
});

describe("record", () => {
  test("adds one sample to both the rolling window and the whole-run record", () => {
    const run = runFrom();
    record(run, "batch", 412.3456, 80.5, 20.25, run.startedAtMonotonic + 30.04);
    const s = run.stats.batch;
    assert.equal(s.samples.length, 1);
    assert.equal(s.phaseSamples[0], s.samples[0]);
    const sample = s.phaseSamples[0];
    assert.deepEqual(Object.keys(sample), ["t", "offsetMs", "arrivalMs", "responseHeadersAtMs", "completedAtMs", "latencyMs", "ttftMs"]);
    assert.equal(sample.arrivalMs, 412.3);
    assert.equal(sample.responseHeadersAtMs, 30);
    assert.equal(sample.latencyMs, 80.5);
    assert.equal(sample.ttftMs, 20.25);
    assert.equal(sample.offsetMs, sample.completedAtMs);
    assert.ok(Math.abs(sample.t - Date.now()) < 1_000);
  });

  test("keeps a missing arrival or header time as null", () => {
    const run = runFrom();
    record(run, "interactive", Number.NaN, 1, 1, null);
    assert.equal(run.stats.interactive.phaseSamples[0].arrivalMs, null);
    assert.equal(run.stats.interactive.phaseSamples[0].responseHeadersAtMs, null);
  });
});

describe("pruneWindows", () => {
  test("drops rolling samples older than the window and never the whole-run record", () => {
    const run = runFrom("--window-ms=200");
    const now = Date.now();
    for (const [cls, ages] of [["interactive", [900, 500, 150, 10]], ["batch", [50]]] as const) {
      for (const age of ages) {
        const sample = { t: now - age, offsetMs: 0, arrivalMs: 0, responseHeadersAtMs: 0, completedAtMs: 0, latencyMs: age, ttftMs: age };
        run.stats[cls].samples.push(sample);
        run.stats[cls].phaseSamples.push(sample);
      }
    }
    pruneWindows(run, now);
    assert.deepEqual(run.stats.interactive.samples.map((sample) => sample.latencyMs), [150, 10]);
    assert.equal(run.stats.interactive.phaseSamples.length, 4);
    assert.equal(run.stats.batch.samples.length, 1);
    pruneWindows(run, now + 1_000);
    assert.equal(run.stats.interactive.samples.length, 0);
    assert.equal(run.stats.batch.samples.length, 0);
    assert.equal(run.stats.batch.phaseSamples.length, 1);
  });

  test("uses the current time by default", () => {
    const run = runFrom("--window-ms=200");
    const old = { t: Date.now() - 5_000, offsetMs: 0, arrivalMs: 0, responseHeadersAtMs: 0, completedAtMs: 0, latencyMs: 1, ttftMs: 1 };
    run.stats.interactive.samples.push(old);
    pruneWindows(run);
    assert.equal(run.stats.interactive.samples.length, 0);
  });
});
