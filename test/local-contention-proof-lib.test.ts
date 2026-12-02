import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { gate, localContentionSeedProof } from "../demo/local-contention-proof-lib.ts";
import type { ContentionArmClass } from "../types/local-contention.ts";
import { passingSeed } from "./contention-support.ts";

type Seed = Parameters<typeof localContentionSeedProof>[0];
type Arms = Seed["arms"];

/** The arms with one class of one arm changed. */
const patch = (arms: Arms, id: string, admissionClass: string, change: ContentionArmClass): Arms => ({
  ...arms,
  [id]: { ...arms[id], classes: { ...arms[id]?.classes, [admissionClass]: { ...arms[id]?.classes?.[admissionClass], ...change } } },
});
/** The names of the gates a passing seed fails once `change` has been made to it. */
function failedAfter(change: (seed: Seed) => Partial<Seed>): string[] {
  const seed: Seed = passingSeed();
  return localContentionSeedProof({ ...seed, ...change(seed) }).failed.map((entry) => entry.gate);
}

const VALIDITY = ["sameTrace", "everyArmRan", "warmupExcluded", "idleCapacityBeforeContention", "batchAdmittedAndCompleted", "interactiveConstrainedUnderContention",
  "classesResolved", "nativeUnlentConcurrencyObserved", "leaseGapWithinBudget", "staticArmLeftCapacityIdle"];
const SAFETY = ["noUnlentFloorViolations", "noClassCeilingViolations", "noCeilingOverAllocation", "noPoolOverAllocation", "noFloorSumOverAllocation",
  "noBorrowGrowthAfterDemandReturn", "borrowOrderingProofComplete", "noUnsafeHandoff", "handoffProofComplete", "everyLentFloorRestored", "noDeadlineAbandonments"];

describe("a gate", () => {
  test("records what was observed against what was needed, and passes only on a true", () => {
    const passed = gate(true, 3, ">= 1", "a queue must form");
    assert.deepEqual(passed, { passed: true, observed: 3, threshold: ">= 1", reason: "a queue must form" });
    assert.ok(Object.isFrozen(passed));
    assert.deepEqual([gate(false, 0, 0, "").passed, gate(1, 0, 0, "").passed, gate("true", 0, 0, "").passed, gate(undefined, 0, 0, "").passed], [false, false, false, false]);
  });
});

describe("localContentionSeedProof on a seed where nothing went wrong", () => {
  test("every validity and safety gate passes", () => {
    const proof = localContentionSeedProof(passingSeed());
    assert.deepEqual([proof.passed, proof.failed], [true, []]);
    assert.deepEqual(Object.keys(proof.validity), VALIDITY);
    // The old name of the borrowing gate is kept beside the new one.
    assert.deepEqual(Object.keys(proof.safety), [...SAFETY, "noBorrowGrowthAfterRestoration"]);
    assert.equal(proof.safety.noBorrowGrowthAfterRestoration, proof.safety.noBorrowGrowthAfterDemandReturn);
    assert.ok(Object.values(proof.validity).every((entry) => entry.passed === true && Object.isFrozen(entry)));
    assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.validity) && Object.isFrozen(proof.safety) && Object.isFrozen(proof.failed) && Object.isFrozen(proof.observations));
  });

  test("a gate says what it observed and what it needed", () => {
    const { validity, safety } = localContentionSeedProof(passingSeed());
    assert.deepEqual(validity.sameTrace, {
      passed: true, observed: "trace-hash", threshold: "one trace hash across every arm",
      reason: "arms must replay one immutable trace or the comparison is between two workloads",
    });
    assert.deepEqual([validity.everyArmRan.observed, validity.everyArmRan.threshold], [["direct", "moflux", "static"], ["direct", "static", "moflux"]]);
    assert.deepEqual(validity.idleCapacityBeforeContention.observed, { interactiveIdleCompletions: 6, batchIdleCompletions: 0 });
    assert.deepEqual(validity.interactiveConstrainedUnderContention.observed,
      { idleTtftP95Ms: 120, idleCompleted: 6, contentionTtftP95Ms: 6_000, contentionCompleted: 9, contentionDrainTimeoutCensored: 0 });
    assert.deepEqual(validity.classesResolved.observed, { interactive: { interactive: 22 }, batch: { batch: 15 } });
    assert.deepEqual(validity.leaseGapWithinBudget, {
      passed: true, observed: { leaseGapShare: 0, leaseGapSamples: 0 }, threshold: 0.1,
      reason: "a short grant lease buys mid-run lending at the cost of a brief ungranted window per expiry; past this share the arm is measuring the reconcile loop, not the policy",
    });
    assert.deepEqual(safety.noUnsafeHandoff.observed, { committedWithoutAck: 0, aborted: 0, committed: 1 });
    assert.deepEqual(safety.handoffProofComplete.observed, { indeterminateHandoffs: 0, eventWindow: null });
    assert.deepEqual(safety.everyLentFloorRestored.observed, { lendingEpisodes: 1, restorationRequiredEpisodes: 1, passiveReturnEpisodes: 0, openAtEndOfRunEpisodes: 0, unrestored: 0 });
  });

  test("the baseline profile lends its whole concurrency floor, so no allocator gauge is required", () => {
    const { nativeUnlentConcurrencyObserved } = localContentionSeedProof(passingSeed()).validity;
    assert.deepEqual([nativeUnlentConcurrencyObserved.passed, nativeUnlentConcurrencyObserved.threshold, nativeUnlentConcurrencyObserved.observed],
      [true, "not required by this profile", { required: 0, status: null, observed: 0, samples: 0 }]);
    const measured = localContentionSeedProof({ ...passingSeed(), unlentGauges: { concurrencyStatus: "measured", totalUnlentConcurrent: 1, concurrentSamples: 4 } });
    assert.deepEqual(measured.validity.nativeUnlentConcurrencyObserved.observed, { required: 0, status: "measured", observed: 1, samples: 4 });
  });

  test("the hypothesis readings are recorded on the seed, and never gated there", () => {
    const seed = passingSeed();
    assert.deepEqual(localContentionSeedProof(seed).observations, {
      interactiveTtftP95RatioVsDirect: 0.05, interactiveGoodputRatioVsDirect: 3, interactiveSloGoodputDeltaRpsVsDirect: 0.04, batchBorrowWindowRatioVsStatic: 3,
      lendingEpisodes: 1, restorationRequiredEpisodes: 1, restorationEpisodes: 1, passiveReturnEpisodes: 0, restorationLatencyMsMedian: 250,
      occupancyRestorationLatencyMsMedian: 250, occupancyRestorationSloBreaches: 0,
    });
    // A seed on which lending bought nothing is still a valid and safe seed.
    const flat = { ...seed.comparison, interactiveSloGoodputDeltaRpsVsDirect: 0, batchBorrowWindowRatioVsStatic: 1 };
    assert.equal(localContentionSeedProof({ ...seed, comparison: flat }).passed, true);
  });
});

describe("localContentionSeedProof on an invalid experiment", () => {
  test("arms that replayed different traces, a missing or extra arm, and a run without warm-up are refused", () => {
    assert.deepEqual(failedAfter((seed) => ({ comparison: { ...seed.comparison, traceHashMatches: false, traceHash: null } })), ["sameTrace"]);
    assert.deepEqual(failedAfter((seed) => ({ arms: { ...seed.arms, extra: {} } })), ["everyArmRan"]);
    // Without the static arm there is also nothing to show that rigid isolation refused batch work.
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: { direct: arms.direct, moflux: arms.moflux } })), ["everyArmRan", "staticArmLeftCapacityIdle"]);
    assert.deepEqual(failedAfter(() => ({ warmupRequestsPerClass: 0 })), ["warmupExcluded"]);
  });

  test("the idle window has to be idle of batch, and the control arm has to show contention", () => {
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "direct", "batch", { windows: { idle: { completed: 1 } } }) })), ["idleCapacityBeforeContention"]);
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "direct", "interactive", { windows: { idle: { completed: 0 } } }) })),
      ["idleCapacityBeforeContention", "interactiveConstrainedUnderContention"]);
    const calm = { windows: { idle: { completed: 6, ttftP95Ms: 120 }, contention: { completed: 9, ttftP95Ms: 90 } } };
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "direct", "interactive", calm) })), ["interactiveConstrainedUnderContention"]);
  });

  test("a contention request the control arm never finished is contention, even with no tail to compare", () => {
    const censored = { windows: { idle: { completed: 6, ttftP95Ms: 120 }, contention: { completed: 0, ttftP95Ms: null } }, drainTimeoutCensoredContention: 2 };
    const seed: Seed = passingSeed();
    const proof = localContentionSeedProof({ ...seed, arms: patch(seed.arms, "direct", "interactive", censored) });
    assert.equal(proof.passed, true);
    assert.deepEqual(proof.validity.interactiveConstrainedUnderContention.observed,
      { idleTtftP95Ms: 120, idleCompleted: 6, contentionTtftP95Ms: null, contentionCompleted: 0, contentionDrainTimeoutCensored: 2 });
  });

  test("the lending arm has to complete batch work in two resolved classes, and the static arm has to refuse some", () => {
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "moflux", "batch", { success: 0 }) })), ["batchAdmittedAndCompleted"]);
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "moflux", "interactive", { admissionClassResponses: { batch: 22 } }) })), ["classesResolved"]);
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "moflux", "batch", { admissionClassResponses: null }) })), ["classesResolved"]);
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "static", "batch", { rejectedAdmissions: 0 }) })), ["staticArmLeftCapacityIdle"]);
  });

  test("a pool that spent more than a tenth of its samples without a grant measured the control plane instead", () => {
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, leaseGapShare: 0.11, leaseGapSamples: 11 } })), ["leaseGapWithinBudget"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, leaseGapShare: 0.1 } })), []);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, leaseGapShare: null } })), []);
  });
});

describe("localContentionSeedProof on an unsafe seed", () => {
  test("each kind of capacity violation fails its own gate", () => {
    const row = [{ offsetMs: 0 }];
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, unlentFloorViolations: row } })), ["noUnlentFloorViolations"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, classCeilingViolations: row } })), ["noClassCeilingViolations"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, ceilingOverAllocations: row } })), ["noCeilingOverAllocation"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, poolOverAllocations: row } })), ["noPoolOverAllocation"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, floorSumOverAllocations: row } })), ["noFloorSumOverAllocation"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, borrowGrowthAfterDemandReturn: row } })), ["noBorrowGrowthAfterDemandReturn"]);
  });

  test("ordering that could not be proved is not a pass, and a summary from before the check has nothing unproved", () => {
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, borrowOrderingIndeterminate: [{ offsetMs: 0 }] } })), ["borrowOrderingProofComplete"]);
    assert.deepEqual(failedAfter(({ invariants }) => ({ invariants: { ...invariants, borrowOrderingIndeterminate: undefined } })), []);
  });

  test("an unacknowledged commit is unsafe, and a truncated event window is inconclusive", () => {
    assert.deepEqual(failedAfter(({ handoff }) => ({ handoff: { ...handoff, unsafeHandoffs: 1, committedWithoutAck: 1 } })), ["noUnsafeHandoff"]);
    const window = { limit: 1_000, returned: 1_000, completeForArm: false };
    const seed: Seed = passingSeed();
    const proof = localContentionSeedProof({ ...seed, handoff: { ...seed.handoff, indeterminateHandoffs: 2, eventWindow: window } });
    assert.deepEqual(proof.failed.map((entry) => entry.gate), ["handoffProofComplete"]);
    assert.deepEqual(proof.safety.handoffProofComplete.observed, { indeterminateHandoffs: 2, eventWindow: window });
    // An aborted handoff is the safe outcome, and a summary from before the window was bounded has nothing inconclusive.
    assert.deepEqual(failedAfter(({ handoff }) => ({ handoff: { ...handoff, aborted: 3, indeterminateHandoffs: undefined } })), []);
  });

  test("a lent floor whose owner came back has to come back; one whose owner never did does not", () => {
    assert.deepEqual(failedAfter(({ lending }) => ({ lending: { ...lending, restorationRequiredEpisodes: 2, unrestoredEpisodes: 1 } })), ["everyLentFloorRestored"]);
    assert.deepEqual(failedAfter(({ lending }) => ({ lending: { ...lending, restorationRequiredEpisodes: 0, unrestoredEpisodes: 0, passiveReturnEpisodes: 3, openAtEndOfRunEpisodes: 1 } })), []);
  });

  test("a deadline abandonment means the run measured a pool it did not configure", () => {
    assert.deepEqual(failedAfter(({ arms }) => ({ arms: patch(arms, "moflux", "interactive", { deadlineAbandonments: 1 }) })), ["noDeadlineAbandonments"]);
    const seed: Seed = passingSeed();
    const proof = localContentionSeedProof({ ...seed, arms: patch(patch(seed.arms, "moflux", "interactive", { deadlineAbandonments: 1 }), "moflux", "batch", { deadlineAbandonments: 2 }) });
    assert.equal(proof.safety.noDeadlineAbandonments.observed, 3);
  });

  test("a failed gate is listed once, by name, with its observation and its reason", () => {
    const seed: Seed = passingSeed();
    const proof = localContentionSeedProof({ ...seed, invariants: { ...seed.invariants, borrowGrowthAfterDemandReturn: [{}, {}] }, warmupRequestsPerClass: 0 });
    assert.equal(proof.passed, false);
    // The alias of the borrowing gate is not counted a second time.
    assert.deepEqual(proof.failed.map((entry) => [entry.gate, entry.passed, entry.observed, entry.threshold]),
      [["warmupExcluded", false, 0, ">= 1 per class per arm"], ["noBorrowGrowthAfterDemandReturn", false, 2, 0]]);
    assert.ok(proof.failed.every((entry) => entry.reason.length > 0 && Object.isFrozen(entry)));
    assert.equal(proof.safety.noBorrowGrowthAfterRestoration.passed, false);
  });
});
