import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HYPOTHESIS_THRESHOLDS } from "../demo/local-contention-lib.ts";
import { localContentionSeedProof } from "../demo/local-contention-proof-lib.ts";
import { aggregateArmClass, compareLocalContention, localContentionProof } from "../demo/local-contention-sweep-proof-lib.ts";
import type { SeedVerdict } from "../demo/local-contention-sweep-proof-lib.ts";
import type { ContentionComparison } from "../types/local-contention.ts";
import { armResult, loadSummary, passingSeed, seedArms } from "./contention-support.ts";

describe("compareLocalContention", () => {
  test("reads both hypotheses off the two fixed windows of one seed", () => {
    const arms = seedArms();
    const comparison = compareLocalContention(arms);
    assert.deepEqual([comparison.traceHashMatches, comparison.traceHash], [true, "trace-hash"]);
    // H1: one more SLO-good interactive completion in the 25 s contention window than the control arm.
    assert.equal(comparison.interactiveSloGoodputDeltaRpsVsDirect, 0.04);
    // H2: batch completions while the interactive floor was idle, against the static partition.
    assert.equal(comparison.batchBorrowWindowRatioVsStatic, 3);
    assert.deepEqual([comparison.interactiveTtftP95RatioVsDirect, comparison.interactiveGoodputRatioVsDirect], [0.05, 3]);
    assert.deepEqual(comparison.batchBorrowWindowCompleted, { direct: 4, static: 2, moflux: 6 });
    assert.deepEqual(comparison.interactiveContentionTtftP95Ms, { direct: 6_000, static: 500, moflux: 300 });
    assert.deepEqual(comparison.interactiveContentionGoodputRps, { direct: 0.1, static: 0.25, moflux: 0.3 });
    assert.deepEqual(comparison.interactiveContentionSloGoodputRps, { direct: 0, static: 0.04, moflux: 0.04 });
    // Each arm's classes are carried as they were given.
    assert.equal(comparison.interactive.moflux, arms.moflux.classes.interactive);
    assert.equal(comparison.batch.static, arms.static.classes.batch);
    assert.deepEqual(Object.keys(comparison), ["traceHashMatches", "traceHash", "interactive", "batch", "interactiveTtftP95RatioVsDirect", "interactiveGoodputRatioVsDirect",
      "interactiveSloGoodputDeltaRpsVsDirect", "batchBorrowWindowRatioVsStatic", "batchBorrowWindowCompleted", "interactiveContentionTtftP95Ms",
      "interactiveContentionGoodputRps", "interactiveContentionSloGoodputRps"]);
    assert.ok(Object.isFrozen(comparison) && Object.isFrozen(comparison.interactive) && Object.isFrozen(comparison.batchBorrowWindowCompleted));
  });

  test("arms that replayed different traces, or name none, are not one experiment", () => {
    const arms = seedArms();
    const mixed = compareLocalContention({ ...arms, moflux: armResult(loadSummary(), "another-trace") });
    assert.deepEqual([mixed.traceHashMatches, mixed.traceHash], [false, null]);
    const unnamed = compareLocalContention({ direct: { classes: arms.direct.classes }, moflux: { classes: arms.moflux.classes } });
    assert.deepEqual([unnamed.traceHashMatches, unnamed.traceHash], [false, undefined]);
  });

  test("a reading that needs a missing arm or an empty distribution is unknown, not zero", () => {
    const { moflux, direct } = seedArms();
    const alone = compareLocalContention({ moflux });
    assert.deepEqual([alone.interactiveTtftP95RatioVsDirect, alone.interactiveGoodputRatioVsDirect, alone.interactiveSloGoodputDeltaRpsVsDirect, alone.batchBorrowWindowRatioVsStatic],
      [null, null, null, null]);
    assert.deepEqual([alone.batchBorrowWindowCompleted, alone.interactive, alone.traceHashMatches], [{ moflux: 6 }, { moflux: moflux.classes.interactive }, true]);
    // A control arm that completed nothing in the window has no tail to divide by.
    const silent = { ...direct, classes: { ...direct.classes, interactive: { windows: { contention: { completed: 0, goodputRps: 0, sloGoodputRps: 0, ttftP95Ms: null } } } } };
    const comparison = compareLocalContention({ direct: silent, moflux, static: { classes: { batch: { windows: { borrow: { completed: 0 } } } } } });
    assert.deepEqual([comparison.interactiveTtftP95RatioVsDirect, comparison.interactiveGoodputRatioVsDirect, comparison.interactiveSloGoodputDeltaRpsVsDirect,
      comparison.batchBorrowWindowRatioVsStatic], [null, null, 0.04, null]);
    assert.deepEqual(compareLocalContention({ direct: null }).interactive, { direct: null });
    assert.deepEqual(compareLocalContention({ direct: null }).batchBorrowWindowCompleted, { direct: 0 });
  });
});

const seedProof = () => localContentionSeedProof(passingSeed());
const comparisonOf = (change: ContentionComparison = {}): ContentionComparison => ({ ...passingSeed().comparison, ...change });
const SEEDS = [1, 2, 3, 4, 5];
const sweep = (change: Partial<Parameters<typeof localContentionProof>[0]> = {}) => localContentionProof({
  seeds: SEEDS, seedProofs: SEEDS.map(seedProof), comparisons: SEEDS.map(() => comparisonOf()), requiredSeeds: 5, ...change,
});
/** A seed's verdict with some of its safety gates failed. */
const unsafe = (...gates: (keyof SeedVerdict["safety"])[]): SeedVerdict => {
  const proof = seedProof();
  return { passed: false, safety: { ...proof.safety, ...Object.fromEntries(gates.map((name) => [name, { passed: false }])) } };
};

describe("localContentionProof", () => {
  test("a sweep of valid, safe seeds on which lending helped both classes passes every hypothesis", () => {
    const proof = sweep();
    assert.deepEqual([proof.passed, proof.failed], [true, []]);
    assert.deepEqual(proof.hypotheses, { h1: true, h2: true, h3: true, h4a: true, h4b: true, h4: true });
    assert.deepEqual(Object.keys(proof.checks), ["enoughSeeds", "everySeedValidAndSafe", "h1InteractivePreserved", "h2BatchBorrowedIdleCapacity",
      "h3ProtectedFloorNeverViolated", "h4aNoUnsafeCapacityTransfer", "h4bNoBorrowingAfterProtectedDemandReturn"]);
    assert.deepEqual(proof.checks.h1InteractivePreserved.observed, { sloGoodputDeltaRpsMedian: 0.04, descriptiveTtftP95RatioMedian: 0.05, descriptiveGoodputRatioMedian: 3 });
    assert.deepEqual(proof.checks.h1InteractivePreserved.threshold, { sloGoodputDeltaMinRps: 0.04, ttftSloMs: 5_000, latencySloMs: 30_000 });
    assert.deepEqual([proof.checks.h2BatchBorrowedIdleCapacity.observed, proof.checks.h2BatchBorrowedIdleCapacity.threshold], [{ batchBorrowRatioMedian: 3 }, 1.2]);
    assert.deepEqual([proof.checks.enoughSeeds.observed, proof.checks.enoughSeeds.threshold, proof.checks.everySeedValidAndSafe.observed, proof.checks.everySeedValidAndSafe.threshold],
      [5, 5, 5, 5]);
    assert.equal(proof.thresholds, HYPOTHESIS_THRESHOLDS);
    assert.deepEqual(proof.sampleCounts, { seeds: 5, ttftRatioSamples: 5, goodputRatioSamples: 5, sloGoodputDeltaSamples: 5, batchBorrowRatioSamples: 5 });
    assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.hypotheses) && Object.isFrozen(proof.checks) && Object.isFrozen(proof.sampleCounts));
  });

  test("H1 fails when the median seed gained less than one SLO-good completion per window", () => {
    const flat = sweep({ comparisons: SEEDS.map(() => comparisonOf({ interactiveSloGoodputDeltaRpsVsDirect: 0.03 })) });
    assert.deepEqual([flat.passed, flat.hypotheses.h1, flat.hypotheses.h2, flat.failed.map((entry) => entry.gate)], [false, false, true, ["h1InteractivePreserved"]]);
    // The verdict is the median's: two flat seeds of five do not fail it, three do.
    const deltas = (values: number[]) => sweep({ comparisons: values.map((value) => comparisonOf({ interactiveSloGoodputDeltaRpsVsDirect: value })) }).hypotheses.h1;
    assert.deepEqual([deltas([0, 0, 0.04, 0.04, 0.08]), deltas([0, 0, 0, 0.04, 0.08])], [true, false]);
  });

  test("H2 fails when lending completed less than a fifth more batch work than the static partition", () => {
    const noGain = sweep({ comparisons: SEEDS.map(() => comparisonOf({ batchBorrowWindowRatioVsStatic: 1.19 })) });
    assert.deepEqual([noGain.hypotheses.h2, noGain.hypotheses.h1, noGain.failed.map((entry) => entry.gate)], [false, true, ["h2BatchBorrowedIdleCapacity"]]);
    assert.equal(sweep({ comparisons: SEEDS.map(() => comparisonOf({ batchBorrowWindowRatioVsStatic: 1.2 })) }).hypotheses.h2, true);
  });

  test("a reading no seed could give fails its hypothesis and is left out of the medians", () => {
    const proof = sweep({ comparisons: [comparisonOf({ interactiveTtftP95RatioVsDirect: null, interactiveGoodputRatioVsDirect: null }),
      ...[2, 3, 4, 5].map(() => comparisonOf({ interactiveSloGoodputDeltaRpsVsDirect: null, batchBorrowWindowRatioVsStatic: null }))] });
    assert.deepEqual(proof.sampleCounts, { seeds: 5, ttftRatioSamples: 4, goodputRatioSamples: 4, sloGoodputDeltaSamples: 1, batchBorrowRatioSamples: 1 });
    assert.deepEqual([proof.hypotheses.h1, proof.hypotheses.h2], [true, true]);
    const none = sweep({ comparisons: SEEDS.map(() => comparisonOf({ interactiveSloGoodputDeltaRpsVsDirect: null, batchBorrowWindowRatioVsStatic: null })) });
    assert.deepEqual([none.hypotheses.h1, none.hypotheses.h2, none.checks.h1InteractivePreserved.observed.sloGoodputDeltaRpsMedian,
      none.checks.h2BatchBorrowedIdleCapacity.observed.batchBorrowRatioMedian], [false, false, null, null]);
  });

  test("a sweep has to carry the seeds it claims, and one invalid or unsafe seed fails it", () => {
    const short = sweep({ requiredSeeds: 6 });
    assert.deepEqual([short.passed, short.failed.map((entry) => [entry.gate, entry.observed, entry.threshold])], [false, [["enoughSeeds", 5, 6]]]);
    // One seed is enough unless the caller asks for more.
    assert.equal(localContentionProof({ seeds: [1], seedProofs: [seedProof()], comparisons: [comparisonOf()] }).passed, true);
    const invalid = sweep({ seedProofs: [...[1, 2, 3, 4].map(seedProof), { ...seedProof(), passed: false }] });
    assert.deepEqual([invalid.failed.map((entry) => [entry.gate, entry.observed, entry.threshold]), invalid.hypotheses.h3], [[["everySeedValidAndSafe", 4, 5]], true]);
    const empty = localContentionProof({ seeds: [], seedProofs: [], comparisons: [], requiredSeeds: 0 });
    assert.deepEqual(empty.failed.map((entry) => entry.gate), ["everySeedValidAndSafe", "h1InteractivePreserved", "h2BatchBorrowedIdleCapacity"]);
  });

  test("H3 is the protected floor: no unlent slice lent, and every lent floor restored", () => {
    for (const name of ["noUnlentFloorViolations", "everyLentFloorRestored"] as const) {
      const proof = sweep({ seedProofs: [unsafe(name), ...[2, 3, 4, 5].map(seedProof)] });
      assert.deepEqual([proof.hypotheses.h3, proof.checks.h3ProtectedFloorNeverViolated.observed, proof.checks.h3ProtectedFloorNeverViolated.threshold], [false, 4, 5]);
    }
  });

  test("H4a is about what was transferred, H4b about when it was borrowed, and each names its own failure", () => {
    const transfer = ["noUnsafeHandoff", "handoffProofComplete", "noUnlentFloorViolations", "noClassCeilingViolations", "noCeilingOverAllocation", "noPoolOverAllocation",
      "noFloorSumOverAllocation"] as const;
    for (const name of transfer) {
      const { hypotheses, checks } = sweep({ seedProofs: [unsafe(name), ...[2, 3, 4, 5].map(seedProof)] });
      assert.deepEqual([name, hypotheses.h4a, hypotheses.h4, checks.h4aNoUnsafeCapacityTransfer.observed], [name, false, false, 4]);
      // An unlent slice that was lent is a floor violation too; nothing else here touches the timing gate.
      assert.equal(hypotheses.h4b, true);
    }
    for (const name of ["noBorrowGrowthAfterDemandReturn", "borrowOrderingProofComplete", "everyLentFloorRestored"] as const) {
      const { hypotheses, checks } = sweep({ seedProofs: [unsafe(name), ...[2, 3, 4, 5].map(seedProof)] });
      assert.deepEqual([name, hypotheses.h4b, hypotheses.h4a, hypotheses.h4, checks.h4bNoBorrowingAfterProtectedDemandReturn.observed], [name, false, true, false, 4]);
    }
  });
});

describe("aggregateArmClass", () => {
  test("reports each reading's median with its range and its sample count, and sums the counters", () => {
    const rows = [300, 500, 6_000].map((ttftContention) => armResult(loadSummary({ ttftContention })).classes.interactive);
    const aggregate = aggregateArmClass(rows);
    assert.deepEqual([aggregate.logicalTotal, aggregate.successTotal, aggregate.promptTokensTotal, aggregate.completionTokensTotal, aggregate.totalTokensTotal,
      aggregate.rejectedAdmissionsTotal], [60, 54, 5_820, 1_728, 7_548, 6]);
    assert.deepEqual([aggregate.deadlineAbandonmentsTotal, aggregate.tornStreamsTotal, aggregate.serverErrorsTotal, aggregate.drainTimeoutCensoredTotal], [0, 0, 0, 0]);
    assert.deepEqual(aggregate.successRate, { median: 0.9, min: 0.9, max: 0.9, n: 3 });
    assert.deepEqual(aggregate.contentionWindowTtftP95Ms, { median: 500, min: 300, max: 6_000, n: 3 });
    assert.deepEqual(aggregate.ttftP95Ms, { median: 500, min: 300, max: 6_000, n: 3 });
    assert.deepEqual(aggregate.ttftP50Ms, { median: 100, min: 100, max: 100, n: 3 });
    assert.deepEqual([aggregate.latencyP50Ms.median, aggregate.latencyP95Ms.median, aggregate.goodputRps.median], [900, 1_200, 0.2]);
    // The 6 s tail is over the objective, so that seed has no SLO-good contention work.
    assert.deepEqual(aggregate.contentionWindowSloGoodputRps, { median: 0.04, min: 0, max: 0.04, n: 3 });
    assert.deepEqual([aggregate.contentionWindowCompleted.median, aggregate.contentionWindowGoodputRps.median, aggregate.borrowWindowCompleted, aggregate.idleWindowTtftP95Ms],
      [9, 0.3, { median: 0, min: 0, max: 0, n: 3 }, { median: 120, min: 120, max: 120, n: 3 }]);
    assert.ok(Object.isFrozen(aggregate) && Object.isFrozen(aggregate.successRate));
  });

  test("a reading a seed could not give is left out of that reading's count, and counted nowhere as zero", () => {
    const aggregate = aggregateArmClass([{ logical: 4, success: 2, successRate: 0.5, ttftMs: { p50: null, p95: 80 }, windows: { borrow: null } }, { logical: 3, success: 0, successRate: null }]);
    assert.deepEqual([aggregate.logicalTotal, aggregate.successTotal, aggregate.successRate], [7, 2, { median: 0.5, min: 0.5, max: 0.5, n: 1 }]);
    assert.deepEqual([aggregate.ttftP50Ms, aggregate.ttftP95Ms, aggregate.borrowWindowCompleted],
      [{ median: null, min: null, max: null, n: 0 }, { median: 80, min: 80, max: 80, n: 1 }, { median: null, min: null, max: null, n: 0 }]);
  });

  test("no rows is no readings", () => {
    const none = aggregateArmClass([]);
    assert.deepEqual([none.logicalTotal, none.successRate, none.latencyP95Ms], [0, { median: null, min: null, max: null, n: 0 }, { median: null, min: null, max: null, n: 0 }]);
  });
});
