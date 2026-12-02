import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  HEADROOM_ACCEPTANCE_DEFAULTS,
  buildHeadroomPolicyComparison,
  evaluateHeadroomAcceptance,
  readCompletedSweepSummary,
} from "../demo/headroom-compare-lib.ts";
import type { HeadroomComparisonView, SavedSweepSummary } from "../demo/headroom-compare-lib.ts";
import { buildSweepSummary } from "../demo/seed-sweep-lib.ts";
import type { SweepArmSummary } from "../types/sweep.ts";
import { HEADROOM_28_4, adaptiveArm, adaptiveCapacity, adaptiveLending, mofluxRecords, safeHandoff } from "./sweep-support.ts";

const SEEDS = [1, 2, 3];
const stat = (n: number, median: number, min: number, max: number) => ({ n, median, min, max });
const sweep = (arm: (seed: number) => SweepArmSummary): SavedSweepSummary =>
  buildSweepSummary({ mode: "moflux", seeds: SEEDS, records: mofluxRecords(SEEDS, arm), adaptiveProofContext: "headroom-compare" });

/** The adaptive 28/4 sweep: four batch completions on every seed. */
const baseline = sweep((seed) => adaptiveArm(seed, { interactiveSuccessRate: 0.9375 }));
const headroomCapacity = adaptiveCapacity({ headroomLending: HEADROOM_28_4 });
/** A headroom arm. `dataPlane` says whether the lent headroom showed in the applied limits. */
const headroomArm = (seed: number, options: { batchSuccess?: number; dataPlane?: boolean; interactiveP95?: number; interactive429s?: number } = {}) => adaptiveArm(seed, {
  capacity: headroomCapacity, interactiveSuccessRate: 0.921875, interactiveP95: options.interactiveP95 ?? 1260,
  batchSuccess: options.batchSuccess ?? [9, 8, 7][seed - 1], interactive429s: options.interactive429s ?? 0,
  lending: adaptiveLending(safeHandoff({ appliedCapacity: { noAppliedOverallocation: true, observedHeadroomTransfer: options.dataPlane ?? seed !== 3 } }), { headroomLendingObserved: true }),
});
/** The headroom sweep: more batch completions, slightly less interactive success, and the transfer applied on two seeds of three. */
const headroom = sweep((seed) => headroomArm(seed));
const comparison = buildHeadroomPolicyComparison(baseline, headroom);

const scratch = mkdtempSync(path.join(tmpdir(), "moflux-headroom-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("readCompletedSweepSummary", () => {
  const saved = path.join(scratch, "summary.json");
  writeFileSync(saved, `${JSON.stringify({ kind: "seed-sweep", seeds: [1, 2] })}\n`);
  const missing = path.join(scratch, "missing.json");

  test("a sweep that preserved its summary is read, whether it exited cleanly or not", () => {
    assert.deepEqual(readCompletedSweepSummary(saved, { status: 0, signal: null }, "adaptive-28-4"),
      { summary: { kind: "seed-sweep", seeds: [1, 2] }, nonZeroExit: false });
    assert.equal(readCompletedSweepSummary(saved, { status: 1 }, "adaptive-28-4").nonZeroExit, true);
  });

  test("a sweep that could not start, or was killed, is never read", () => {
    assert.throws(() => readCompletedSweepSummary(saved, { error: new Error("spawn node ENOENT"), status: null }, "adaptive-28-4"),
      { message: "adaptive-28-4 sweep could not start: spawn node ENOENT" });
    const killed = "refusing to treat any partial summary as a completed policy result";
    assert.throws(() => readCompletedSweepSummary(saved, { status: null, signal: "SIGKILL" }, "adaptive-headroom-28-4"),
      { message: `adaptive-headroom-28-4 sweep terminated by SIGKILL; ${killed}` });
    for (const result of [{ status: null }, {}, null, undefined]) {
      assert.throws(() => readCompletedSweepSummary(saved, result, "adaptive-28-4"), { message: `adaptive-28-4 sweep terminated by an unknown signal; ${killed}` });
    }
  });

  test("a summary that cannot be read says how the sweep ended", () => {
    assert.throws(() => readCompletedSweepSummary(missing, { status: 0 }, "adaptive-28-4"),
      /^Error: adaptive-28-4 sweep completed without a readable summary: ENOENT: no such file or directory, open '.*missing\.json'$/);
    assert.throws(() => readCompletedSweepSummary(missing, { status: 3 }, "adaptive-28-4"),
      /^Error: adaptive-28-4 sweep failed \(exit code 3\) before preserving a readable summary: ENOENT/);
    const broken = path.join(scratch, "broken.json");
    writeFileSync(broken, "{ not json");
    assert.throws(() => readCompletedSweepSummary(broken, { status: 0 }, "adaptive-28-4"), /^Error: adaptive-28-4 sweep completed without a readable summary: /);
  });
});

describe("buildHeadroomPolicyComparison", () => {
  test("pairs the two sweeps seed by seed and says what the lent headroom could fund", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
    const { perSeed, aggregate, acceptance, ...top } = buildHeadroomPolicyComparison(baseline, headroom);
    assert.deepEqual(top, {
      schemaVersion: 4, generatedAt: "2026-11-30T12:00:00.000Z", kind: "headroom-policy-comparison", seeds: [1, 2, 3],
      baselineProfile: "adaptive-28-4", headroomProfile: "adaptive-headroom-28-4", sameScenarioTemplate: true,
      headroomEvidenceDefinition: "in-window demanding controller event + bounded correlated Tyr transfer",
      headroomCapacityExpectation: {
        interactiveGuaranteedMaxConcurrent: 28, interactiveGuaranteedTokenBudget: 24_000, batchGuaranteedMaxConcurrent: 4, batchGuaranteedTokenBudget: 40_000,
        maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000, batchRequiredLocalGrant: 5000,
        concurrencyFundedDemandingLend: 2, tokenFundedDemandingLend: 2, effectiveFundedDemandingLend: 2,
      },
      baselineAdaptiveProofPassed: true, headroomAdaptiveProofPassed: true,
      headroomObservedSeeds: 3, dataPlaneHeadroomObservedSeeds: 2, headroomEvidenceSeeds: 2, exactAdmissionProofSeeds: 3, zeroUpstream429Seeds: 3,
    });
    assert.deepEqual(perSeed[0], {
      seed: 1, traceHash: "trace-1", baselinePassed: true, headroomPassed: true, headroomLendingObserved: true, dataPlaneHeadroomObserved: true, headroomEvidence: true,
      exactAdmissionProof: true, baselineBatchSuccess: 4, headroomBatchSuccess: 9, batchSuccessDelta: 5,
      baselineBatchSuccessRate: 0.12, headroomBatchSuccessRate: 0.12, batchSuccessRatePercentagePointDelta: 0,
      baselineInteractiveSuccessRate: 0.9375, headroomInteractiveSuccessRate: 0.921875, interactiveSuccessPercentagePointDelta: -1.5625,
      interactiveP95LatencyChangePercent: 5, interactiveTtftP95ChangePercent: 0, localRejectDelta: 0, baselineUpstream429s: 0, headroomUpstream429s: 0, upstream429Delta: 0,
    });
    assert.deepEqual(perSeed.map((row) => [row.seed, row.headroomEvidence, row.batchSuccessDelta]), [[1, true, 5], [2, true, 4], [3, false, 3]]);
    assert.deepEqual(aggregate, {
      baselineBatchSuccess: stat(3, 4, 4, 4), headroomBatchSuccess: stat(3, 8, 7, 9), batchSuccessDelta: stat(3, 4, 3, 5),
      baselineBatchSuccessRate: stat(3, 0.12, 0.12, 0.12), headroomBatchSuccessRate: stat(3, 0.12, 0.12, 0.12), batchSuccessRatePercentagePointDelta: stat(3, 0, 0, 0),
      baselineInteractiveSuccessRate: stat(3, 0.9375, 0.9375, 0.9375), headroomInteractiveSuccessRate: stat(3, 0.921875, 0.921875, 0.921875),
      interactiveSuccessPercentagePointDelta: stat(3, -1.5625, -1.5625, -1.5625), interactiveP95LatencyChangePercent: stat(3, 5, 5, 5),
      interactiveTtftP95ChangePercent: stat(3, 0, 0, 0), localRejectDelta: stat(3, 0, 0, 0), upstream429Delta: stat(3, 0, 0, 0),
      // Only the seeds where the transfer was applied.
      exercisedBaselineBatchSuccess: stat(2, 4, 4, 4), exercisedHeadroomBatchSuccess: stat(2, 8.5, 8, 9), exercisedBatchSuccessDelta: stat(2, 4.5, 4, 5),
    });
    assert.deepEqual(acceptance, evaluateHeadroomAcceptance({ ...top, aggregate }));
    assert.equal(acceptance.passed, true);
  });

  test("the lent tokens fund as many batch reservations as fit in them, when that is fewer than the lent slots", () => {
    const funded = (requiredLocalGrant: number | null, maxDemandingConcurrentLend = 2) => {
      const capacity = adaptiveCapacity({ profile: maxDemandingConcurrentLend === 1 ? "adaptive-headroom-28-4-lend1" : "adaptive-headroom-28-4",
        headroomLending: { ...HEADROOM_28_4, maxDemandingConcurrentLend } });
      const pools = capacity.pools?.map((pool) => (pool.name === "sim-batch" ? { ...pool, reservation: { requiredLocalGrant } } : pool));
      const expectation = buildHeadroomPolicyComparison(baseline, { ...headroom, capacityPolicy: { ...capacity, pools } }, { minimumMedianBatchSuccessDelta: 0 }).headroomCapacityExpectation;
      return [expectation.concurrencyFundedDemandingLend, expectation.tokenFundedDemandingLend, expectation.effectiveFundedDemandingLend];
    };
    assert.deepEqual(funded(5000), [2, 2, 2]);
    assert.deepEqual(funded(9942), [2, 1, 1]);
    assert.deepEqual(funded(2500), [2, 4, 2]);
    assert.deepEqual(funded(5000, 1), [1, 2, 1]);
    // Without the batch reservation, or with one too large to fund, nothing is known to be funded.
    for (const requiredLocalGrant of [null, 0, 10_001]) {
      const capacityPolicy = { ...headroomCapacity, pools: headroomCapacity.pools?.map((pool) => (pool.name === "sim-batch" ? { ...pool, reservation: { requiredLocalGrant } } : pool)) };
      assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, capacityPolicy }),
        { message: "the headroom profile must fund at least one additional batch reservation during demanding-state lending" });
    }
  });

  test("refuses two sweeps that are not the adaptive policy and a headroom alternative on the same traces", () => {
    assert.throws(() => buildHeadroomPolicyComparison(headroom, headroom), { message: "baseline sweep must use capacity profile adaptive-28-4" });
    assert.throws(() => buildHeadroomPolicyComparison(null, headroom), { message: "baseline sweep must use capacity profile adaptive-28-4" });
    const noProfile = "headroom sweep must use a headroom capacity profile (adaptive-headroom-28-4, adaptive-headroom-28-4-lend1)";
    assert.throws(() => buildHeadroomPolicyComparison(baseline, baseline), { message: noProfile });
    assert.throws(() => buildHeadroomPolicyComparison(baseline, undefined), { message: noProfile });
    assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, capacityPolicy: null }), { message: noProfile });
    assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, seeds: [1, 3, 2] }), { message: "baseline and headroom sweeps must use the same ordered seeds" });
    assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, seeds: null }), { message: "baseline and headroom sweeps must use the same ordered seeds" });
    assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, scenarioTemplate: { workload: { interactiveRps: 7 } } }),
      { message: "baseline and headroom sweeps changed the scenario template" });
    assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, runs: headroom.runs?.filter((run) => run.seed !== 2) }), { message: "seed 2 is missing MoFlux policy metrics" });
    assert.throws(() => buildHeadroomPolicyComparison({ ...baseline, runs: baseline.runs?.map((run) => ({ ...run, mofluxMetrics: null })) }, headroom),
      { message: "seed 1 is missing MoFlux policy metrics" });
    const otherTrace = headroom.runs?.map((run) => (run.seed === 2 ? { ...run, scenario: { ...run.scenario, trace: { hash: "another" } } } : run));
    assert.throws(() => buildHeadroomPolicyComparison(baseline, { ...headroom, runs: otherTrace }), { message: "seed 2 did not replay the same immutable request trace" });
  });

  test("a seed's row tolerates a headroom sweep that saved no proof rows, and sweeps that saved no trace hash", () => {
    const noHash = (summary: SavedSweepSummary): SavedSweepSummary => ({ ...summary, runs: summary.runs?.map((run) => ({ ...run, scenario: null })) });
    const result = buildHeadroomPolicyComparison(noHash(baseline), noHash({ ...headroom, adaptiveProof: { passed: true, perSeed: null } }));
    assert.deepEqual(result.perSeed[0], {
      seed: 1, traceHash: null, baselinePassed: true, headroomPassed: null, headroomLendingObserved: null, dataPlaneHeadroomObserved: null, headroomEvidence: false,
      exactAdmissionProof: null, baselineBatchSuccess: 4, headroomBatchSuccess: null, batchSuccessDelta: null,
      baselineBatchSuccessRate: 0.12, headroomBatchSuccessRate: 0.12, batchSuccessRatePercentagePointDelta: 0,
      baselineInteractiveSuccessRate: 0.9375, headroomInteractiveSuccessRate: 0.921875, interactiveSuccessPercentagePointDelta: -1.5625,
      interactiveP95LatencyChangePercent: 5, interactiveTtftP95ChangePercent: 0, localRejectDelta: 0, baselineUpstream429s: 0, headroomUpstream429s: 0, upstream429Delta: 0,
    });
    assert.deepEqual([result.baselineAdaptiveProofPassed, result.headroomAdaptiveProofPassed, result.aggregate.batchSuccessDelta, result.aggregate.exercisedBatchSuccessDelta,
      result.acceptance.passed], [true, true, null, null, false]);
    // Without the baseline's proof rows there is no batch count to measure a gain against.
    assert.throws(() => buildHeadroomPolicyComparison({ ...baseline, adaptiveProof: null }, headroom), { message: "headroom comparison is missing baseline batch-success evidence" });
    // The hash of either sweep is enough for a row, and a p95 of zero has no percentage change.
    const zero = headroom.runs?.map((run) => ({ ...run, scenario: null, mofluxMetrics: run.mofluxMetrics && { ...run.mofluxMetrics, interactiveP95Ms: null } }));
    const zeroBase = baseline.runs?.map((run) => ({ ...run, mofluxMetrics: run.mofluxMetrics && { ...run.mofluxMetrics, interactiveP95Ms: 0 } }));
    const row = buildHeadroomPolicyComparison({ ...baseline, runs: zeroBase }, { ...headroom, runs: zero }).perSeed[1];
    assert.deepEqual([row.traceHash, row.interactiveP95LatencyChangePercent], ["trace-2", null]);
  });
});

describe("evaluateHeadroomAcceptance", () => {
  const view = (change: HeadroomComparisonView = {}): HeadroomComparisonView => ({ ...comparison, ...change });
  const withMetric = (metrics: NonNullable<HeadroomComparisonView["aggregate"]>) => view({ aggregate: { ...comparison.aggregate, ...metrics } });

  test("the defaults allow a small interactive regression and want the transfer on three seeds of five", () => {
    assert.deepEqual(HEADROOM_ACCEPTANCE_DEFAULTS, {
      maximumMedianInteractiveSuccessRegressionPp: 2, maximumMedianInteractiveP95RegressionPercent: 10, minimumHeadroomEvidenceSeedFraction: 0.6 });
    assert.ok(Object.isFrozen(HEADROOM_ACCEPTANCE_DEFAULTS));
  });

  test("the batch gain has to match what the lent headroom funds, measured on the seeds that applied it", () => {
    const acceptance = evaluateHeadroomAcceptance(comparison);
    assert.deepEqual(acceptance, {
      question: "When bounded headroom is actually applied, does it produce the capacity-funded batch gain without giving back interactive protection?",
      thresholds: {
        minimumMedianBatchSuccesses: 6, minimumMedianBatchSuccessDelta: 2, maximumMedianInteractiveSuccessRegressionPp: 2, maximumMedianInteractiveP95RegressionPercent: 10,
        minimumHeadroomEvidenceSeedFraction: 0.6, minimumHeadroomEvidenceSeeds: 2,
        batchThresholdBasis: { mode: "bounded-headroom-capacity", baselineMedianBatchSuccesses: 4, effectiveFundedDemandingLend: 2 },
      },
      observed: {
        outcomeMetricsComplete: true, exercisedOutcomeSeeds: 2, medianHeadroomBatchSuccesses: 8.5, medianBatchSuccessDelta: 4.5,
        allSeedMedianHeadroomBatchSuccesses: 8, allSeedMedianBatchSuccessDelta: 4, medianInteractiveSuccessPercentagePointDelta: -1.5625,
        medianInteractiveP95LatencyChangePercent: 5, headroomEvidenceSeeds: 2, exactAdmissionProofSeeds: 3, zeroUpstream429Seeds: 3,
      },
      checks: {
        outcomeMetricsComplete: true, baselineAdaptiveProofPassed: true, headroomAdaptiveProofPassed: true, enoughHeadroomEvidence: true, exactAdmissionProofComplete: true,
        zeroUpstream429s: true, materiallyMoreBatchCompletions: true, interactiveSuccessPreserved: true, interactiveP95Preserved: true,
      },
      passed: true, failures: [],
    });
  });

  test("each check that fails says what was observed and what was needed", () => {
    const failures = (change: HeadroomComparisonView) => { const result = evaluateHeadroomAcceptance(change); assert.equal(result.passed, false); return result.failures; };
    assert.deepEqual(failures(withMetric({ exercisedHeadroomBatchSuccess: stat(2, 5.5, 5, 6), exercisedBatchSuccessDelta: stat(2, 1.5, 1, 2) })),
      ["among 2 headroom-evidence seed(s), median headroom batch completions 5.5 (need >= 6) and median gain 1.5 (need >= 2)"]);
    assert.deepEqual(failures(withMetric({ interactiveSuccessPercentagePointDelta: stat(3, -2.5, -3, -2) })),
      ["median interactive success change -2.5 pp (maximum allowed regression 2 pp)"]);
    assert.deepEqual(failures(withMetric({ interactiveP95LatencyChangePercent: stat(3, 12, 8, 25) })), ["median interactive p95 change 12% (maximum allowed regression 10%)"]);
    assert.deepEqual(failures(view({ baselineAdaptiveProofPassed: false })), ["control adaptive 28/4 safety gate failed"]);
    assert.deepEqual(failures(view({ headroomAdaptiveProofPassed: null })), ["headroom adaptive 28/4 safety gate failed"]);
    assert.deepEqual(failures(view({ exactAdmissionProofSeeds: 2 })), ["exact successor-grant admission proof complete on 2/3 seeds"]);
    assert.deepEqual(failures(view({ zeroUpstream429Seeds: 2 })), ["zero upstream 429s on only 2/3 seeds"]);
    // A metric missing on a seed, or not covering every seed that applied the transfer, is incomplete.
    assert.deepEqual(failures(withMetric({ interactiveP95LatencyChangePercent: stat(2, 5, 5, 5) })), ["paired outcome metrics are incomplete for one or more seeds"]);
    assert.deepEqual(failures(view({ headroomEvidenceSeeds: 1 })), [
      "paired outcome metrics are incomplete for one or more seeds", "headroom transfer proved on 1/3 seeds; need at least 2"]);
    assert.deepEqual(failures(withMetric({ interactiveSuccessPercentagePointDelta: null, interactiveP95LatencyChangePercent: null })), [
      "paired outcome metrics are incomplete for one or more seeds",
      "median interactive success change n/a pp (maximum allowed regression 2 pp)", "median interactive p95 change n/a% (maximum allowed regression 10%)"]);
  });

  test("a sweep where no seed applied the transfer falls back to every seed's baseline, and still fails on evidence", () => {
    const none = buildHeadroomPolicyComparison(baseline, sweep((seed) => headroomArm(seed, { dataPlane: seed === 1 })), { minimumHeadroomEvidenceSeedFraction: 1 });
    assert.deepEqual([none.headroomEvidenceSeeds, none.acceptance.thresholds.minimumHeadroomEvidenceSeeds, none.acceptance.checks.enoughHeadroomEvidence], [1, 3, false]);
    const result = evaluateHeadroomAcceptance(withMetric({ exercisedBaselineBatchSuccess: null, exercisedHeadroomBatchSuccess: null, exercisedBatchSuccessDelta: null }));
    assert.equal(result.thresholds.batchThresholdBasis.baselineMedianBatchSuccesses, 4);
    assert.deepEqual(result.failures, [
      "paired outcome metrics are incomplete for one or more seeds",
      "among 0 headroom-evidence seed(s), median headroom batch completions n/a (need >= 6) and median gain n/a (need >= 2)"]);
  });

  test("thresholds a caller sets replace the derived ones, and text from a flag is read as a number", () => {
    const { thresholds } = evaluateHeadroomAcceptance(comparison, {
      minimumMedianBatchSuccessDelta: "3", maximumMedianInteractiveSuccessRegressionPp: 0.5, maximumMedianInteractiveP95RegressionPercent: "4", minimumHeadroomEvidenceSeedFraction: 1 });
    assert.deepEqual(thresholds, {
      minimumMedianBatchSuccesses: 7, minimumMedianBatchSuccessDelta: 3, maximumMedianInteractiveSuccessRegressionPp: 0.5, maximumMedianInteractiveP95RegressionPercent: 4,
      minimumHeadroomEvidenceSeedFraction: 1, minimumHeadroomEvidenceSeeds: 3,
      batchThresholdBasis: { mode: "explicit-override", baselineMedianBatchSuccesses: 4, effectiveFundedDemandingLend: 2 },
    });
    const strict = evaluateHeadroomAcceptance(comparison, { minimumMedianBatchSuccesses: 9 });
    assert.deepEqual([strict.thresholds.minimumMedianBatchSuccesses, strict.thresholds.minimumMedianBatchSuccessDelta, strict.thresholds.batchThresholdBasis.mode, strict.passed],
      [9, 2, "explicit-override", false]);
    assert.equal(evaluateHeadroomAcceptance(comparison, { minimumHeadroomEvidenceSeedFraction: 0.01 }).thresholds.minimumHeadroomEvidenceSeeds, 1);
    assert.equal(evaluateHeadroomAcceptance(comparison, { minimumMedianBatchSuccessDelta: null }).thresholds.batchThresholdBasis.mode, "explicit-override");
  });

  test("refuses thresholds that are not usable, and a comparison with nothing to judge", () => {
    assert.throws(() => evaluateHeadroomAcceptance(comparison, { minimumMedianBatchSuccessDelta: "many" }),
      { message: "headroom acceptance threshold minimumMedianBatchSuccessDelta must be finite" });
    assert.throws(() => evaluateHeadroomAcceptance(comparison, { maximumMedianInteractiveP95RegressionPercent: "" }),
      { message: "headroom acceptance threshold maximumMedianInteractiveP95RegressionPercent must be finite" });
    assert.throws(() => evaluateHeadroomAcceptance(comparison, { minimumMedianBatchSuccessDelta: -1 }), { message: "headroom batch acceptance thresholds must be >= 0" });
    assert.throws(() => evaluateHeadroomAcceptance(comparison, { minimumMedianBatchSuccesses: -1 }), { message: "headroom batch acceptance thresholds must be >= 0" });
    assert.throws(() => evaluateHeadroomAcceptance(comparison, { maximumMedianInteractiveSuccessRegressionPp: -0.1 }), { message: "headroom interactive regression tolerances must be >= 0" });
    assert.throws(() => evaluateHeadroomAcceptance(comparison, { maximumMedianInteractiveP95RegressionPercent: -1 }), { message: "headroom interactive regression tolerances must be >= 0" });
    for (const fraction of [0, 1.01, -0.5]) {
      assert.throws(() => evaluateHeadroomAcceptance(comparison, { minimumHeadroomEvidenceSeedFraction: fraction }), { message: "minimumHeadroomEvidenceSeedFraction must be > 0 and <= 1" });
    }
    for (const empty of [{}, { seeds: [] }, { seeds: null }]) assert.throws(() => evaluateHeadroomAcceptance(empty), { message: "headroom comparison has no seeds to evaluate" });
    assert.throws(() => evaluateHeadroomAcceptance(view({ headroomCapacityExpectation: { effectiveFundedDemandingLend: 0 } })),
      { message: "the headroom profile must fund at least one additional batch reservation during demanding-state lending" });
    assert.throws(() => evaluateHeadroomAcceptance(withMetric({ exercisedBaselineBatchSuccess: null, baselineBatchSuccess: null })),
      { message: "headroom comparison is missing baseline batch-success evidence" });
    assert.throws(() => evaluateHeadroomAcceptance(view({ aggregate: null })), { message: "headroom comparison is missing baseline batch-success evidence" });
  });
});
