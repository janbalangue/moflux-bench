import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { OPENAI_OVERLOAD_COMPARE_DEFAULTS, summarizeArm } from "../demo/openai-overload-lib.ts";
import type { OverloadRecord } from "../types/openai.ts";
import {
  OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS,
  OPENAI_OVERLOAD_MULTI_SWEEP_DEFAULT_MAX_USD,
  OPENAI_OVERLOAD_MULTI_SWEEP_MAX_SEEDS,
  OPENAI_OVERLOAD_MULTI_SWEEP_MAX_USD,
  OPENAI_OVERLOAD_MULTI_SWEEP_NAME,
  aggregateOpenAiOverloadCompareSummaries,
  counterbalancedArmOrderForSeed,
} from "../demo/openai-overload-sweep-lib.ts";
import type { CompareSummary } from "../demo/openai-overload-sweep-lib.ts";

/** Which of an arm's eight request slots succeed: three for direct, five for the static cap, seven for MoFlux. */
const SUCCEEDS: Record<string, number[]> = { direct: [1, 1, 1, 0, 0, 0, 0, 0], static: [1, 1, 1, 1, 1, 0, 0, 0], moflux: [1, 1, 1, 1, 1, 1, 1, 0] };

/** A single-seed compare summary in which every slot holds one interactive and one batch request. */
function compare(seed: number): CompareSummary {
  const order = counterbalancedArmOrderForSeed(seed);
  const arms = Object.fromEntries(order.map((arm): [string, { elapsedMs: number; records: OverloadRecord[] }] => [arm, { elapsedMs: 1000,
    records: SUCCEEDS[arm].flatMap((ok, slot) => ["interactive", "batch"].map((workloadClass): OverloadRecord => (ok
      ? { workloadClass, ok: true, providerAttempted: true, status: 200, ttftMs: 100 + 10 * slot + seed, latencyMs: 400 + 10 * slot + seed, promptTokens: 30, completionTokens: 8, actualCostUsd: 0.00001 }
      : { workloadClass, ok: false, status: 429, providerAttempted: arm === "direct", rejectionOrigin: arm === "direct" ? "provider_429" : `${arm}_local`,
          ...(arm === "direct" ? { failureOrigin: "provider" } : {}) }))) }]));
  return {
    benchmark: "openai-live-overload", mode: "compare", generatedAt: `2026-08-30T0${seed}:00:00.000Z`, runtime: { tyr: "0.35.0" }, policies: { maxConcurrent: 36 },
    workload: { ...OPENAI_OVERLOAD_COMPARE_DEFAULTS, runs: 1, seed, retryPolicy: "none", traceFingerprints: [`fp-${seed}`] },
    budget: { hardRunCapUsd: 0.18, plannedRequests: 48, workloadRequests: 48, recoveryProbeBudget: 3, worstCaseUsd: 0.01, measuredSuccessfulUsageCostUsd: 0.0003,
      pricingUsdPerMillionTokens: { input: 0.2, output: 1.2 } },
    rateLimitIsolation: { targetRatio: 0.99, expectedGates: 2, gates: [{ before: order[1], ready: true }] },
    runs: [{ seed, fingerprint: `run-fp-${seed}`, armOrder: order, arms }],
    aggregate: Object.fromEntries(order.map((arm) => [arm, summarizeArm(arms[arm].records, 1000)])),
    acceptance: { executionCompleted: true, matchedTraceByRun: true },
    interpretation: { conclusiveProviderOverloadComparison: true, rateLimitIsolationPassed: true, directProviderPressureObserved: true,
      localAdmissionContentionObserved: true, mofluxAdmissionClassProof: true },
  };
}
const changed = (seed: number, edit: (summary: CompareSummary) => void): CompareSummary => { const summary = compare(seed); edit(summary); return summary; };
const six = [3, 1, 6, 2, 5, 4].map(compare);

describe("the sweep's settings and arm order", () => {
  test("are the reviewed limits", () => {
    assert.equal(OPENAI_OVERLOAD_MULTI_SWEEP_NAME, "openai-live-overload-sweep");
    assert.deepEqual([OPENAI_OVERLOAD_MULTI_SWEEP_MAX_SEEDS, OPENAI_OVERLOAD_MULTI_SWEEP_DEFAULT_MAX_USD, OPENAI_OVERLOAD_MULTI_SWEEP_MAX_USD], [8, 1.5, 5]);
  });

  test("six seeds run the three arms in all six orders, and the seventh starts over", () => {
    assert.deepEqual(OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS, [["direct", "static", "moflux"], ["static", "moflux", "direct"], ["moflux", "direct", "static"],
      ["direct", "moflux", "static"], ["static", "direct", "moflux"], ["moflux", "static", "direct"]]);
    assert.deepEqual([1, 2, 3, 4, 5, 6].map(counterbalancedArmOrderForSeed), OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS);
    assert.deepEqual(counterbalancedArmOrderForSeed(7), ["direct", "static", "moflux"]);
    assert.deepEqual(counterbalancedArmOrderForSeed(8), ["static", "moflux", "direct"]);
  });

  test("hands out a copy of a frozen order, and refuses a seed that is not a positive integer", () => {
    assert.ok(OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS.every((order) => Object.isFrozen(order)));
    assert.notEqual(counterbalancedArmOrderForSeed(1), OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS[0]);
    for (const seed of [0, -1, 1.5, NaN, 2 ** 53]) {
      assert.throws(() => counterbalancedArmOrderForSeed(seed), { message: "counterbalanced arm order requires a positive integer seed" });
    }
  });
});

describe("aggregateOpenAiOverloadCompareSummaries", () => {
  const started = Date.now();
  const sweep = aggregateOpenAiOverloadCompareSummaries(six, { sourceFiles: six.map((summary) => `seed-${summary.workload.seed}/summary.json`) });

  test("describes the sweep and carries what every seed shares", () => {
    assert.deepEqual(Object.keys(sweep), ["schemaVersion", "benchmark", "generatedAt", "mode", "purpose", "runtime", "workload", "policies", "experimentalDesign", "budget",
      "rateLimitIsolation", "aggregate", "pairedSeedResults", "pairedSummary", "validation", "interpretation", "seeds", "sources"]);
    assert.deepEqual([sweep.schemaVersion, sweep.benchmark, sweep.mode, sweep.runtime, sweep.policies], [1, "openai-live-overload-sweep", "sweep", { tyr: "0.35.0" }, { maxConcurrent: 36 }]);
    assert.match(sweep.purpose, /^Sequential matched real-OpenAI overload comparisons aggregated across independently guarded, rate-limit-isolated seeds\. /);
    assert.ok(Date.parse(sweep.generatedAt) >= started && Date.parse(sweep.generatedAt) <= Date.now());
    assert.deepEqual(Object.keys(sweep.workload), ["durationMs", "interactiveRps", "batchRps", "batchStartMs", "batchDurationMs", "jitterFraction", "interactiveInputChars",
      "batchInputChars", "interactiveMaxOutputTokens", "batchMaxOutputTokens", "retryPolicy", "seedCount", "seeds", "traceFingerprints"]);
    assert.deepEqual([sweep.workload.seedCount, sweep.workload.seeds, sweep.workload.retryPolicy, sweep.workload.batchRps], [6, [1, 2, 3, 4, 5, 6], "none", 70]);
    assert.deepEqual(sweep.workload.traceFingerprints.slice(0, 2), [{ seed: 1, traceFingerprint: "fp-1" }, { seed: 2, traceFingerprint: "fp-2" }]);
  });

  test("shows that the arm order was counterbalanced", () => {
    assert.deepEqual(sweep.experimentalDesign, { armOrdering: {
      strategy: "six-permutation-by-seed",
      cycleLength: 6,
      schedule: [1, 2, 3, 4, 5, 6].map((seed) => ({ seed, armOrder: counterbalancedArmOrderForSeed(seed) })),
      positionCounts: { moflux: [2, 2, 2], direct: [2, 2, 2], static: [2, 2, 2] },
      allArmsSeenInEveryPosition: true,
      positionCountSpreadWithinOne: true,
      counterbalanced: true,
    } });
  });

  test("totals the budget and the rate-limit gates without replacing the per-seed guards", () => {
    assert.deepEqual(sweep.budget, { seedCount: 6, perSeedHardRunCapUsd: 0.18, totalPlannedRequests: 288, totalWorkloadRequests: 288, totalRecoveryProbeBudget: 18,
      totalWorstCaseUsd: 0.06, measuredSuccessfulUsageCostUsd: 0.0018, pricingUsdPerMillionTokens: { input: 0.2, output: 1.2 },
      note: "Every seed was admitted through the original per-invocation request and spend guards before execution. Totals here are aggregate reporting, not a replacement for the per-seed guards." });
    assert.deepEqual([sweep.rateLimitIsolation.targetRatio, sweep.rateLimitIsolation.passed, sweep.rateLimitIsolation.expectedGates, sweep.rateLimitIsolation.gates.length], [0.99, true, 12, 6]);
    assert.deepEqual(sweep.rateLimitIsolation.gates.slice(0, 2), [{ seed: 3, before: "direct", ready: true }, { seed: 1, before: "static", ready: true }]);
  });

  test("pools every seed's records into one summary per arm", () => {
    const counts = Object.fromEntries(Object.entries(sweep.aggregate).map(([arm, summary]) =>
      [arm, [summary.offered, summary.success, summary.successRate, summary.localRejects, summary.provider429s, summary.goodputRps]]));
    assert.deepEqual(counts, { moflux: [96, 84, 0.875, 12, 0, 14], direct: [96, 36, 0.375, 0, 60, 6], static: [96, 60, 0.625, 36, 0, 10] });
    assert.deepEqual([sweep.aggregate.moflux.ttftMs, sweep.aggregate.moflux.latencyMs, sweep.aggregate.moflux.promptTokens, sweep.aggregate.moflux.measuredSuccessfulUsageCostUsd],
      [{ p50: 133, p95: 164 }, { p50: 433, p95: 464 }, 2520, 0.00084]);
    assert.deepEqual([sweep.aggregate.moflux.classes.interactive.offered, sweep.aggregate.moflux.classes.interactive.success, sweep.aggregate.moflux.classes.interactive.goodputRps], [48, 42, 7]);
  });

  test("compares MoFlux with the static cap seed by seed", () => {
    assert.deepEqual(sweep.pairedSeedResults.map((entry) => entry.seed), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(sweep.pairedSeedResults[0], { seed: 1, traceFingerprint: "fp-1", armOrder: ["direct", "static", "moflux"], armPositions: { direct: 1, static: 2, moflux: 3 },
      conclusive: true, directProvider429s: 10, staticProvider429s: 0, mofluxProvider429s: 0, directInteractiveSuccessRate: 0.375, staticInteractiveSuccessRate: 0.625,
      mofluxInteractiveSuccessRate: 0.875, staticBatchSuccessRate: 0.625, mofluxBatchSuccessRate: 0.875, interactiveSuccessAdvantagePp: 25, batchSuccessDeltaPp: 25,
      overallSuccessDeltaPp: 25, interactiveTtftP95DeltaMs: 20, interactiveLatencyP95DeltaMs: 20 });
    const same = (value: number) => ({ samples: 6, median: value, min: value, max: value });
    assert.deepEqual(sweep.pairedSummary, { interactiveSuccessAdvantagePp: same(25), batchSuccessDeltaPp: same(25), overallSuccessDeltaPp: same(25),
      interactiveTtftP95DeltaMs: same(20), interactiveLatencyP95DeltaMs: same(20) });
  });

  test("states what the sweep established, and keeps each seed's own findings and source", () => {
    assert.deepEqual(sweep.validation, { allConclusive: true, allRateLimitIsolationPassed: true, directPressureEverySeed: true, localAdmissionContentionEverySeed: true,
      mofluxAdmissionClassProofEverySeed: true, controlledProvider429FreeEverySeed: true, mofluxInteractiveAdvantageEverySeed: true, counterbalancedArmOrdering: true,
      sameWorkloadRuntimePolicies: true });
    assert.equal(sweep.interpretation.conclusiveProviderOverloadSweep, true);
    assert.match(sweep.interpretation.warning, /^Publish workload-priority claims from paired seed behavior and pooled logical outcomes only when the sweep is counterbalanced\. /);
    assert.deepEqual(Object.keys(sweep.seeds[0]), ["seed", "generatedAt", "traceFingerprint", "armOrder", "aggregate", "interpretation", "acceptance"]);
    assert.deepEqual([sweep.seeds[0].seed, sweep.seeds[0].generatedAt, sweep.seeds[0].traceFingerprint, sweep.seeds[0].armOrder, sweep.seeds[0].acceptance],
      [1, "2026-08-30T01:00:00.000Z", "fp-1", ["direct", "static", "moflux"], { executionCompleted: true, matchedTraceByRun: true }]);
    assert.equal(sweep.seeds[0].aggregate, six[1].aggregate);
    assert.deepEqual(sweep.sources.slice(0, 2), [{ seed: 1, file: "seed-1/summary.json", traceFingerprint: "fp-1" }, { seed: 2, file: "seed-2/summary.json", traceFingerprint: "fp-2" }]);
  });

  test("two seeds are not counterbalanced, so the sweep is not conclusive", () => {
    const two = aggregateOpenAiOverloadCompareSummaries(six.slice(0, 2));
    assert.deepEqual([two.experimentalDesign.armOrdering.counterbalanced, two.validation.counterbalancedArmOrdering, two.interpretation.conclusiveProviderOverloadSweep], [false, false, false]);
    assert.deepEqual(two.workload.seeds, [1, 3]);
    assert.deepEqual(two.sources, [{ seed: 1, file: null, traceFingerprint: "fp-1" }, { seed: 3, file: null, traceFingerprint: "fp-3" }]);
  });

  test("a seed that lacks a finding makes the sweep say so", () => {
    const sweepWithGap = aggregateOpenAiOverloadCompareSummaries([changed(1, (summary) => { summary.interpretation.directProviderPressureObserved = false; summary.aggregate.moflux.provider429s = 2; }),
      compare(2)]);
    assert.deepEqual([sweepWithGap.validation.directPressureEverySeed, sweepWithGap.validation.controlledProvider429FreeEverySeed, sweepWithGap.interpretation.conclusiveProviderOverloadSweep],
      [false, false, false]);
  });

  test("an older summary without an arm order, fingerprints, budget or gates is still read", () => {
    const old = changed(1, (summary) => { delete summary.runs[0].armOrder; delete summary.workload.traceFingerprints; delete summary.budget; delete summary.rateLimitIsolation; delete summary.generatedAt; });
    const result = aggregateOpenAiOverloadCompareSummaries([old]);
    assert.deepEqual(result.pairedSeedResults[0].armOrder, ["direct", "static", "moflux"], "the order of the run's arms stands in");
    assert.deepEqual([result.pairedSeedResults[0].traceFingerprint, result.sources[0].traceFingerprint, result.seeds[0].generatedAt], ["run-fp-1", null, undefined]);
    assert.deepEqual([result.budget.perSeedHardRunCapUsd, result.budget.totalPlannedRequests, result.rateLimitIsolation.targetRatio, result.rateLimitIsolation.expectedGates, result.rateLimitIsolation.gates],
      [null, 0, undefined, 0, []]);
  });

  test("refuses a summary that is not one conclusive single-seed comparison", () => {
    const refusals: [(summary: CompareSummary) => void, string][] = [
      [(summary) => { summary.mode = "single"; }, "summary[0] must have mode=compare"],
      [(summary) => { summary.benchmark = "other"; }, "summary[0] must have benchmark=openai-live-overload"],
      [(summary) => { summary.workload.runs = 2; }, "summary[0] must contain exactly one compare run"],
      [(summary) => { summary.workload.seed = 0; }, "summary[0] must contain a positive integer workload.seed"],
      [(summary) => { summary.workload.seed = 1.5; }, "summary[0] must contain a positive integer workload.seed"],
      [(summary) => { summary.runs.push(summary.runs[0]); }, "summary[0] must contain exactly one detailed run"],
      [(summary) => { summary.runs[0].seed = 2; }, "summary[0] detailed run seed does not match workload.seed"],
      [(summary) => { summary.acceptance.executionCompleted = false; }, "summary[0] did not complete execution"],
      [(summary) => { summary.acceptance.matchedTraceByRun = false; }, "summary[0] did not preserve a matched trace across arms"],
      [(summary) => { summary.interpretation.conclusiveProviderOverloadComparison = false; }, "summary[0] is not a conclusive provider-overload comparison"],
      [(summary) => { summary.interpretation.rateLimitIsolationPassed = false; }, "summary[0] did not pass rate-limit isolation"],
      [(summary) => { summary.aggregate = {}; }, "summary[0] has no aggregate arms"],
      [(summary) => { delete summary.runs[0].arms.moflux; }, "summary[0] is missing raw records for arm moflux"],
      [(summary) => { summary.runs[0].armOrder = ["direct", "static"]; }, "seed 1 armOrder does not match aggregate arm set"],
      [(summary) => { summary.runs[0].armOrder = ["direct", "static", "static"]; }, "seed 1 armOrder does not match aggregate arm set"],
      [(summary) => { summary.runs[0].armOrder = ["direct", "static", "other"]; }, "seed 1 armOrder does not match aggregate arm set"],
    ];
    for (const [edit, message] of refusals) assert.throws(() => aggregateOpenAiOverloadCompareSummaries([changed(1, edit)]), { message });
    assert.throws(() => aggregateOpenAiOverloadCompareSummaries([]), { message: "at least one compare summary is required" });
  });

  test("refuses seeds that did not run the same workload, runtime, policies and arms", () => {
    const refusals: [(summary: CompareSummary) => void, string][] = [
      [(summary) => { summary.workload.batchRps = 71; }, "summary[1] workload configuration differs from summary[0]"],
      [(summary) => { summary.workload.retryPolicy = "once"; }, "summary[1] workload configuration differs from summary[0]"],
      [(summary) => { summary.runtime = { tyr: "0.36.0" }; }, "summary[1] runtime differs from summary[0]"],
      [(summary) => { summary.policies = { maxConcurrent: 40 }; }, "summary[1] policies differ from summary[0]"],
      [(summary) => { summary.aggregate.extra = summary.aggregate.direct; summary.runs[0].arms.extra = summary.runs[0].arms.direct; }, "summary[1] arm set differs from summary[0]"],
      [(summary) => { summary.rateLimitIsolation = { targetRatio: 0.9 }; }, "summary[1] rate-limit start target differs from summary[0]"],
    ];
    for (const [edit, message] of refusals) assert.throws(() => aggregateOpenAiOverloadCompareSummaries([compare(1), changed(2, edit)]), { message });
    assert.throws(() => aggregateOpenAiOverloadCompareSummaries([compare(1), compare(2), compare(1)]), { message: "compare sweep contains duplicate seeds" });
  });
});
