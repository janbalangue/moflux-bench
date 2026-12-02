/**
 * Part of demo/verify-local-contention.ts: percentiles, the per-class summary of a load
 * generator's report, and the rule that a distribution with no observations is missing, not zero.
 */
import assert from "node:assert/strict";

import { summarizeServerErrorCauses, zeroCapacityEnvelope } from "../load/rejection-lib.ts";
import { percentile, summarizeArmClasses } from "./local-contention-metrics-lib.ts";
import { aggregateArmClass, compareLocalContention } from "./local-contention-sweep-proof-lib.ts";
import type { ContentionLoadClass, ContentionLoadSummary, ContentionLoadWindows } from "../types/local-contention.ts";

/** One class of a fixture summary. Its windows are always there, so a check can replace one. */
type FixtureClass = ContentionLoadClass & { windows: ContentionLoadWindows };

/** A load summary as the fixture builds it: both classes are there for a check to change. */
export type LoadgenFixture = ContentionLoadSummary & { classes: { interactive: FixtureClass; batch: FixtureClass } };

/** What the proofs are handed: the summary of a control arm whose contention request never finished. */
export type MetricChecks = ReturnType<typeof checkMetricSummaries>;

export function loadgenFixture({ ttftContention, goodputContention, borrowCompleted, batchSuccess = 6 }: {
  ttftContention: number;
  goodputContention: number;
  borrowCompleted: number;
  batchSuccess?: number;
}): LoadgenFixture {
  const phaseSamples = [
    { offsetMs: 1_500, arrivalMs: 1_000, completedAtMs: 1_500, latencyMs: 900, ttftMs: 100 },
    { offsetMs: 70_000, arrivalMs: 65_000, completedAtMs: 70_000, latencyMs: 1_200, ttftMs: ttftContention },
  ];
  return {
    workload: { durationMs: 90_000 },
    config: {
      durationMs: 90_000,
      interactiveResumeStartMs: 60_000,
      interactiveResumeDurationMs: 25_000,
    },
    classes: {
      interactive: {
        logical: 20,
        attempts: 22,
        success: 18,
        outputTokens: 576,
        inputTokens: 1_940,
        localReject: 2,
        localRejectReasons: { concurrency_limit: 2 },
        localRejectConstraints: { admission_class_protection: 2 },
        borrowedDeadlineAbandoned: 0,
        transportError: 0,
        serverError: 0,
        upstreamReject: 0,
        exhausted: 0,
        admissionClassResponses: { interactive: 22 },
        phaseSamples,
        windows: {
          idle: { completed: 6, goodputRps: 0.24, p50Ms: 900, p95Ms: 1_000, ttftP50Ms: 90, ttftP95Ms: 120 },
          borrow: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          contention: {
            completed: 9,
            goodputRps: goodputContention,
            p50Ms: 1_100,
            p95Ms: 2_000,
            ttftP50Ms: 400,
            ttftP95Ms: ttftContention,
          },
          drainCompleted: 3,
        },
      },
      batch: {
        logical: 12,
        attempts: 15,
        success: batchSuccess,
        outputTokens: 384,
        inputTokens: 5_400,
        localReject: 5,
        localRejectReasons: { concurrency_limit: 5 },
        localRejectConstraints: { admission_class_protection: 5 },
        borrowedDeadlineAbandoned: 0,
        transportError: 0,
        serverError: 0,
        upstreamReject: 0,
        exhausted: 0,
        admissionClassResponses: { batch: 15 },
        phaseSamples: [{ offsetMs: 36_000, arrivalMs: 30_000, completedAtMs: 36_000, latencyMs: 6_000, ttftMs: 800 }],
        windows: {
          idle: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          borrow: { completed: borrowCompleted, goodputRps: 0.2, p50Ms: 6_000, p95Ms: 7_000, ttftP50Ms: 700, ttftP95Ms: 900 },
          contention: { completed: 2, goodputRps: 0.07, p50Ms: 8_000, p95Ms: 9_000, ttftP50Ms: 1_200, ttftP95Ms: 1_500 },
          drainCompleted: 1,
        },
      },
    },
  };
}

export function checkMetricSummaries() {
  // ---------------------------------------------------------------------------
  // Metric aggregation
  // ---------------------------------------------------------------------------

  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([5, 1, 3], 0.5), 3);

  // ---------------------------------------------------------------------------
  // Zero-observation distributions are missing, not zero
  //
  // A window in which every request was rejected reported `ttftP95Ms: 0` before
  // 0.34.0, which reads as the fastest window in the run. Counts and rates stay
  // numeric — zero completions really is zero goodput — but the shape of a
  // distribution nobody sampled is `null`.
  // ---------------------------------------------------------------------------

  const emptyWindows = summarizeArmClasses({
    workload: { durationMs: 90_000 },
    config: { durationMs: 90_000, interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000 },
    classes: {
      interactive: {
        logical: 12,
        attempts: 30,
        success: 0,
        localReject: 30,
        phaseSamples: [],
        windows: {
          idle: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          borrow: { completed: 0, goodputRps: 0, p50Ms: null, p95Ms: null, ttftP50Ms: null, ttftP95Ms: null },
          contention: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          drainCompleted: 0,
        },
      },
      batch: {
        logical: 4,
        success: 2,
        phaseSamples: [{ arrivalMs: 30_000, completedAtMs: 36_000, latencyMs: 6_000, ttftMs: 800 }],
        windows: {
          idle: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          borrow: { completed: 2, goodputRps: 0.06, p50Ms: 6_000, p95Ms: 7_000, ttftP50Ms: 700, ttftP95Ms: 900 },
          contention: { completed: 0, goodputRps: 0, p50Ms: 0, p95Ms: 0, ttftP50Ms: 0, ttftP95Ms: 0 },
          drainCompleted: 0,
        },
      },
    },
  });
  for (const window of ["idle", "borrow", "contention"] as const) {
    const observedWindow = emptyWindows.interactive.windows[window];
    assert.ok(observedWindow);
    assert.equal(observedWindow.completed, 0);
    assert.equal(observedWindow.goodputRps, 0, "zero completions is zero goodput, a real measurement");
    for (const field of ["latencyP50Ms", "latencyP95Ms", "ttftP50Ms", "ttftP95Ms"] as const) {
      assert.equal(
        observedWindow[field],
        null,
        `${window}.${field} must be null with no observations, not 0`,
      );
    }
  }
  // A zero supplied by an older load generator is corrected rather than trusted:
  // `completed: 0` settles it whatever the upstream summary said.
  assert.equal(emptyWindows.batch.windows.contention?.ttftP95Ms, null);
  assert.equal(emptyWindows.batch.windows.borrow?.ttftP95Ms, 900, "a sampled window keeps its tail");
  // Whole-run distributions follow the same rule.
  assert.equal(emptyWindows.interactive.ttftMs.p95, null);
  assert.equal(emptyWindows.interactive.latencyMs.p50, null);
  // SLO goodput stays a number: no useful completions really is 0 useful rps.
  assert.equal(emptyWindows.interactive.windows.contention?.sloGoodputRps, 0);

  // Ratios derived from a missing distribution are null, never zero: an
  // undefined comparison must not be readable as "no difference".
  const emptyArm = { trace: { hash: "h" }, classes: emptyWindows };
  const emptyComparison = compareLocalContention({
    direct: emptyArm,
    static: emptyArm,
    moflux: emptyArm,
  });
  assert.equal(
    emptyComparison.interactiveTtftP95RatioVsDirect,
    null,
    "a ratio of two absent tails is undefined, not 1 and not 0",
  );
  assert.equal(emptyComparison.interactiveGoodputRatioVsDirect, null);
  // One missing numerator with a real direct tail must also stay null. `Number(null)`
  // is zero in JavaScript, which previously made no-completion seeds print a
  // misleading 0x TTFT ratio.
  const directWithTail = {
    trace: { hash: "h" },
    classes: {
      ...emptyWindows,
      interactive: {
        ...emptyWindows.interactive,
        windows: {
          ...emptyWindows.interactive.windows,
          contention: {
            ...emptyWindows.interactive.windows.contention,
            ttftP95Ms: 1000,
          },
        },
      },
    },
  };
  const missingNumeratorComparison = compareLocalContention({
    direct: directWithTail,
    static: emptyArm,
    moflux: emptyArm,
  });
  assert.equal(
    missingNumeratorComparison.interactiveTtftP95RatioVsDirect,
    null,
    "a missing MoFlux tail over a real direct tail is undefined, not zero",
  );
  // The SLO-goodput delta is a difference of two real rates and stays numeric.
  assert.equal(emptyComparison.interactiveSloGoodputDeltaRpsVsDirect, 0);
  // An aggregate whose every contributing value is missing reports null with n=0.
  const emptyAggregate = aggregateArmClass([emptyWindows.interactive, emptyWindows.interactive]);
  assert.equal(emptyAggregate.ttftP95Ms.median, null);
  assert.equal(emptyAggregate.ttftP95Ms.n, 0);
  assert.equal(emptyAggregate.contentionWindowTtftP95Ms.median, null);
  assert.equal(
    emptyAggregate.contentionWindowGoodputRps.median,
    0,
    "a rate aggregate over real zeroes is zero, not missing",
  );

  const summarized = summarizeArmClasses(
    loadgenFixture({ ttftContention: 400, goodputContention: 0.3, borrowCompleted: 5 }),
  );
  assert.equal(summarized.interactive.logical, 20);
  assert.equal(summarized.interactive.success, 18);
  assert.equal(summarized.interactive.successRate, 0.9);
  assert.equal(summarized.interactive.goodputRps, 0.2);
  assert.equal(summarized.interactive.rejectedAdmissions, 2);
  assert.equal(summarized.interactive.completionTokens, 576);
  assert.equal(summarized.interactive.promptTokens, 1_940);
  assert.equal(summarized.interactive.totalTokens, 2_516);
  assert.equal(summarized.interactive.deadlineAbandonments, 0);
  assert.equal(summarized.batch.windows.borrow?.completed, 5);
  assert.equal(summarized.batch.windows.contention?.completed, 2);
  assert.equal(summarized.interactive.drainTimeoutCensored, 0);
  assert.equal(summarized.interactive.drainTimeoutCensoredContention, 0);

  const rejectionDetailFixture = loadgenFixture({
    ttftContention: 400,
    goodputContention: 0.3,
    borrowCompleted: 5,
  });
  rejectionDetailFixture.classes.batch.localRejectDetails = [{
    pool: "local-moflux",
    reason: "budget_limit",
    count: 2,
    requestedMin: 8_001,
    requestedMax: 8_192,
    availableMin: 0,
    availableMax: 4_096,
    budgetMin: 65_536,
    budgetMax: 65_536,
  }];
  rejectionDetailFixture.classes.batch.localRejectSnapshots = [{
    requestId: "batch-17",
    requestClass: "batch",
    attempt: 1,
    rejectedAtMs: 18_432.1,
    reason: "budget_limit",
    detail: {
      constraint: "global",
      inFlight: 3,
      maxConcurrent: 4,
      pending: 0,
      maxQueue: 0,
      tokenBudget: {
        budget: 65_536,
        inFlightTokens: 61_440,
        effectiveBudget: 65_536,
        available: 4_096,
        requested: 8_192,
      },
    },
  }];
  const rejectionDetailSummary = summarizeArmClasses(rejectionDetailFixture).batch;
  assert.equal(rejectionDetailSummary.grantUnavailableRejections, 0);
  assert.deepEqual(rejectionDetailSummary.grantUnavailableSnapshots, []);
  assert.deepEqual(rejectionDetailSummary.rejectionDetails, [{
    pool: "local-moflux",
    reason: "budget_limit",
    grantUnavailable: false,
    count: 2,
    requestedMin: 8_001,
    requestedMax: 8_192,
    availableMin: 0,
    availableMax: 4_096,
    budgetMin: 65_536,
    budgetMax: 65_536,
  }]);
  assert.deepEqual(rejectionDetailSummary.budgetRejectionSnapshots, [{
    requestId: "batch-17",
    requestClass: "batch",
    attempt: 1,
    rejectedAtMs: 18_432.1,
    constraint: "global",
    globalInFlight: 3,
    globalMaxConcurrent: 4,
    pending: 0,
    maxQueue: 0,
    tokenBudget: {
      budget: 65_536,
      inFlightTokens: 61_440,
      effectiveBudget: 65_536,
      available: 4_096,
      requested: 8_192,
    },
  }]);

  // Tyr's fail-closed state between Latchflo grants, in the exact form Tyr
  // 0.30.0 reports it. Tyr says budget_limit, but the physical envelope is zero,
  // so it is a grant gap rather than a token refusal. The summary classifies from
  // Tyr's detail, so results recorded before the load-generator flag agree.
  const grantGapFixture = loadgenFixture({
    ttftContention: 400,
    goodputContention: 0.3,
    borrowCompleted: 5,
  });
  grantGapFixture.classes.batch.localRejectSnapshots = [
    {
      requestId: "batch-1",
      requestClass: "batch",
      attempt: 1,
      rejectedAtMs: 27_507.2,
      reason: "budget_limit",
      admissionRevision: 130,
      grant: { id: "ff3281a0-7303-4468-ae8a-4554f01dc375", controllerEpoch: 1 },
      detail: {
        limitRevision: 130,
        constraint: "global",
        inFlight: 1,
        pending: 0,
        maxConcurrent: 0,
        maxQueue: 0,
        tokenBudget: { budget: 0, inFlightTokens: 132, effectiveBudget: 0, available: 0, requested: 256 },
      },
    },
    {
      requestId: "batch-9",
      requestClass: "batch",
      attempt: 1,
      rejectedAtMs: 30_101.5,
      reason: "concurrency_limit",
      admissionRevision: 133,
      detail: {
        limitRevision: 133,
        constraint: "admission_class_protection",
        inFlight: 1,
        pending: 0,
        maxConcurrent: 4,
        maxQueue: 0,
        tokenBudget: { budget: 65_536, inFlightTokens: 256, effectiveBudget: 65_536, available: 65_280, requested: 256 },
      },
    },
  ];
  const grantGapSummary = summarizeArmClasses(grantGapFixture).batch;
  assert.equal(grantGapSummary.grantUnavailableRejections, 1);
  assert.deepEqual(grantGapSummary.grantUnavailableSnapshots, [{
    requestId: "batch-1",
    requestClass: "batch",
    attempt: 1,
    rejectedAtMs: 27_507.2,
    reason: "budget_limit",
    admissionRevision: 130,
    grantId: "ff3281a0-7303-4468-ae8a-4554f01dc375",
  }]);
  assert.deepEqual(
    grantGapSummary.budgetRejectionSnapshots,
    [],
    "a zero-envelope refusal is not token-pressure evidence",
  );
  assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 0 }), true, "concurrency-only pools");
  assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 2 }), false);
  assert.equal(
    zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 0, tokenBudget: { budget: 1 } }),
    false,
  );
  assert.equal(zeroCapacityEnvelope({ maxQueue: 0, tokenBudget: { budget: 0 } }), false, "absent concurrency is not zero");
  assert.equal(zeroCapacityEnvelope(null), false);

  // 5xx causes: Tyr 0.30.0 bodies carry only the type; Tyr 0.31.0 adds the
  // transport code; anything unparseable keeps its status.
  assert.deepEqual(
    summarizeServerErrorCauses([
      { status: 502, body: '{"error":{"type":"upstream_error","message":"fetch failed"}}' },
      { status: 502, body: '{"error":{"type":"upstream_error","message":"fetch failed","cause":{"name":"SocketError","code":"UND_ERR_SOCKET"}}}' },
      { status: 502, body: '{"error":{"type":"upstream_error","message":"fetch failed","cause":{"name":"SocketError","code":"UND_ERR_SOCKET"}}}' },
      { status: 503, body: "<html>bad gateway</html>" },
    ]),
    { upstream_error: 1, "upstream_error:UND_ERR_SOCKET": 2, http_503: 1 },
  );
  assert.deepEqual(summarizeServerErrorCauses(undefined), {});

  const censoredDirectFixture = loadgenFixture({
    ttftContention: 400,
    goodputContention: 0,
    borrowCompleted: 4,
  });
  censoredDirectFixture.classes.interactive.success = 6;
  censoredDirectFixture.classes.interactive.phaseSamples = [
    { offsetMs: 1_500, arrivalMs: 1_000, completedAtMs: 1_500, latencyMs: 900, ttftMs: 100 },
  ];
  censoredDirectFixture.classes.interactive.windows.contention = {
    completed: 0,
    goodputRps: 0,
    p50Ms: null,
    p95Ms: null,
    ttftP50Ms: null,
    ttftP95Ms: null,
  };
  censoredDirectFixture.classes.interactive.drainTimeoutCensored = 1;
  censoredDirectFixture.classes.interactive.drainTimeoutSnapshots = [
    { requestId: "interactive-resume-1", class: "interactive", arrivalMs: 65_000, ageMs: 300_100 },
  ];
  const censoredDirectSummary = summarizeArmClasses(censoredDirectFixture);
  assert.equal(censoredDirectSummary.interactive.drainTimeoutCensored, 1);
  assert.equal(censoredDirectSummary.interactive.drainTimeoutCensoredContention, 1);
  assert.equal(censoredDirectSummary.interactive.windows.contention?.completed, 0);
  assert.equal(censoredDirectSummary.interactive.windows.contention?.ttftP95Ms, null);

  const aggregated = aggregateArmClass([summarized.interactive, summarized.interactive]);
  assert.equal(aggregated.logicalTotal, 40);
  assert.equal(aggregated.successTotal, 36);
  assert.equal(aggregated.successRate.n, 2);
  assert.equal(aggregated.successRate.median, 0.9);
  assert.equal(aggregated.completionTokensTotal, 1_152);
  assert.equal(aggregateArmClass([]).successRate.n, 0, "an empty aggregate must report n=0");
  return { censoredDirectSummary };
}
