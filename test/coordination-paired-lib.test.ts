import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LadderRung } from "../demo/coordination-lib.ts";
import {
  pairedCrossover,
  pairedMetric,
  pairedSensitivity,
  pairedVerdict,
  seedSlopes,
  signTestP,
  studentTTail,
  verdictWithBasis,
} from "../demo/coordination-paired-lib.ts";
import type { PairedSeries, VerdictInput } from "../demo/coordination-paired-lib.ts";

const LADDER = [0, 1, 5, 10, 25, 50];
/** A ladder on which every metric is an exact line in the coordinator's latency. */
const line = (base: number, slope: number): LadderRung[] => LADDER.map((ms) => ({
  coordinatorLatencyMs: ms, ttftP50Ms: base + slope * ms, ttftP95Ms: 2 * base + 2 * slope * ms, successRate: +(0.99 - 0.001 * ms).toFixed(3),
}));
/** One seed per slope, each an exact line. */
const seeds = (slopes: number[], base = 300): PairedSeries[] => slopes.map((slope, index) => ({ seed: index + 1, rungs: line(base + 10 * index, slope) }));
const five = seeds([1.8, 2, 2.2, 1.9, 2.1]);
const fitted = (seed: number, slope: number, r2: number | null = 1) => ({ seed, slope, r2, rungs: 6, changeAcrossLadderMs: +(slope * 50).toFixed(1) });

describe("studentTTail and signTestP", () => {
  test("the t tail matches published critical values", () => {
    assert.equal(studentTTail(0, 4), 0.5);
    assert.ok(Math.abs((studentTTail(2.776, 4) ?? NaN) - 0.025) < 1e-4);
    assert.ok(Math.abs((studentTTail(12.706, 1) ?? NaN) - 0.025) < 1e-4);
    assert.ok(Math.abs((studentTTail(1.96, 1000) ?? NaN) - 0.0251) < 1e-4);
    assert.ok(Math.abs((studentTTail(-2.776, 4) ?? NaN) - 0.975) < 1e-4, "a negative t is the other tail");
  });

  test("the t tail has no value without finite arguments and positive degrees of freedom", () => {
    for (const [t, df] of [[1, 0], [1, -2], [NaN, 4], [Infinity, 4], [1, Infinity]]) assert.equal(studentTTail(t, df), null);
  });

  test("the sign test is the exact two-sided binomial", () => {
    assert.equal(signTestP(5, 5), 0.0625);
    assert.equal(signTestP(0, 5), 0.0625);
    assert.equal(signTestP(6, 6), 0.03125);
    assert.equal(signTestP(8, 8), 0.0078125);
    assert.equal(signTestP(3, 6), 1);
    assert.equal(signTestP(1, 8), 0.0703125);
    assert.equal(signTestP(0, 0), null);
    assert.equal(signTestP(2.5, 5), null);
  });
});

describe("seedSlopes", () => {
  test("fits one line per seed", () => {
    assert.deepEqual(seedSlopes(five, "ttftP50Ms"), { fitted: [fitted(1, 1.8), fitted(2, 2), fitted(3, 2.2), fitted(4, 1.9), fitted(5, 2.1)], dropped: [] });
  });

  test("drops a seed with fewer than two usable rungs, and says which", () => {
    assert.deepEqual(seedSlopes([...five.slice(0, 2), { seed: 8, rungs: line(300, 1).slice(0, 1) }, { seed: 9 }, { rungs: [] }], "ttftP50Ms"),
      { fitted: [fitted(1, 1.8), fitted(2, 2)], dropped: [8, 9, null] });
    assert.deepEqual(seedSlopes(five, "missingMetric"), { fitted: [], dropped: [1, 2, 3, 4, 5] });
    assert.deepEqual(seedSlopes(null, "ttftP50Ms"), { fitted: [], dropped: [] });
  });
});

describe("pairedMetric", () => {
  test("aggregates the per-seed slopes with a t interval over seeds", () => {
    assert.deepEqual(pairedMetric(five, "ttftP50Ms"), {
      metric: "ttftP50Ms",
      seeds: 5,
      seedsDropped: [],
      perSeed: [fitted(1, 1.8), fitted(2, 2), fitted(3, 2.2), fitted(4, 1.9), fitted(5, 2.1)],
      medianSlope: 2,
      meanSlope: 2,
      stdDevSlope: 0.1581,
      ci95: [1.8037, 2.1963],
      seedsDegrading: 5,
      seedsImproving: 0,
      seedsTied: 0,
      signTestP: 0.0625,
      directionalP: 0,
      medianChangeAcrossLadderMs: 100,
    });
  });

  test("counts seeds in both directions and leaves ties out of the sign test", () => {
    const mixed = pairedMetric(seeds([2, -2, 1, -1, 0, 3], 300), "ttftP50Ms");
    assert.deepEqual([mixed?.seedsDegrading, mixed?.seedsImproving, mixed?.seedsTied, mixed?.signTestP], [3, 2, 1, 1]);
    assert.deepEqual([mixed?.medianSlope, mixed?.meanSlope, mixed?.stdDevSlope, mixed?.ci95, mixed?.directionalP, mixed?.medianChangeAcrossLadderMs],
      [0.5, 0.5, 1.8708, [-1.4633, 2.4633], 0.2708, 25]);
    const flat = pairedMetric([1, 2, 3].map((seed) => ({ seed, rungs: line(300 + seed, 0) })), "ttftP50Ms");
    assert.deepEqual([flat?.seedsTied, flat?.signTestP, flat?.ci95, flat?.directionalP], [3, null, [0, 0], null], "no seed moved, so there is no direction to test");
  });

  test("one seed has a slope and no interval, and identical seeds have no directional p", () => {
    const one = pairedMetric(five.slice(0, 1), "ttftP50Ms");
    assert.deepEqual([one?.seeds, one?.medianSlope, one?.stdDevSlope, one?.ci95, one?.signTestP, one?.directionalP], [1, 1.8, null, null, 1, null]);
    const same = pairedMetric([1, 2, 3].map((seed) => ({ seed, rungs: line(300, 2) })), "ttftP50Ms");
    assert.deepEqual([same?.stdDevSlope, same?.ci95, same?.signTestP, same?.directionalP], [0, [2, 2], 0.25, null]);
  });

  test("has nothing to report when no seed could be fitted", () => {
    assert.equal(pairedMetric([], "ttftP50Ms"), null);
    assert.equal(pairedMetric(five, "missingMetric"), null);
  });
});

describe("verdictWithBasis", () => {
  const metric = (over: Partial<VerdictInput> = {}): VerdictInput => ({ seeds: 5, ci95: [-0.5, 0.5], signTestP: 1, seedsDegrading: 2, seedsImproving: 3, ...over });
  const tooFew = { verdict: "inconclusive", basis: "too few seeds to fit an interval" };
  const spansBoth = { verdict: "inconclusive", basis: "interval contains both zero and an effect worth caring about" };

  test("is inconclusive without an interval", () => {
    assert.deepEqual(verdictWithBasis(null), tooFew);
    assert.deepEqual(verdictWithBasis(undefined), tooFew);
    assert.deepEqual(verdictWithBasis(metric({ seeds: 1 })), tooFew);
    assert.deepEqual(verdictWithBasis(metric({ ci95: null })), tooFew);
  });

  test("tests the negligibility band before the interval's sign", () => {
    const insensitive = { verdict: "insensitive", basis: "interval lies wholly inside ±0.1 ms/ms" };
    assert.deepEqual(verdictWithBasis(metric({ ci95: [-0.05, 0.08] })), insensitive);
    assert.deepEqual(verdictWithBasis(metric({ ci95: [0.02, 0.08] })), insensitive, "a measurable slope of no practical size is negligible, not directional");
    assert.deepEqual(verdictWithBasis(metric({ ci95: [0.2, 0.9] }), { slopeThreshold: 1 }), { verdict: "insensitive", basis: "interval lies wholly inside ±1 ms/ms" });
  });

  test("an interval that excludes zero gives a direction", () => {
    assert.deepEqual(verdictWithBasis(metric({ ci95: [0.2, 0.9] })), { verdict: "degrades", basis: "95% interval excludes zero from above" });
    assert.deepEqual(verdictWithBasis(metric({ ci95: [-0.9, -0.2] })), { verdict: "improves", basis: "95% interval excludes zero from below" });
  });

  test("a sign test below 0.05 gives a direction when the interval does not", () => {
    assert.deepEqual(verdictWithBasis(metric({ signTestP: 0.0313, seedsDegrading: 6, seedsImproving: 0 })),
      { verdict: "degrades", basis: "two-sided sign test establishes positive direction (p=0.0313); interval still spans zero" });
    assert.deepEqual(verdictWithBasis(metric({ signTestP: 0.0313, seedsDegrading: 0, seedsImproving: 6 })),
      { verdict: "improves", basis: "two-sided sign test establishes negative direction (p=0.0313); interval still spans zero" });
    assert.deepEqual(verdictWithBasis(metric({ signTestP: 0.0313, seedsDegrading: 3, seedsImproving: 3 })), spansBoth);
    assert.deepEqual(verdictWithBasis(metric({ signTestP: 0.0625, seedsDegrading: 5, seedsImproving: 0 })), spansBoth, "five unanimous seeds are not enough");
    assert.deepEqual(verdictWithBasis(metric()), spansBoth);
  });

  test("pairedVerdict is the verdict alone", () => {
    assert.equal(pairedVerdict(metric({ ci95: [0.2, 0.9] })), "degrades");
    assert.equal(pairedVerdict(metric({ ci95: [0.2, 0.9] }), { slopeThreshold: 1 }), "insensitive");
    assert.equal(pairedVerdict(null), "inconclusive");
  });
});

describe("pairedSensitivity", () => {
  test("carries each metric and the verdict on the median time to first token", () => {
    const result = pairedSensitivity(five);
    assert.deepEqual(Object.keys(result), ["ttftP50", "ttftP95", "successRate", "admissionDecisionAdmitted", "admissionDecisionRejected", "verdict", "verdictBasis", "resolutionMsPerMs"]);
    assert.deepEqual(result.ttftP50, pairedMetric(five, "ttftP50Ms"));
    assert.deepEqual([result.ttftP95?.medianSlope, result.successRate?.medianSlope], [4, -0.001]);
    assert.deepEqual([result.admissionDecisionAdmitted, result.admissionDecisionRejected], [null, null], "these rungs carry no decision timing");
    assert.deepEqual([result.verdict, result.verdictBasis, result.resolutionMsPerMs], ["degrades", "95% interval excludes zero from above", 0.1963]);
  });

  test("takes the slope threshold, and is inconclusive without seeds", () => {
    const loose = pairedSensitivity(five, { slopeThreshold: 5 });
    assert.deepEqual([loose.verdict, loose.verdictBasis], ["insensitive", "interval lies wholly inside ±5 ms/ms"]);
    assert.deepEqual(pairedSensitivity([]), { ttftP50: null, ttftP95: null, successRate: null, admissionDecisionAdmitted: null, admissionDecisionRejected: null,
      verdict: "inconclusive", verdictBasis: "too few seeds to fit an interval", resolutionMsPerMs: null });
  });
});

describe("pairedCrossover", () => {
  const redis = [1, 2, 3].map((seed) => ({ seed, rungs: line(280 + seed, 2) }));
  const moflux = [1, 2, 3].map((seed) => ({ seed, rungs: line(320 + seed, 0) }));

  test("compares the arms within each seed and reports where a majority changes hands for good", () => {
    assert.deepEqual(pairedCrossover(redis, moflux), {
      metric: "ttftP50Ms",
      leads: [[0, 40, 0], [1, 38, 0], [5, 30, 0], [10, 20, 0], [25, -10, 3], [50, -60, 3]].map(([coordinatorLatencyMs, medianLeaseDeficitMs, seedsWhereLeaseLeads]) =>
        ({ coordinatorLatencyMs, seeds: 3, medianLeaseDeficitMs, seedsWhereLeaseLeads })),
      firstMajorityLeadMs: 25,
      crossesAtMs: 25,
      observedCrossing: true,
      transientMajorityLeadRungsMs: [],
      narrowestMedianDeficitMs: -60,
    });
  });

  test("one seed in three is not a majority", () => {
    const result = pairedCrossover([1, 2, 3].map((seed) => ({ seed, rungs: line(300, seed === 1 ? 3 : 0) })), [1, 2, 3].map((seed) => ({ seed, rungs: line(310, 0) })));
    assert.deepEqual(result?.leads.map((lead) => lead.seedsWhereLeaseLeads), [0, 0, 1, 1, 1, 1]);
    assert.deepEqual([result?.firstMajorityLeadMs, result?.crossesAtMs, result?.observedCrossing, result?.narrowestMedianDeficitMs], [null, null, false, 10]);
  });

  test("a majority first seen at the last rung is not a crossing", () => {
    const late = [1, 2, 3].map((seed) => ({ seed, rungs: line(300, 0).map((rung) => (rung.coordinatorLatencyMs === 50 ? { ...rung, ttftP50Ms: 900 } : rung)) }));
    const result = pairedCrossover(late, moflux);
    assert.deepEqual([result?.firstMajorityLeadMs, result?.crossesAtMs, result?.observedCrossing, result?.transientMajorityLeadRungsMs], [50, null, false, [50]]);
  });

  test("needs seeds that ran both arms", () => {
    assert.equal(pairedCrossover(redis, []), null);
    assert.equal(pairedCrossover(null, moflux), null);
    assert.equal(pairedCrossover(redis, [{ seed: 9, rungs: line(320, 0) }]), null);
    assert.equal(pairedCrossover(redis, moflux, "missingMetric"), null);
  });
});
