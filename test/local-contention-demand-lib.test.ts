import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEMAND_STATES, classDemandActivity, classEncroachment, classSample, demandTransition } from "../demo/local-contention-demand-lib.ts";
import { LENT_FLOOR, sampleAt } from "./contention-support.ts";

describe("classSample", () => {
  test("is a class's state in a sample, or null when the sample has none for it", () => {
    const sample = sampleAt(0, { batch: { inFlight: 2 } });
    assert.equal(classSample(sample, "batch")?.inFlight, 2);
    assert.equal(classSample(sample, "other"), null);
    assert.equal(classSample(null, "batch"), null);
    assert.equal(classSample({ offsetMs: 0 }, "batch"), null);
    assert.equal(classSample({ offsetMs: 0, classes: { batch: null } }, "batch"), null);
  });
});

describe("classDemandActivity", () => {
  test("the controller reports three demand states", () => {
    assert.deepEqual(DEMAND_STATES, ["idle", "protected", "demanding"]);
    assert.ok(Object.isFrozen(DEMAND_STATES));
  });

  test("a class with no sample is not asking for anything", () => {
    const none = classDemandActivity(null);
    assert.deepEqual(none, { active: false, reason: "no-sample", state: null });
    assert.deepEqual(classDemandActivity(undefined), none);
    assert.ok(Object.isFrozen(none));
  });

  test("the strongest evidence that was true is the one reported", () => {
    assert.deepEqual(classDemandActivity({ inFlight: 1, recentAdmissions: 1, recentRejections: 1, restorationPending: true, demandState: "demanding" }),
      { active: true, reason: "in-flight", state: "demanding" });
    assert.deepEqual(classDemandActivity({ recentAdmissions: 2, recentRejections: 1 }), { active: true, reason: "admission", state: null });
    assert.deepEqual(classDemandActivity({ restorationPending: true, demandState: "idle" }), { active: true, reason: "restoration-pending", state: "idle" });
    assert.ok(Object.isFrozen(classDemandActivity({ inFlight: 1 })));
  });

  test("a refusal is demand, even from a class the controller still calls idle", () => {
    // The owner of a fully borrowed floor is refused on every attempt: never admitted and never in flight.
    assert.deepEqual(classDemandActivity({ recentRejections: 3, demandState: "idle", inFlight: 0, recentAdmissions: 0 }), { active: true, reason: "rejection", state: "idle" });
  });

  test("with nothing in the counters, the controller's own state decides", () => {
    assert.deepEqual(classDemandActivity({ demandState: "demanding" }), { active: true, reason: "controller-state:demanding", state: "demanding" });
    // A class still holding its floor without pressing on it is not idle, so an episode does not end at every lull.
    assert.deepEqual(classDemandActivity({ demandState: "protected" }), { active: true, reason: "controller-state:protected", state: "protected" });
    assert.deepEqual(classDemandActivity({ demandState: "idle" }), { active: false, reason: "controller-state:idle", state: "idle" });
    assert.deepEqual(classDemandActivity({}), { active: false, reason: "no-controller-view", state: null });
    assert.deepEqual(classDemandActivity({ demandState: 5 }), { active: false, reason: "no-controller-view", state: null });
  });
});

describe("classEncroachment", () => {
  test("is how far a class is in flight above its own nominal floor", () => {
    const sample = sampleAt(0, { interactive: { inFlight: 4 }, batch: { inFlight: 3 } });
    assert.equal(classEncroachment(sample, "batch"), 2);
    assert.equal(classEncroachment(sample, "interactive"), 1);
    assert.equal(classEncroachment(sampleAt(0, { batch: { inFlight: 1 } }), "batch"), 0);
    assert.equal(classEncroachment(sampleAt(0), "batch"), 0);
  });

  test("a class running on the one slot it owns encroaches on nothing, whatever its applied floor says", () => {
    // Batch's own floor was lent while it was idle, so Tyr reports its first request as borrowed.
    const sample = sampleAt(29_896, { batch: { limits: { protectedConcurrent: 0, maxConcurrent: 4 }, inFlight: 1, borrowedConcurrent: 1 } });
    assert.equal(classEncroachment(sample, "batch"), 0);
  });

  test("a sample without the class, and a class without a nominal floor, are measured from zero", () => {
    assert.equal(classEncroachment(null, "batch"), 0);
    assert.equal(classEncroachment({ offsetMs: 0, classes: {} }, "batch"), 0);
    const sample = sampleAt(0, { batch: { inFlight: 3 } });
    assert.equal(classEncroachment(sample, "batch", {}), 3);
    const wider = { batch: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 0, maxInFlightTokens: 0 } };
    assert.equal(classEncroachment(sample, "batch", wider), 0);
  });
});

describe("demandTransition", () => {
  const active = { active: true, reason: "rejection", state: "demanding" };
  const idle = { active: false, reason: "controller-state:idle", state: "idle" };

  test("records a change of demand state with the grant, the occupancy and the counters behind it", () => {
    const sample = sampleAt(60_250, {
      pool: { maxConcurrent: 4, tokenBudget: 4_000, inFlight: 3 },
      interactive: { ...LENT_FLOOR, demandState: "demanding", recentRejections: 3, inFlightTokens: 10, protectedConcurrentInUse: 0, releasedConcurrent: 3, releasedTokens: 1_200, restorationPending: true },
    });
    const transition = demandTransition({ sample, offsetMs: 60_250, admissionClass: "interactive", observed: classSample(sample, "interactive"), previous: idle, current: active });
    assert.deepEqual(transition, {
      atMs: 60_250, class: "interactive", from: "idle", to: "demanding", fromActive: false, toActive: true, reason: "rejection",
      recentAdmissions: 0, recentRejections: 3, inFlight: 0, inFlightTokens: 10, protectedConcurrentInUse: 0, borrowedConcurrent: 0, restorationPending: true,
      grant: { protectedConcurrent: 0, maxConcurrent: 4, protectedInFlightTokens: 1_200, maxInFlightTokens: 4_000, releasedConcurrent: 3, releasedTokens: 1_200 },
      pool: { maxConcurrent: 4, inFlight: 3 },
    });
    assert.ok(Object.isFrozen(transition) && Object.isFrozen(transition.grant) && Object.isFrozen(transition.pool));
  });

  test("the first sample of a class has nothing to change from", () => {
    const first = demandTransition({ sample: sampleAt(0), offsetMs: 0, admissionClass: "batch", observed: classSample(sampleAt(0), "batch"), previous: null, current: idle });
    assert.deepEqual([first.from, first.fromActive, first.to, first.toActive], [null, null, "idle", false]);
  });

  test("without a controller state, a side is named by whether it was active", () => {
    const stateless = (isActive: boolean) => ({ active: isActive, reason: isActive ? "in-flight" : "no-controller-view", state: null });
    const up = demandTransition({ sample: null, offsetMs: 5, admissionClass: "batch", observed: null, previous: stateless(false), current: stateless(true) });
    assert.deepEqual([up.from, up.to], ["idle", "active"]);
    const down = demandTransition({ sample: null, offsetMs: 5, admissionClass: "batch", observed: null, previous: stateless(true), current: stateless(false) });
    assert.deepEqual([down.from, down.to], ["active", "idle"]);
    // With no sample and no class state, every reading is zero.
    assert.deepEqual([down.inFlight, down.grant, down.pool], [0, { protectedConcurrent: 0, maxConcurrent: 0, protectedInFlightTokens: 0, maxInFlightTokens: 0, releasedConcurrent: 0, releasedTokens: 0 }, { maxConcurrent: 0, inFlight: 0 }]);
  });
});
