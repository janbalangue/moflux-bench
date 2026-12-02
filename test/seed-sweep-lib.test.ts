import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { armMetrics } from "../demo/arm-metrics-lib.ts";
import {
  LOADGEN_PERCENTILE_SCOPE,
  buildSweepSummary,
  median,
  parseSeedSpec,
  percentileScope,
  runtimeLabel,
  summarize,
  sweepPercentileScope,
  sweepRuntime,
} from "../demo/seed-sweep-lib.ts";
import type { SweepArmSummary, SweepRecord } from "../types/sweep.ts";
import { HEADROOM_28_4, adaptiveArm, adaptiveCapacity, adaptiveLending, armSummary, classSummary, mofluxRecords, safeHandoff, scenario } from "./sweep-support.ts";

const stat = (n: number, medianValue: number, min: number, max: number) => ({ n, median: medianValue, min, max });
const comparison = (goodput: number, baseline429s: number) => ({ metrics: {
  interactiveSuccessPercentagePointChange: 25, interactiveGoodputChangePercent: goodput, upstream429Baseline: baseline429s, upstream429Moflux: 0,
} });

/** Two seeds of a paired sweep. MoFlux is better on both, and the two seeds differ in every number. */
const paired = (): SweepRecord[] => [
  { seed: 1, baseline: armSummary(1, { successRate: 0.5, success: 5, p50: 1000, p95: 2000, upstream429s: 10, refunded: 0 }),
    moflux: armSummary(1, { successRate: 0.75, success: 15, refunded: 250 }),
    comparison: comparison(40, 10), scenario: scenario(1), arms: { baseline: "results/a.json", moflux: "results/b.json" } },
  { seed: 2, baseline: armSummary(2, { successRate: 0.75, success: 10, p50: 1100, p95: 2200, upstream429s: 12, refunded: 0 }),
    moflux: armSummary(2, { successRate: 1, success: 20, p50: 900, p95: 1350, refunded: 500 }),
    comparison: comparison(30, 12), scenario: scenario(2), arms: { baseline: "results/c.json", moflux: "results/d.json" } },
];
const sweep = (records: SweepRecord[], seeds = records.map((record) => record.seed)) => buildSweepSummary({ mode: "compare", fault: false, seeds, records });
const changed = (change: (second: SweepRecord) => SweepRecord) => () => { const [first, second] = paired(); return sweep([first, change(second)]); };
const mofluxOf = (record: SweepRecord, change: Partial<SweepArmSummary>): SweepRecord => ({ ...record, moflux: { ...armSummary(record.seed), ...record.moflux, ...change } });

describe("seeds and statistics", () => {
  test("a seed specification lists seeds and ranges, once each and in the order given", () => {
    assert.deepEqual(parseSeedSpec("1-5"), [1, 2, 3, 4, 5]);
    assert.deepEqual(parseSeedSpec("1-3,7,3"), [1, 2, 3, 7]);
    assert.deepEqual(parseSeedSpec(" 4 , 2 ,,"), [4, 2]);
    assert.deepEqual(parseSeedSpec("0"), [0]);
    assert.deepEqual(parseSeedSpec("007"), [7]);
    assert.deepEqual(parseSeedSpec(12), [12]);
    assert.deepEqual(parseSeedSpec("5-5"), [5]);
    assert.equal(parseSeedSpec("1-20").length, 20);
  });

  test("refuses a specification it cannot run", () => {
    for (const empty of ["", "   ", null, undefined]) assert.throws(() => parseSeedSpec(empty), { message: "seed specification must not be empty" });
    assert.throws(() => parseSeedSpec(",,"), { message: "at least one seed is required" });
    assert.throws(() => parseSeedSpec("3-1"), { message: "descending seed range is not supported: 3-1" });
    assert.throws(() => parseSeedSpec("0-100"), { message: "seed range is too large: 0-100" });
    assert.throws(() => parseSeedSpec("1-21"), { message: "refusing to run 21 seeds; the maximum is 20" });
    assert.throws(() => parseSeedSpec("1,2,x"), { message: "invalid seed: x" });
    for (const invalid of ["-1", "1.5", "1-2-3", "1 2"]) assert.throws(() => parseSeedSpec(invalid), { message: `invalid seed: ${invalid}` });
    assert.throws(() => parseSeedSpec("9007199254740993"), { message: "seeds must be non-negative safe integers" });
  });

  test("the median is the middle value, or the mean of the middle two", () => {
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([4, 1, 2, 3]), 2.5);
    assert.equal(median([7]), 7);
    assert.equal(median([]), null);
    const values = [3, 1, 2];
    median(values);
    assert.deepEqual(values, [3, 1, 2]);
  });

  test("a summary covers the values that are numbers, or text that reads as one", () => {
    assert.deepEqual(summarize([3, 1, 2]), stat(3, 2, 1, 3));
    assert.deepEqual(summarize([null, undefined, "", "4", 4.5, "x", Number.NaN, Infinity, 2]), stat(3, 4, 2, 4.5));
    assert.deepEqual(summarize([true, false]), stat(2, 0.5, 0, 1));
    assert.deepEqual(summarize([0]), stat(1, 0, 0, 0));
    assert.equal(summarize([]), null);
    assert.equal(summarize([null, undefined, "", "n/a"]), null);
  });
});

describe("what every seed of a sweep has to share", () => {
  const runtime = (tyr: string, latchflo = "0.20.0") => ({ tyr: { version: tyr }, latchflo: { version: latchflo } });

  test("a runtime is named by its Tyr and Latchflo versions", () => {
    assert.equal(runtimeLabel(runtime("0.35.0")), "Tyr 0.35.0 / Latchflo 0.20.0");
    assert.equal(runtimeLabel({ tyr: {}, latchflo: null }), "Tyr unknown / Latchflo unknown");
    assert.equal(runtimeLabel(null), "Tyr unknown / Latchflo unknown");
    assert.equal(runtimeLabel(undefined), "Tyr unknown / Latchflo unknown");
  });

  test("the runtime is the one every MoFlux arm ran on, and null when none says", () => {
    const first = runtime("0.35.0");
    assert.equal(sweepRuntime([{ seed: 1 }, { seed: 2, moflux: { runtime: first } }, { seed: 3, moflux: { runtime: runtime("0.35.0") } }]), first);
    assert.equal(sweepRuntime([{ seed: 1 }, { seed: 2, moflux: {} }, { seed: 3, moflux: null }]), null);
    assert.equal(sweepRuntime([]), null);
    assert.throws(() => sweepRuntime([{ seed: 1, moflux: { runtime: first } }, { seed: 2, moflux: { runtime: runtime("0.34.0") } }]),
      { message: "seed 2 ran MoFlux on Tyr 0.34.0 / Latchflo 0.20.0, not Tyr 0.35.0 / Latchflo 0.20.0 like the seeds before it" });
    assert.throws(() => sweepRuntime([{ seed: 1, moflux: { runtime: first } }, { seed: 2, moflux: { runtime: { ...first, latchflo: { version: "0.20.0", image: "other" } } } }]),
      { message: "seed 2 ran MoFlux on Tyr 0.35.0 / Latchflo 0.20.0, not Tyr 0.35.0 / Latchflo 0.20.0 like the seeds before it" });
  });

  test("a summary that does not say what its percentiles cover took them from the rolling window", () => {
    assert.equal(LOADGEN_PERCENTILE_SCOPE, "run");
    assert.equal(percentileScope({ percentileScope: "run" }), "run");
    assert.equal(percentileScope({}), "rolling-window");
    assert.equal(percentileScope({ percentileScope: null }), "rolling-window");
    assert.equal(percentileScope(null), "rolling-window");
    assert.equal(percentileScope(undefined), "rolling-window");
  });

  test("the percentile scope is the one every arm of every seed reported", () => {
    const run = { percentileScope: "run" };
    assert.equal(sweepPercentileScope([{ seed: 1, baseline: run, moflux: run, controlArms: { redis: run, staticCap: null } }, { seed: 2, moflux: run }]), "run");
    assert.equal(sweepPercentileScope([{ seed: 1, baseline: {}, moflux: {} }]), "rolling-window");
    assert.equal(sweepPercentileScope([{ seed: 1 }, { seed: 2, controlArms: null }]), null);
    assert.equal(sweepPercentileScope([]), null);
    assert.throws(() => sweepPercentileScope([{ seed: 1, baseline: run }, { seed: 2, baseline: run, moflux: { arm: "moflux-enforce" } }]),
      { message: "seed 2 arm moflux-enforce reported rolling-window percentiles, not run like the arms before it" });
    assert.throws(() => sweepPercentileScope([{ seed: 3, moflux: {}, controlArms: { redis: run } }]),
      { message: "seed 3 arm unknown reported run percentiles, not rolling-window like the arms before it" });
  });
});

describe("buildSweepSummary", () => {
  test("a paired sweep reports each arm and their comparison across seeds", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
    const records = paired();
    const { runs, aggregate, ...top } = sweep(records);
    assert.deepEqual(top, {
      schemaVersion: 10, generatedAt: "2026-11-30T12:00:00.000Z", kind: "paired-seed-sweep", mode: "compare", fault: false, seeds: [1, 2],
      scenarioTemplate: { workload: { durationMs: 10_000, interactiveRps: 6 }, provider: { api: "anthropic", envelope: 32, sigma: 0.25 }, routing: null },
      capacityPolicy: {
        profile: null, policy: "interactive-first-static", batchFloorPercent: null, batchConcurrencySlots: 1, interactiveConcurrencySlots: 31,
        batchConcurrencyPercent: 3.125, batchTokenPercent: 25, envelope: 32, tokenBudget: 40_000, capacityGroup: null, demandPolicy: null,
        pools: [{ name: "sim-interactive" }, { name: "sim-batch" }],
      },
      runtime: null, percentileScope: "rolling-window",
      headroomPolicy: { enabled: false, lenderPool: null, config: null,
        evidence: { seeds: 2, controllerObservedSeeds: 0, dataPlaneObservedSeeds: 0, jointlyObservedSeeds: 0, exercised: false, exercisedOnEverySeed: false } },
      adaptiveProof: null, controlArms: [], tokenAwareness: { baseline: null, moflux: null },
    });
    assert.deepEqual(runs.map((run) => run.seed), [1, 2]);
    assert.deepEqual(runs[0], {
      seed: 1, scenario: scenario(1), arms: { baseline: "results/a.json", moflux: "results/b.json" }, metrics: comparison(40, 10).metrics,
      tokenAccounting: records[0].moflux?.tokenAccounting, lending: null, mofluxMetrics: armMetrics(armSummary(1, { successRate: 0.75, success: 15, refunded: 250 })),
    });
    assert.deepEqual(Object.keys(aggregate), ["arms", "paired", "versusBaseline", "mofluxVersus", "tokenAccounting", "lending"]);
    assert.deepEqual(Object.keys(aggregate.arms), ["baseline", "moflux"]);
    const { baseline, moflux } = aggregate.arms;
    assert.deepEqual([baseline?.interactiveSuccessRate, baseline?.interactiveGoodputRps, baseline?.interactiveP95Ms, baseline?.interactiveTailRatio, baseline?.upstream429s],
      [stat(2, 0.625, 0.5, 0.75), stat(2, 0.75, 0.5, 1), stat(2, 2100, 2000, 2200), stat(2, 2, 2, 2), stat(2, 11, 10, 12)]);
    assert.deepEqual([moflux?.interactiveSuccessRate, moflux?.interactiveGoodputRps, moflux?.interactiveP95Ms, moflux?.interactiveTailRatio, moflux?.upstream429s],
      [stat(2, 0.875, 0.75, 1), stat(2, 1.75, 1.5, 2), stat(2, 1275, 1200, 1350), stat(2, 1.5, 1.5, 1.5), stat(2, 0, 0, 0)]);
    // A metric no seed recorded has no summary, and every metric of an arm has an entry.
    assert.deepEqual([baseline?.borrowedSlots, baseline?.peakActive], [null, stat(2, 32, 32, 32)]);
    assert.equal(Object.keys(baseline ?? {}).length, 77);
    assert.deepEqual(aggregate.paired, {
      interactiveSuccessPercentagePointChange: stat(2, 25, 25, 25), interactiveGoodputChangePercent: stat(2, 35, 30, 40),
      upstream429Baseline: stat(2, 11, 10, 12), upstream429Moflux: stat(2, 0, 0, 0),
    });
    assert.deepEqual(aggregate.tokenAccounting, {
      totalReserved: stat(2, 1000, 1000, 1000), totalConsumed: stat(2, 625, 500, 750), totalRefunded: stat(2, 375, 250, 500), grossRecoveryRate: stat(2, 0.375, 0.25, 0.5),
      progressiveEarlyReleaseRate: stat(2, 0.5, 0.5, 0.5), progressiveConfiguration: { enabled: true, updateStepTokens: 256, outputSafetyMarginTokens: 256 },
    });
    assert.deepEqual([aggregate.versusBaseline, aggregate.mofluxVersus, aggregate.lending], [null, null, null]);
  });

  test("a sweep of one policy has no baseline, no comparison and, without a scenario, no template", () => {
    const records: SweepRecord[] = [{ seed: 4, moflux: { classes: { interactive: classSummary(), batch: classSummary() } } }];
    const summary = buildSweepSummary({ mode: "moflux", fault: 1, seeds: [4], records });
    assert.deepEqual([summary.kind, summary.mode, summary.fault, summary.scenarioTemplate, summary.capacityPolicy, summary.headroomPolicy, summary.adaptiveProof],
      ["seed-sweep", "moflux", true, null, null, null, null]);
    assert.deepEqual([summary.aggregate.arms.baseline, summary.aggregate.paired, summary.aggregate.tokenAccounting, summary.aggregate.lending], [null, null, null, null]);
    assert.deepEqual(summary.runs[0], { seed: 4, scenario: undefined, arms: undefined, metrics: null, tokenAccounting: null, lending: null,
      mofluxMetrics: armMetrics({ classes: { interactive: classSummary(), batch: classSummary() } }) });
    assert.equal(buildSweepSummary({ mode: "baseline", seeds: [4], records: [{ seed: 4, baseline: armSummary(4) }] }).fault, false);
  });

  test("an arm that ran on every seed is aggregated, and compared with the baseline and with MoFlux", () => {
    const records = paired().map((record): SweepRecord => ({
      ...record,
      controlArms: { staticCap: armSummary(record.seed, { successRate: 0.5, p95: 1600 }), redis: armSummary(record.seed, { successRate: 0.25 * record.seed, p95: 3000 }) },
      armComparisons: {
        versusBaseline: { staticCap: { interactiveSuccessPercentagePointChange: 10 * record.seed }, redis: { interactiveSuccessPercentagePointChange: -5 }, moflux: { interactiveSuccessPercentagePointChange: 25 } },
        mofluxVersus: { staticCap: { interactiveTtftP95ChangePercent: -20 * record.seed }, redis: { interactiveP95LatencyChangePercent: 5, note: "text" } },
      },
    }));
    const summary = sweep(records);
    assert.deepEqual(summary.controlArms, ["staticCap", "redis"]);
    assert.deepEqual(Object.keys(summary.aggregate.arms), ["baseline", "staticCap", "redis", "moflux"]);
    assert.deepEqual([summary.aggregate.arms.staticCap?.interactiveP95Ms, summary.aggregate.arms.redis?.interactiveSuccessRate], [stat(2, 1600, 1600, 1600), stat(2, 0.375, 0.25, 0.5)]);
    assert.deepEqual(summary.aggregate.versusBaseline, {
      staticCap: { interactiveSuccessPercentagePointChange: stat(2, 15, 10, 20) },
      redis: { interactiveSuccessPercentagePointChange: stat(2, -5, -5, -5) },
      moflux: { interactiveSuccessPercentagePointChange: stat(2, 25, 25, 25) },
    });
    assert.deepEqual(summary.aggregate.mofluxVersus, {
      staticCap: { interactiveTtftP95ChangePercent: stat(2, -30, -40, -20) },
      redis: { interactiveP95LatencyChangePercent: stat(2, 5, 5, 5), note: null },
    });
    assert.deepEqual(Object.keys(summary.tokenAwareness), ["baseline", "staticCap", "redis", "moflux"]);

    // An arm missing on one seed is dropped, so no aggregate mixes sample sizes. A comparison missing on one seed covers the others.
    const [first, second] = records;
    const partial = sweep([first, { ...second, controlArms: { staticCap: second.controlArms?.staticCap }, armComparisons: { versusBaseline: { staticCap: null }, mofluxVersus: null } }]);
    assert.deepEqual(partial.controlArms, ["staticCap"]);
    assert.deepEqual(Object.keys(partial.aggregate.arms), ["baseline", "staticCap", "moflux"]);
    assert.deepEqual(partial.aggregate.versusBaseline, {
      staticCap: { interactiveSuccessPercentagePointChange: stat(1, 10, 10, 10) }, moflux: { interactiveSuccessPercentagePointChange: stat(1, 25, 25, 25) } });
    assert.deepEqual(partial.aggregate.mofluxVersus, { staticCap: { interactiveTtftP95ChangePercent: stat(1, -20, -20, -20) } });
  });

  test("says for each arm on how many seeds its token budget refused anything", () => {
    const limited = (seed: number, budgetLimited: number | undefined): SweepArmSummary => {
      const arm = armSummary(seed);
      return { ...arm, classes: { ...arm.classes, interactive: { ...arm.classes.interactive, bindingConstraint: { budgetLimited, concurrencyLimited: 25 } } } };
    };
    const records = paired().map((record): SweepRecord => ({
      ...record,
      moflux: { ...limited(record.seed, record.seed === 1 ? 15 : 0), tokenAccounting: record.moflux?.tokenAccounting },
      controlArms: { redis: limited(record.seed, 4 * record.seed), staticCap: limited(record.seed, undefined) },
    }));
    assert.deepEqual(sweep(records).tokenAwareness, {
      baseline: null,
      redis: { seeds: 2, seedsExercised: 2, totalBudgetLimitedRejects: 12, exercisedTokenAwareness: true, exercisedOnEverySeed: true },
      staticCap: { seeds: 2, seedsExercised: 0, totalBudgetLimitedRejects: 0, exercisedTokenAwareness: false, exercisedOnEverySeed: false },
      moflux: { seeds: 2, seedsExercised: 1, totalBudgetLimitedRejects: 15, exercisedTokenAwareness: true, exercisedOnEverySeed: false },
    });
  });

  test("an adaptive sweep carries its proof and what lending and the handoff showed across seeds", () => {
    const records = mofluxRecords([1, 2], (seed) => adaptiveArm(seed, seed === 1 ? {} : { lending: adaptiveLending(safeHandoff({
      handoffDurationMs: 650, demandToDrainStartMs: 300, drainStartToAcknowledgedMs: 250, acknowledgedToCommitMs: 100, committedBeforeLeaseExpiry: true,
      commitToFirstBatchAdmissionMinMs: 70, commitToFirstBatchAdmissionMaxMs: 250, demandToFirstBatchAdmissionMinMs: 700, demandToFirstBatchAdmissionMaxMs: 900,
      commitToFirstBatchResponseHeadersMs: 350, demandToFirstBatchResponseHeadersMs: 1100, leaseTimeAvoidedMs: 400, predecessorLeaseLeadMs: 400, safetyTimeRemainingMs: 59_100,
    }), { restorationDurationMs: 900, dataPlaneFloorRestored: false }) }));
    const summary = buildSweepSummary({ mode: "moflux", fault: false, seeds: [1, 2], records });
    assert.equal(summary.capacityPolicy?.profile, "adaptive-28-4");
    assert.deepEqual([summary.adaptiveProof?.passed, summary.adaptiveProof?.passedSeeds, summary.adaptiveProof?.proofContext], [true, 2, "default"]);
    assert.equal(summary.runs[1].lending, records[1].moflux?.lending);
    assert.deepEqual(summary.aggregate.lending, {
      borrowedSlots: stat(2, 4, 4, 4), occupancyObservedSeeds: 2, controllerObservedSeeds: 2, headroomObservedSeeds: 0, dataPlaneHeadroomObservedSeeds: 0,
      floorRestoredSeeds: 2, controllerFloorRestoredSeeds: 2, dataPlaneFloorRestoredSeeds: 1, duplicateDrainAckEvents: null,
      floorRestorationDurationMs: stat(2, 700, 500, 900), batchFloorAdmissionGapMinMs: stat(2, 50, 50, 50), batchFloorAdmissionGapMaxMs: stat(2, 150, 150, 150),
      batchFloorResponseHeadersGapMs: stat(2, 750, 750, 750), batchFloorFirstSuccessGapMs: null,
      handoffObservedSeeds: 2, safeHandoffSeeds: 2, commitBeforeAdmissionSeeds: 2, exactAdmissionProofSeeds: 2, exactAdmissionProvenanceCompleteSeeds: 2,
      handoffWithinSafetyDeadlineSeeds: 2, handoffBeatLeaseExpirySeeds: 1, noAppliedOverallocationSeeds: 2,
      handoffDurationMs: stat(2, 550, 450, 650), demandToDrainStartMs: stat(2, 200, 100, 300), drainStartToAcknowledgedMs: stat(2, 200, 150, 250),
      acknowledgedToCommitMs: stat(2, 150, 100, 200), commitToFirstBatchAdmissionMinMs: stat(2, 60, 50, 70), commitToFirstBatchAdmissionMaxMs: stat(2, 200, 150, 250),
      demandToFirstBatchAdmissionMinMs: stat(2, 600, 500, 700), demandToFirstBatchAdmissionMaxMs: stat(2, 750, 600, 900),
      commitToFirstBatchResponseHeadersMs: stat(2, 300, 250, 350), demandToFirstBatchResponseHeadersMs: stat(2, 900, 700, 1100),
      leaseTimeAvoidedMs: stat(2, 200, 0, 400), predecessorLeaseLeadMs: stat(2, 100, -200, 400), safetyTimeRemainingMs: stat(2, 59_200, 59_100, 59_300),
    });
    // Without a proven admission on one seed, that seed is not counted and the proof fails.
    const unproven = mofluxRecords([1, 2], (seed) => adaptiveArm(seed, seed === 1 ? {} : { lending: adaptiveLending(safeHandoff({ admissionOrderingStatus: "inconclusive" })) }));
    const failed = buildSweepSummary({ mode: "moflux", seeds: [1, 2], records: unproven });
    assert.deepEqual([failed.adaptiveProof?.passed, failed.aggregate.lending?.exactAdmissionProofSeeds, failed.aggregate.lending?.exactAdmissionProvenanceCompleteSeeds], [false, 1, 2]);
  });

  test("the proof context reaches the proof, and only the two known contexts are accepted", () => {
    const neverIdle = mofluxRecords([1], (seed) => adaptiveArm(seed, { lending: { ...adaptiveLending(), idleWindow: { borrowed: false, borrowedSlots: 0 } } }));
    assert.equal(buildSweepSummary({ mode: "moflux", seeds: [1], records: neverIdle }).adaptiveProof?.passed, false);
    const compare = buildSweepSummary({ mode: "moflux", seeds: [1], records: neverIdle, adaptiveProofContext: "headroom-compare" });
    assert.deepEqual([compare.adaptiveProof?.passed, compare.adaptiveProof?.proofContext], [true, "headroom-compare"]);
    assert.throws(() => buildSweepSummary({ mode: "moflux", seeds: [1], records: neverIdle, adaptiveProofContext: "strict" }),
      { message: "unsupported adaptive proof context strict" });
  });

  test("a headroom profile's policy is recorded with the seeds that exercised it", () => {
    const capacity = adaptiveCapacity({ headroomLending: HEADROOM_28_4 });
    const arm = (seed: number) => adaptiveArm(seed, { capacity, lending: adaptiveLending(
      safeHandoff({ appliedCapacity: { noAppliedOverallocation: true, observedHeadroomTransfer: seed !== 3 } }), { headroomLendingObserved: seed !== 2 }) });
    const summary = buildSweepSummary({ mode: "moflux", seeds: [1, 2, 3], records: mofluxRecords([1, 2, 3], arm) });
    assert.deepEqual(summary.headroomPolicy, {
      enabled: true, lenderPool: "sim-interactive", config: HEADROOM_28_4,
      evidence: { seeds: 3, controllerObservedSeeds: 2, dataPlaneObservedSeeds: 2, jointlyObservedSeeds: 1, exercised: true, exercisedOnEverySeed: false },
    });
    assert.deepEqual([summary.aggregate.lending?.headroomObservedSeeds, summary.aggregate.lending?.dataPlaneHeadroomObservedSeeds, summary.adaptiveProof?.headroomEvidenceSeeds], [2, 2, 1]);
    const every = buildSweepSummary({ mode: "moflux", seeds: [1], records: mofluxRecords([1], arm) });
    assert.deepEqual(every.headroomPolicy?.evidence, { seeds: 1, controllerObservedSeeds: 1, dataPlaneObservedSeeds: 1, jointlyObservedSeeds: 1, exercised: true, exercisedOnEverySeed: true });
    // A lender whose policy leaves a field out has it recorded as null, and one without a name has none.
    const sparse = adaptiveCapacity({ capacityGroup: { members: [{ headroomLending: { minConcurrentHeadroom: 4 } }] } });
    assert.deepEqual(buildSweepSummary({ mode: "moflux", seeds: [1], records: mofluxRecords([1], (seed) => adaptiveArm(seed, { capacity: sparse })) }).headroomPolicy, {
      enabled: true, lenderPool: null,
      config: { minConcurrentHeadroom: 4, minTokenHeadroom: null, demandingSustainMs: null, maxDemandingConcurrentLend: null, maxDemandingTokenLend: null },
      evidence: { seeds: 1, controllerObservedSeeds: 0, dataPlaneObservedSeeds: 0, jointlyObservedSeeds: 0, exercised: false, exercisedOnEverySeed: false },
    });
  });

  test("the runtime and the percentile scope of a sweep are the ones its arms share", () => {
    const runtime = { tyr: { version: "0.35.0" }, latchflo: { version: "0.20.0" } };
    const scoped = paired().map((record): SweepRecord => ({
      ...record, baseline: { ...armSummary(record.seed), percentileScope: "run" }, moflux: { ...armSummary(record.seed), percentileScope: "run", runtime },
    }));
    const summary = sweep(scoped);
    assert.deepEqual([summary.runtime, summary.percentileScope], [runtime, "run"]);
    assert.throws(() => sweep([scoped[0], mofluxOf(scoped[1], { runtime: { ...runtime, tyr: { version: "0.34.0" } } })]),
      { message: "seed 2 ran MoFlux on Tyr 0.34.0 / Latchflo 0.20.0, not Tyr 0.35.0 / Latchflo 0.20.0 like the seeds before it" });
    assert.throws(() => sweep([scoped[0], mofluxOf(scoped[1], { percentileScope: null, arm: "moflux-enforce" })]),
      { message: "seed 2 arm moflux-enforce reported rolling-window percentiles, not run like the arms before it" });
  });

  test("refuses records that do not match the seeds", () => {
    assert.throws(() => sweep([], [1]), { message: "cannot aggregate an empty seed sweep" });
    assert.throws(() => sweep(paired().slice(0, 1), [1, 2]), { message: "seed sweep expected 2 records but received 1" });
    assert.throws(() => sweep(paired(), [1, 3]), { message: "seed sweep record 2 does not match seed 3" });
    assert.throws(() => sweep(paired().reverse(), [1, 2]), { message: "seed sweep record 1 does not match seed 1" });
  });

  test("refuses a sweep whose seeds did not run the same experiment", () => {
    assert.throws(changed((second) => ({ ...second, scenario: { ...scenario(2), workload: { durationMs: 10_000, seed: 2, interactiveRps: 7 } } })),
      { message: "seed 2 changed a non-seed scenario setting" });
    assert.throws(changed((second) => ({ ...second, scenario: { ...scenario(2), routing: { interactiveReplicas: 4 } } })), { message: "seed 2 changed a non-seed scenario setting" });
    assert.throws(changed((second) => ({ ...second, scenario: null })), { message: "seed 2 changed a non-seed scenario setting" });
    assert.throws(changed((second) => mofluxOf(second, { capacity: { ...second.moflux?.capacity, tokenBudget: 48_000 } })), { message: "seed 2 changed the MoFlux capacity policy" });
    assert.throws(changed((second) => mofluxOf(second, { tokenAccounting: { ...second.moflux?.tokenAccounting, progressiveConfiguration: undefined } })),
      { message: "seed sweep omitted the progressive reconciliation policy on one or more seeds" });
    assert.throws(changed((second) => mofluxOf(second, { tokenAccounting: { ...second.moflux?.tokenAccounting, progressiveConfiguration: { enabled: false } } })),
      { message: "seed sweep changed the progressive reconciliation policy" });
    // A trace differs between seeds by design, and so does the seed itself.
    assert.equal(changed((second) => ({ ...second, scenario: scenario(2, "another-trace") }))().seeds.length, 2);
  });
});
