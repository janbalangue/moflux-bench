import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ADMISSION_DECISION_STATES,
  admissionDecisionLabel,
  admissionDecisionStatus,
  alternatingRungOrder,
  armSensitivity,
  crossover,
  isCoordinatorIndependent,
  linearFit,
  orderConfounding,
} from "../demo/coordination-lib.ts";
import type { LadderRung } from "../demo/coordination-lib.ts";

const LADDER = [0, 1, 5, 10, 25, 50];
/** A ladder on which every metric is an exact line in the coordinator's latency. */
const line = (base: number, slope: number): LadderRung[] => LADDER.map((ms) => ({
  coordinatorLatencyMs: ms, ttftP50Ms: base + slope * ms, ttftP95Ms: 2 * base + 2 * slope * ms, successRate: +(0.99 - 0.001 * ms).toFixed(3),
}));
const at = (rungs: LadderRung[], ms: number, change: Record<string, unknown>) =>
  rungs.map((rung) => (rung.coordinatorLatencyMs === ms ? { ...rung, ...change } : rung));
const redis = line(280, 2), moflux = line(320, 0);

describe("linearFit", () => {
  test("fits slope, intercept and r² by least squares", () => {
    assert.deepEqual(linearFit([{ x: 0, y: 1 }, { x: 1, y: 3 }, { x: 2, y: 5 }]), { slope: 2, intercept: 1, r2: 1, n: 3 });
    assert.deepEqual(linearFit([{ x: 0, y: 1 }, { x: 1, y: 3 }, { x: 2, y: 5.1 }, { x: 10, y: 20 }]), { slope: 1.8904, intercept: 1.1, r2: 0.9998, n: 4 });
  });

  test("leaves out a point without two finite numbers", () => {
    assert.deepEqual(linearFit([{ x: 0, y: 1 }, null, { x: "2", y: 3 }, { x: 3, y: NaN }, { x: 4, y: 9 }, undefined, {}, { x: 5, y: 11 }]),
      { slope: 2, intercept: 1, r2: 1, n: 3 });
  });

  test("has no r² when every y is the same, and no fit without two distinct x", () => {
    assert.deepEqual(linearFit([{ x: 0, y: 3 }, { x: 10, y: 3 }]), { slope: 0, intercept: 3, r2: null, n: 2 });
    assert.equal(linearFit([{ x: 1, y: 2 }, { x: 1, y: 5 }]), null);
    assert.equal(linearFit([{ x: 1, y: 2 }]), null);
    assert.equal(linearFit([]), null);
  });
});

describe("armSensitivity", () => {
  test("fits each metric across the ladder, whatever order the rungs arrive in", () => {
    assert.deepEqual(armSensitivity([...line(300, 2)].reverse()), {
      rungs: 6,
      latencyRangeMs: [0, 50],
      ttftP50: { slope: 2, intercept: 300, r2: 1, n: 6 },
      ttftP95: { slope: 4, intercept: 600, r2: 1, n: 6 },
      successRate: { slope: -0.001, intercept: 1, r2: 1, n: 6 },
      ttftP50ChangeMs: 100,
      successPointChange: -5,
    });
  });

  test("a single rung has no fit, and no rungs have nothing", () => {
    assert.deepEqual(armSensitivity(line(300, 2).slice(0, 1)), { rungs: 1, latencyRangeMs: [0, 0], ttftP50: null, ttftP95: null, successRate: null,
      ttftP50ChangeMs: 0, successPointChange: 0 });
    assert.deepEqual(armSensitivity([]), { rungs: 0, latencyRangeMs: null, ttftP50: null, ttftP95: null, successRate: null,
      ttftP50ChangeMs: null, successPointChange: null });
  });

  test("a rung without the metric is left out of the fit, and counts as zero in the change", () => {
    const result = armSensitivity(at(line(300, 2), 0, { ttftP50Ms: null }));
    assert.deepEqual(result.ttftP50, { slope: 2, intercept: 300, r2: 1, n: 5 });
    assert.equal(result.ttftP50ChangeMs, 400);
  });
});

describe("isCoordinatorIndependent", () => {
  test("is true below a tenth of a millisecond per millisecond", () => {
    assert.equal(isCoordinatorIndependent(armSensitivity(line(300, 0.05))), true);
    assert.equal(isCoordinatorIndependent(armSensitivity(line(300, 2))), false);
    assert.equal(isCoordinatorIndependent({ ttftP50: { slope: -0.3, r2: 0.9 } }), false, "a steep fall is a trend too");
    assert.equal(isCoordinatorIndependent({ ttftP50: { slope: 0.05, r2: null } }), true);
  });

  test("does not read a line that does not fit as a trend", () => {
    assert.equal(isCoordinatorIndependent({ ttftP50: { slope: 4, r2: 0.1 } }), true);
    assert.equal(isCoordinatorIndependent({ ttftP50: { slope: 4, r2: 0.1 } }, { fitThreshold: 0.05 }), false);
    assert.equal(isCoordinatorIndependent({ ttftP50: { slope: 4, r2: 0.9 } }, { slopeThreshold: 5 }), true);
  });

  test("has no answer without a fit", () => {
    for (const sensitivity of [null, undefined, {}, { ttftP50: null }, armSensitivity([])]) assert.equal(isCoordinatorIndependent(sensitivity), null);
  });
});

describe("crossover", () => {
  test("reports the rung from which the lease-based arm stays ahead", () => {
    assert.deepEqual(crossover(redis, moflux), {
      metric: "ttftP50Ms",
      leads: [[0, 40], [1, 38], [5, 30], [10, 20], [25, -10], [50, -60]].map(([coordinatorLatencyMs, leaseDeficitMs]) => ({ coordinatorLatencyMs, leaseDeficitMs })),
      leaseBehindAtZero: true,
      firstLeadMs: 25,
      crossesAtMs: 25,
      observedCrossing: true,
      transientLeadRungsMs: [],
      narrowestDeficitMs: -60,
    });
    const p95 = crossover(redis, moflux, "ttftP95Ms");
    assert.deepEqual([p95?.metric, p95?.crossesAtMs, p95?.narrowestDeficitMs], ["ttftP95Ms", 25, -120]);
  });

  test("a lead first seen at the last rung is a lead there, not a crossing", () => {
    const result = crossover(at(line(300, 0), 50, { ttftP50Ms: 900 }), moflux);
    assert.deepEqual([result?.firstLeadMs, result?.crossesAtMs, result?.observedCrossing, result?.transientLeadRungsMs], [50, null, false, [50]]);
  });

  test("a lead that does not last is reported as transient", () => {
    const result = crossover(at(redis, 5, { ttftP50Ms: 400 }), moflux);
    assert.deepEqual([result?.firstLeadMs, result?.crossesAtMs, result?.transientLeadRungsMs, result?.narrowestDeficitMs], [5, 25, [5], -80]);
  });

  test("says so when the arms never cross, or when the lease-based arm loses its lead", () => {
    const never = crossover(line(100, 0), line(500, 0));
    assert.deepEqual([never?.leaseBehindAtZero, never?.firstLeadMs, never?.crossesAtMs, never?.observedCrossing, never?.narrowestDeficitMs], [true, null, null, false, 400]);
    const lost = crossover(moflux, redis);
    assert.deepEqual([lost?.leaseBehindAtZero, lost?.firstLeadMs, lost?.crossesAtMs, lost?.transientLeadRungsMs], [false, 0, null, [0, 1, 5, 10]]);
  });

  test("needs two rungs that both arms measured", () => {
    assert.equal(crossover(redis, moflux.slice(0, 1)), null);
    assert.equal(crossover(redis, moflux, "missingMetric"), null);
    assert.equal(crossover([], []), null);
  });
});

describe("the ladder's run order", () => {
  test("alternates smallest and largest so that size is not run position", () => {
    const rungs = [50, 0, 25, 1, 10, 5];
    assert.deepEqual(alternatingRungOrder(rungs), [0, 50, 1, 25, 5, 10]);
    assert.deepEqual(rungs, [50, 0, 25, 1, 10, 5], "the list passed in is left as it was");
    assert.deepEqual(alternatingRungOrder([0, 1, 5, 10, 25]), [0, 25, 1, 10, 5]);
    assert.deepEqual(alternatingRungOrder([7]), [7]);
    assert.deepEqual(alternatingRungOrder([]), []);
  });

  test("orderConfounding is the rank correlation of size with position", () => {
    assert.equal(orderConfounding([0, 1, 5, 10, 25, 50]), 1);
    assert.equal(orderConfounding([50, 25, 10, 5, 1, 0]), -1);
    assert.equal(orderConfounding(alternatingRungOrder(LADDER)), 0.2571);
    assert.equal(orderConfounding([0, 10, 5]), 0.5);
    assert.equal(orderConfounding([3, 3, 3]), 0);
    assert.equal(orderConfounding([5]), null);
    assert.equal(orderConfounding([]), null);
  });
});

describe("admissionDecisionStatus", () => {
  test("keeps a measured zero apart from a measurement that was never taken", () => {
    assert.deepEqual(ADMISSION_DECISION_STATES, { measured: "measured", noCoordinatorCalls: "no-coordinator-calls", notInstrumented: "not-instrumented" });
    assert.equal(Object.isFrozen(ADMISSION_DECISION_STATES), true);
    for (const samples of [null, undefined, "x", NaN]) assert.equal(admissionDecisionStatus(samples), "not-instrumented");
    for (const samples of [0, "0", -1]) assert.equal(admissionDecisionStatus(samples), "no-coordinator-calls");
    for (const samples of [5, "3", 0.5]) assert.equal(admissionDecisionStatus(samples), "measured");
  });

  test("labels each status for a table cell", () => {
    assert.equal(admissionDecisionLabel(ADMISSION_DECISION_STATES.measured), "measured");
    assert.equal(admissionDecisionLabel(ADMISSION_DECISION_STATES.noCoordinatorCalls), "none made");
    assert.equal(admissionDecisionLabel(ADMISSION_DECISION_STATES.notInstrumented), "not measured");
    assert.equal(admissionDecisionLabel(undefined), "not measured");
  });
});
