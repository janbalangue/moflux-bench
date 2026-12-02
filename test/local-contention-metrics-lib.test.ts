import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { count, isFiniteNumber, median, observed, percentile, summarizeArmClasses } from "../demo/local-contention-metrics-lib.ts";
import type { LoadSummary } from "../types/summary.ts";
import type { VllmArmClass } from "../types/vllm.ts";
import type { ContentionArmClass } from "../types/local-contention.ts";
import { loadSummary } from "./contention-support.ts";

describe("the number helpers", () => {
  test("a percentile is the nearest rank over the finite values, to two decimals, or null when there are none", () => {
    assert.deepEqual([percentile([], 0.5), percentile([1], 0.5), percentile([3, 1, 2], 0.5), percentile([3, 1, 2], 0.95), percentile([3, 1, 2], 0), percentile([3, 1, 2], 1)],
      [null, 1, 2, 3, 1, 3]);
    // Text is not a number here, however numeric it looks, and neither is a missing value.
    assert.equal(percentile([1, null, "2", Number.NaN, Number.POSITIVE_INFINITY, 2.345, 9], 0.5), 2.35);
    assert.equal(percentile([1.005, 2.675], 1), 2.67);
    assert.equal(percentile([4, 2], 0.5), 2);
  });

  test("the median is the 50th percentile", () => {
    assert.deepEqual([median([]), median([5, 1, 3]), median([4, 2])], [null, 3, 2]);
  });

  test("a count is zero for anything that is not a positive finite number", () => {
    assert.deepEqual([undefined, null, 0, 3, -2, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "", "5", "abc", true].map(count), [0, 0, 0, 3, 0, 2.5, 0, 0, 0, 5, 0, 1]);
  });

  test("an observation keeps zero apart from missing", () => {
    assert.deepEqual([undefined, null, "", 0, 3, -2, "5", "abc", Number.NaN, Number.POSITIVE_INFINITY].map(observed), [null, null, null, 0, 3, -2, 5, null, null, null]);
  });

  test("isFiniteNumber is Number.isFinite", () => {
    assert.deepEqual([1, 0, -2.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null, undefined].map(isFiniteNumber), [true, true, true, false, false, false, false, false]);
  });
});

const INTERACTIVE = {
  logical: 20, attempts: 22, success: 18, successRate: 0.9, goodputRps: 0.2,
  ttftMs: { p50: 100, p95: 300 }, latencyMs: { p50: 900, p95: 1_200 },
  completionTokens: 576, promptTokens: 1_940, promptTokenReports: 18, totalTokens: 2_516,
  rejectedAdmissions: 2, rejectionReasons: { concurrency_limit: 2 }, rejectionConstraints: { admission_class_protection: 2 },
  rejectionDetails: [], budgetRejectionSnapshots: [], grantUnavailableRejections: 0, grantUnavailableSnapshots: [],
  deadlineAbandonments: 0, tornStreams: 0, serverErrors: 0, serverErrorCauses: {}, requestErrors: 0, requestErrorReasons: {},
  upstreamRejects: 0, exhausted: 0, drainTimeoutCensored: 0, drainTimeoutCensoredContention: 0,
  admissionClassResponses: { interactive: 22 },
  windows: {
    idle: { completed: 6, goodputRps: 0.24, sloGoodputRps: null, latencyP50Ms: 900, latencyP95Ms: 1_000, ttftP50Ms: 90, ttftP95Ms: 120 },
    borrow: { completed: 0, goodputRps: 0, sloGoodputRps: null, latencyP50Ms: null, latencyP95Ms: null, ttftP50Ms: null, ttftP95Ms: null },
    contention: { completed: 9, goodputRps: 0.3, sloGoodputRps: 0.04, latencyP50Ms: 1_100, latencyP95Ms: 2_000, ttftP50Ms: 400, ttftP95Ms: 300 },
    drainCompleted: 3,
  },
};

describe("summarizeArmClasses", () => {
  test("reads each class's counts, distributions, refusals and windows off a load summary", () => {
    const classes = summarizeArmClasses(loadSummary());
    assert.deepEqual(Object.keys(classes), ["interactive", "batch"]);
    assert.deepEqual(classes.interactive, INTERACTIVE);
    assert.deepEqual(Object.keys(classes.interactive), Object.keys(INTERACTIVE));
    const { batch } = classes;
    assert.deepEqual([batch.logical, batch.success, batch.successRate, batch.goodputRps, batch.totalTokens, batch.rejectedAdmissions], [12, 6, 0.5, 0.0667, 5_784, 5]);
    assert.deepEqual([batch.ttftMs, batch.latencyMs], [{ p50: 800, p95: 800 }, { p50: 6_000, p95: 6_000 }]);
    assert.deepEqual(batch.windows.borrow, { completed: 6, goodputRps: 0.2, sloGoodputRps: null, latencyP50Ms: 6_000, latencyP95Ms: 7_000, ttftP50Ms: 700, ttftP95Ms: 900 });
    // Only interactive work is held to the objective, so only its contention window carries SLO goodput.
    assert.equal(batch.windows.contention?.sloGoodputRps, null);
    assert.ok(Object.isFrozen(classes) && Object.isFrozen(batch) && Object.isFrozen(batch.windows) && Object.isFrozen(batch.windows.borrow) && Object.isFrozen(batch.ttftMs));
  });

  test("a window with no completions has no distribution, even if the summary supplied zeros", () => {
    const { windows } = summarizeArmClasses({ classes: { interactive: { windows: {
      idle: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
      borrow: { completed: 2, goodputRps: "0.5", p50Ms: "", p95Ms: null, ttftP50Ms: 5, ttftP95Ms: "x" },
    } } } }).interactive;
    assert.deepEqual(windows, {
      idle: { completed: 0, goodputRps: 0, sloGoodputRps: null, latencyP50Ms: null, latencyP95Ms: null, ttftP50Ms: null, ttftP95Ms: null },
      borrow: { completed: 2, goodputRps: 0.5, sloGoodputRps: null, latencyP50Ms: null, latencyP95Ms: null, ttftP50Ms: 5, ttftP95Ms: null },
      contention: null,
      drainCompleted: 0,
    });
  });

  test("SLO goodput counts the contention-window arrivals that met both limits, per second of the window", () => {
    // One arrival at 65 s, with a 300 ms TTFT and a 1.2 s latency, in a 25 s window.
    assert.equal(summarizeArmClasses(loadSummary()).interactive.windows.contention?.sloGoodputRps, 0.04);
    assert.equal(summarizeArmClasses(loadSummary({ ttftContention: 6_000 })).interactive.windows.contention?.sloGoodputRps, 0);
    const tighter = { interactiveSloTtftMaxMs: 250, interactiveSloLatencyMaxMs: 30_000 };
    assert.equal(summarizeArmClasses(loadSummary(), tighter).interactive.windows.contention?.sloGoodputRps, 0);
  });

  test("a summary from before arrivals were recorded places a request by its completion offset", () => {
    const { interactive } = summarizeArmClasses({ classes: { interactive: { success: 2, logical: 2, phaseSamples: [
      { offsetMs: 61_000, latencyMs: 500, ttftMs: 50 }, { offsetMs: 86_000, latencyMs: 500, ttftMs: 50 }, { arrivalMs: 62_000, offsetMs: 1, latencyMs: 40_000, ttftMs: 50 },
    ] } } });
    // No configuration either, so the run is the registered workload's 105 s.
    assert.deepEqual([interactive.successRate, interactive.goodputRps, interactive.latencyMs], [1, 0.019, { p50: 500, p95: 40_000 }]);
    assert.deepEqual(interactive.windows, { idle: null, borrow: null, contention: null, drainCompleted: 0 });
  });

  test("refusals made with no live grant are kept apart from refusals for lack of tokens", () => {
    const { interactive } = summarizeArmClasses(loadSummary({ interactive: {
      localRejectDetails: [
        { pool: "local-moflux", reason: "budget_limit", grantUnavailable: true, count: 2, requestedMin: 130, requestedMax: 140, availableMin: 0, availableMax: 0, budgetMin: 0, budgetMax: 0 },
        null,
        { count: "3" },
      ],
      localRejectSnapshots: [
        { requestId: "r1", requestClass: "interactive", attempt: 1, rejectedAtMs: 61_000, reason: "budget_limit", admissionRevision: 12, grant: { id: "g1" },
          detail: { maxConcurrent: 0, maxQueue: 0, tokenBudget: { budget: 0 } } },
        { requestId: "r2", requestClass: "interactive", attempt: 2, rejectedAtMs: 62_000, reason: "budget_limit",
          detail: { limitRevision: 14, constraint: "token_budget", inFlight: 3, maxConcurrent: 4, pending: 0, maxQueue: 0,
            tokenBudget: { budget: 4_000, inFlightTokens: 3_900, effectiveBudget: 4_000, available: 100, requested: 130 } } },
        { requestId: "r3", reason: "concurrency_limit", detail: { maxConcurrent: 4 } },
        null,
      ],
    } }));
    assert.deepEqual(interactive.rejectionDetails, [
      { pool: "local-moflux", reason: "budget_limit", grantUnavailable: true, count: 2, requestedMin: 130, requestedMax: 140, availableMin: 0, availableMax: 0, budgetMin: 0, budgetMax: 0 },
      { pool: null, reason: null, grantUnavailable: false, count: 0, requestedMin: null, requestedMax: null, availableMin: null, availableMax: null, budgetMin: null, budgetMax: null },
      { pool: null, reason: null, grantUnavailable: false, count: 3, requestedMin: null, requestedMax: null, availableMin: null, availableMax: null, budgetMin: null, budgetMax: null },
    ]);
    // A zero capacity envelope is a control-plane gap whatever reason Tyr reported with it.
    assert.equal(interactive.grantUnavailableRejections, 1);
    assert.deepEqual(interactive.grantUnavailableSnapshots, [
      { requestId: "r1", requestClass: "interactive", attempt: 1, rejectedAtMs: 61_000, reason: "budget_limit", admissionRevision: 12, grantId: "g1" },
    ]);
    assert.deepEqual(interactive.budgetRejectionSnapshots, [{
      requestId: "r2", requestClass: "interactive", attempt: 2, rejectedAtMs: 62_000, constraint: "token_budget", globalInFlight: 3, globalMaxConcurrent: 4, pending: 0, maxQueue: 0,
      tokenBudget: { budget: 4_000, inFlightTokens: 3_900, effectiveBudget: 4_000, available: 100, requested: 130 },
    }]);
    assert.ok(Object.isFrozen(interactive.rejectionDetails) && Object.isFrozen(interactive.budgetRejectionSnapshots[0].tokenBudget));
  });

  test("a snapshot without its own revision takes the one in Tyr's detail", () => {
    const { interactive } = summarizeArmClasses({ classes: { interactive: { localRejectSnapshots: [
      { requestId: "r1", detail: { maxConcurrent: 0, limitRevision: 14 } },
    ] } } });
    assert.deepEqual(interactive.grantUnavailableSnapshots, [
      { requestId: "r1", requestClass: null, attempt: null, rejectedAtMs: null, reason: null, admissionRevision: 14, grantId: null },
    ]);
  });

  test("errors, abandonments and censored requests are counted, the censored ones by where they arrived", () => {
    const { interactive } = summarizeArmClasses(loadSummary({ interactive: {
      serverError: 2,
      serverErrorSnapshots: [{ status: 503, body: JSON.stringify({ error: { type: "upstream_error", cause: { code: "ECONNRESET" } } }) }, { status: 500, body: "not json" }],
      requestError: 1, requestErrorReasons: { stream_error: 1 }, upstreamReject: 4, exhausted: 1, transportError: 3, borrowedDeadlineAbandoned: 2,
      drainTimeoutCensored: 3,
      drainTimeoutSnapshots: [{ arrivalMs: 61_000 }, { arrivalMs: 84_999 }, { arrivalMs: 85_000 }, { arrivalMs: 1_000 }, null, { arrivalMs: "x" }],
    } }));
    assert.deepEqual([interactive.serverErrors, interactive.requestErrors, interactive.upstreamRejects, interactive.exhausted, interactive.tornStreams, interactive.deadlineAbandonments],
      [2, 1, 4, 1, 3, 2]);
    assert.deepEqual(interactive.serverErrorCauses, { "upstream_error:ECONNRESET": 1, http_500: 1 });
    assert.deepEqual(interactive.requestErrorReasons, { stream_error: 1 });
    // The window is 60 s to 85 s: the arrival at exactly 85 s is outside it.
    assert.deepEqual([interactive.drainTimeoutCensored, interactive.drainTimeoutCensoredContention], [3, 2]);
  });

  test("a missing summary yields classes that completed nothing, with distributions that are missing and not zero", () => {
    const classes = summarizeArmClasses(null);
    assert.deepEqual(classes.interactive, classes.batch);
    const { interactive } = classes;
    assert.deepEqual([interactive.logical, interactive.success, interactive.successRate, interactive.goodputRps], [0, 0, null, 0]);
    assert.deepEqual([interactive.ttftMs, interactive.latencyMs], [{ p50: null, p95: null }, { p50: null, p95: null }]);
    assert.deepEqual(interactive.windows, { idle: null, borrow: null, contention: null, drainCompleted: 0 });
    assert.deepEqual([interactive.rejectionReasons, interactive.admissionClassResponses, interactive.rejectionDetails], [{}, {}, []]);
  });

  test("a run of no length has no goodput", () => {
    const { interactive } = summarizeArmClasses({ config: { durationMs: 0, interactiveResumeDurationMs: 0 }, classes: { interactive: { success: 2, logical: 0 } } });
    assert.deepEqual([interactive.success, interactive.successRate, interactive.goodputRps], [2, null, null]);
  });

  test("its result is what the proofs of both contention benchmarks read, and it takes the load generator's summary as written", () => {
    const { interactive } = summarizeArmClasses(loadSummary());
    const local: ContentionArmClass = interactive;
    const vllm: VllmArmClass = interactive;
    assert.equal(local.success, vllm.success);
    const takesLoadSummary: (summary: LoadSummary) => unknown = summarizeArmClasses;
    assert.equal(takesLoadSummary, summarizeArmClasses);
  });
});
