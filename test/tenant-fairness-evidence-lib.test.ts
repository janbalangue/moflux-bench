import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  aggregateAdmissionClassGrants,
  summarizeAdaptiveClassHandoff,
  summarizeAdaptiveLendingSamples,
  validateAdmissionClassCeilings,
  validateAdmissionClassGrantSet,
  validateNoisyRequestFitsEveryGrant,
} from "../demo/tenant-fairness-evidence-lib.ts";
import type { ClassGrantLimits, LendingSample } from "../demo/tenant-fairness-evidence-lib.ts";
import { TENANT_FAIRNESS_POLICY } from "../demo/tenant-fairness-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";

const NOMINAL: ClassGrantLimits = { protectedConcurrent: 4, maxConcurrent: 24, protectedInFlightTokens: 36_000, maxInFlightTokens: 64_000 };
const LENT = { ...NOMINAL, protectedConcurrent: 0, protectedInFlightTokens: 0 };

/** One sample of the adaptive arm, with the noisy class in the state named. */
const sample = (offsetMs: number, { lent = false, demanding = false, pending = false, restored = false, applied }: {
  lent?: boolean; demanding?: boolean; pending?: boolean; restored?: boolean; applied?: Partial<ClassGrantLimits>;
} = {}): LendingSample => ({
  offsetMs,
  controller: { classes: [{ admissionClass: "premium" }, {
    admissionClass: "noisy",
    released: lent && !restored ? { protectedConcurrent: 4, protectedInFlightTokens: 36_000 } : { protectedConcurrent: 0, protectedInFlightTokens: 0 },
    demand: { state: demanding ? "demanding" : "idle", inFlight: demanding ? 1 : 0, recentAdmissions: 0, recentRejections: 0 },
    restorationPending: pending,
  }] },
  applied: { noisy: applied ?? (lent && !restored ? LENT : NOMINAL) },
});
const nothingSeen = { noisyFloorLent: false, noisyDemandObservedAfterLending: false, noisyRestorationPendingObserved: false, noisyFloorRestored: false,
  hardCeilingsPreservedWhileLent: false, hardCeilingsPreservedAfterRestoration: false, lentAtMs: null, demandObservedAtMs: null, restorationPendingAtMs: null,
  restoredAtMs: null, restorationLatencyMs: null };

describe("summarizeAdaptiveLendingSamples", () => {
  test("finds the floor lent, the demand that asked for it back, and its return, in time order", () => {
    const summary = summarizeAdaptiveLendingSamples([sample(8000, { demanding: true, restored: true }), sample(0, { lent: true }), sample(5500, { lent: true, demanding: true, pending: true })]);
    assert.deepEqual(summary, { sampleCount: 3, noisyFloorLent: true, noisyDemandObservedAfterLending: true, noisyRestorationPendingObserved: true, noisyFloorRestored: true,
      hardCeilingsPreservedWhileLent: true, hardCeilingsPreservedAfterRestoration: true, lentAtMs: 0, demandObservedAtMs: 5500, restorationPendingAtMs: 5500, restoredAtMs: 8000,
      restorationLatencyMs: 2500 });
    assert.equal(Object.isFrozen(summary), true);
  });

  test("a floor that was never lent has nothing to restore", () => {
    assert.deepEqual(summarizeAdaptiveLendingSamples([sample(0), sample(5500, { demanding: true }), sample(8000, { demanding: true, restored: true })]), { sampleCount: 3, ...nothingSeen });
    assert.deepEqual(summarizeAdaptiveLendingSamples([]), { sampleCount: 0, ...nothingSeen });
  });

  test("a floor still lent when the samples end is not restored", () => {
    assert.deepEqual(summarizeAdaptiveLendingSamples([sample(0, { lent: true }), sample(100, { lent: true, demanding: true })]), { sampleCount: 2, ...nothingSeen,
      noisyFloorLent: true, noisyDemandObservedAfterLending: true, hardCeilingsPreservedWhileLent: true, lentAtMs: 0, demandObservedAtMs: 100 });
  });

  test("demand is a demanding, starved or protected class with something in flight, admitted or rejected", () => {
    const observed = (demand: object) => summarizeAdaptiveLendingSamples([sample(0, { lent: true }), { offsetMs: 100, applied: { noisy: LENT },
      controller: { classes: [{ admissionClass: "noisy", released: { protectedConcurrent: 4, protectedInFlightTokens: 36_000 }, demand }] } }]).noisyDemandObservedAfterLending;
    assert.equal(observed({ state: "starved", recentRejections: 2 }), true);
    assert.equal(observed({ state: "protected", recentAdmissions: 1 }), true);
    assert.equal(observed({ state: "demanding", inFlight: 0, recentAdmissions: 0, recentRejections: 0 }), false, "the state alone is not demand");
    assert.equal(observed({ state: "idle", inFlight: 3 }), false);
  });

  test("lending that also moved a hard ceiling does not count as lending the floor", () => {
    assert.deepEqual(summarizeAdaptiveLendingSamples([sample(0, { lent: true, applied: { ...LENT, maxConcurrent: 12 } })]), { sampleCount: 1, ...nothingSeen });
  });

  test("a sample without controller state or applied limits is read as showing nothing", () => {
    assert.deepEqual(summarizeAdaptiveLendingSamples([{ offsetMs: 0 }, { offsetMs: 1, controller: null, applied: null }, { offsetMs: 2, controller: { classes: [null, { admissionClass: "noisy" }] }, applied: {} }]),
      { sampleCount: 3, ...nothingSeen });
  });
});

describe("summarizeAdaptiveClassHandoff", () => {
  const T0 = 1_000_000;
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const sources: HandoffGrant[] = [1, 2, 3, 4].map((index) => ({ grantId: `source-${index}`, expiresAt: at(120_000 + index) }));
  const drain = (index: number): HandoffGrant => ({ grantId: `drain-${index}`, instanceId: `tyr-r${index}`, role: "drain", fromGrantId: `source-${index}`,
    limits: { admissionClasses: { noisy: { protectedConcurrent: 1, maxConcurrent: 6, protectedInFlightTokens: 9000, maxInFlightTokens: 16_000 } } } });
  const prepared: ControllerEvent = { type: "admission_class.handoff_prepared", entityId: "sim-adaptive", createdAt: at(5600), payload: { handoffId: "handoff-1", grants: [1, 2, 3, 4].map(drain) } };
  const acks: ControllerEvent[] = [1, 2, 3, 4].map((index) => ({ type: "admission_class.handoff_grant_applied", entityId: `drain-${index}`, createdAt: at(5700 + index),
    payload: { handoffId: "handoff-1", pool: "sim-adaptive" } }));
  const committed: ControllerEvent = { type: "admission_class.handoff_committed", entityId: "sim-adaptive", createdAt: at(6000), payload: { handoffId: "handoff-1" } };
  const aborted: ControllerEvent = { type: "admission_class.handoff_aborted", entityId: "sim-adaptive", createdAt: at(6100), payload: { handoffId: "handoff-1" } };
  const events = [prepared, ...acks, committed];
  const complete = { handoffPrepared: true, handoffId: "handoff-1", restorationTargetMatchesNominal: true, drainGrantCount: 4, appliedDrainAckCount: 4, allDrainAcksApplied: true,
    handoffCommitted: true, handoffAborted: false, preparedAtMs: 1_005_600, commitAtMs: 1_006_000, preparedOffsetMs: 5600, commitOffsetMs: 6000, sourceGrantCount: 4,
    fallbackDeadlineMs: 1_120_004, leaseAvoidedMs: 114_004, committedBeforeLeaseExpiry: true };
  const noHandoff = { handoffPrepared: false, handoffId: null, restorationTargetMatchesNominal: false, drainGrantCount: 0, appliedDrainAckCount: 0, allDrainAcksApplied: false,
    handoffCommitted: false, handoffAborted: false, preparedAtMs: null, commitAtMs: null, preparedOffsetMs: null, commitOffsetMs: null, sourceGrantCount: 0,
    fallbackDeadlineMs: null, leaseAvoidedMs: null, committedBeforeLeaseExpiry: false };

  test("follows the handoff that restores the nominal floor from prepared to committed", () => {
    const summary = summarizeAdaptiveClassHandoff([...events].reverse(), sources, T0);
    assert.deepEqual(summary, complete);
    assert.equal(Object.isFrozen(summary), true);
  });

  test("counts the drain grants that acknowledged", () => {
    assert.deepEqual(summarizeAdaptiveClassHandoff(events.filter((event) => event.entityId !== "drain-4"), sources, T0), { ...complete, appliedDrainAckCount: 3, allDrainAcksApplied: false });
  });

  test("an aborted handoff is not committed and avoided no lease", () => {
    assert.deepEqual(summarizeAdaptiveClassHandoff([prepared, ...acks, aborted], sources, T0),
      { ...complete, handoffCommitted: false, handoffAborted: true, commitAtMs: null, commitOffsetMs: null, leaseAvoidedMs: null, committedBeforeLeaseExpiry: false });
  });

  test("a commit after the source leases ran out did not beat them, and without the source grants there is nothing to beat", () => {
    assert.deepEqual(summarizeAdaptiveClassHandoff(events, sources.map((grant) => ({ ...grant, expiresAt: at(1000) })), T0),
      { ...complete, fallbackDeadlineMs: 1_001_000, leaseAvoidedMs: -5000, committedBeforeLeaseExpiry: false });
    assert.deepEqual(summarizeAdaptiveClassHandoff(events, null, T0), { ...complete, fallbackDeadlineMs: null, leaseAvoidedMs: null, committedBeforeLeaseExpiry: false });
  });

  test("only a handoff of this pool, after the run started, that restores the whole floor counts", () => {
    assert.deepEqual(summarizeAdaptiveClassHandoff(events, sources, T0 + 5650), noHandoff);
    assert.deepEqual(summarizeAdaptiveClassHandoff(null, sources, T0), noHandoff);
    assert.deepEqual(summarizeAdaptiveClassHandoff([], sources, T0), noHandoff);
    assert.deepEqual(summarizeAdaptiveClassHandoff(events.map((event) => ({ ...event, entityId: event.entityId === "sim-adaptive" ? "sim-other" : event.entityId })), sources, T0), noHandoff);
    assert.deepEqual(summarizeAdaptiveClassHandoff([{ ...prepared, payload: { handoffId: "h2", grants: [drain(1), drain(2)] } }, ...acks, committed], sources, T0), noHandoff);
  });
});

describe("the grants the controller issued", () => {
  /** A class policy's limits split evenly over a pool's replicas. */
  const grants = (pool: string, policy: "ceilings" | "protected" | "adaptive" | "unlent", split = 4): HandoffGrant[] => Array.from({ length: split }, (_, index) => ({
    grantId: `${pool}-${index}`, pool, limits: { admissionClasses: Object.fromEntries(Object.entries(TENANT_FAIRNESS_POLICY.classPolicies[policy]).map(([id, limits]) => [id, {
      protectedConcurrent: (limits.globalProtectedConcurrent ?? 0) / split, maxConcurrent: limits.globalMaxConcurrent / split,
      protectedInFlightTokens: (limits.globalProtectedInFlightTokens ?? 0) / split, maxInFlightTokens: limits.globalMaxInFlightTokens / split }])) } }));
  /** The same grants with one class's limits in one grant changed. */
  const withNoisy = (set: HandoffGrant[], index: number, change: object): HandoffGrant[] => set.map((grant, position) => (position === index
    ? { ...grant, limits: { admissionClasses: { ...grant.limits?.admissionClasses, noisy: { ...grant.limits?.admissionClasses?.noisy, ...change } } } } : grant));
  const protectedGrants = grants("sim-protected", "protected"), ceilingGrants = grants("sim-ceilings", "ceilings");
  const protectedTotals = { premium: { protectedConcurrent: 4, maxConcurrent: 8, protectedInFlightTokens: 8000, maxInFlightTokens: 64_000 }, noisy: NOMINAL };
  const ceilingTotals = { premium: { protectedConcurrent: 0, maxConcurrent: 8, protectedInFlightTokens: 0, maxInFlightTokens: 64_000 },
    noisy: { protectedConcurrent: 0, maxConcurrent: 24, protectedInFlightTokens: 0, maxInFlightTokens: 64_000 } };

  test("aggregateAdmissionClassGrants sums each class over one pool's grants", () => {
    assert.deepEqual(aggregateAdmissionClassGrants(protectedGrants, "sim-protected"), protectedTotals);
    assert.deepEqual(aggregateAdmissionClassGrants(ceilingGrants, "sim-ceilings"), ceilingTotals);
    assert.deepEqual(aggregateAdmissionClassGrants(protectedGrants, "sim-other"), {});
    assert.deepEqual(aggregateAdmissionClassGrants([...protectedGrants, ...ceilingGrants, null, {}, { pool: "sim-protected" }, { pool: "sim-protected", limits: { admissionClasses: { noisy: null } } }],
      "sim-protected"), protectedTotals);
  });

  test("validateAdmissionClassGrantSet accepts grants that add up to the policy", () => {
    assert.deepEqual(validateAdmissionClassGrantSet(protectedGrants, "sim-protected", "protected"), protectedTotals);
    assert.deepEqual(validateAdmissionClassGrantSet(grants("sim-unlent", "unlent", 2), "sim-unlent", "unlent"), protectedTotals);
    assert.deepEqual(validateAdmissionClassGrantSet(ceilingGrants, "sim-ceilings", "ceilings"), ceilingTotals);
  });

  test("validateAdmissionClassGrantSet refuses a sum that is off, a class that is missing or extra, and an unknown policy", () => {
    assert.throws(() => validateAdmissionClassGrantSet(withNoisy(protectedGrants, 0, { maxInFlightTokens: 15_999 }), "sim-protected", "protected"),
      { message: "sim-protected noisy maxInFlightTokens sums to 63999; expected 64000" });
    assert.throws(() => validateAdmissionClassGrantSet(protectedGrants, "sim-protected", "ceilings"), { message: "sim-protected premium protectedConcurrent sums to 4; expected 0" });
    assert.throws(() => validateAdmissionClassGrantSet(protectedGrants.map((grant) => ({ ...grant, limits: { admissionClasses: { premium: grant.limits?.admissionClasses?.premium } } })),
      "sim-protected", "protected"), { message: "sim-protected grant set is missing class noisy" });
    assert.throws(() => validateAdmissionClassGrantSet([], "sim-protected", "protected"), { message: "sim-protected grant set is missing class premium" });
    assert.throws(() => validateAdmissionClassGrantSet(protectedGrants.map((grant, index) => (index === 0
      ? { ...grant, limits: { admissionClasses: { ...grant.limits?.admissionClasses, vip: { maxConcurrent: 1 } } } } : grant)), "sim-protected", "protected"),
      { message: "sim-protected grant set contains unexpected admission-class keys" });
    assert.throws(() => validateAdmissionClassGrantSet(protectedGrants, "sim-protected", "shared"), { message: "unknown class policy shared" });
  });

  test("validateAdmissionClassCeilings checks the hard ceilings alone", () => {
    assert.deepEqual(validateAdmissionClassCeilings(ceilingGrants, "sim-ceilings", "ceilings"), ceilingTotals);
    assert.deepEqual(validateAdmissionClassCeilings(protectedGrants, "sim-protected", "ceilings"), protectedTotals, "protected floors do not matter to it");
    assert.deepEqual(validateAdmissionClassCeilings(withNoisy(protectedGrants, 0, { protectedInFlightTokens: 1 }), "sim-protected", "protected").noisy.protectedInFlightTokens, 27_001);
    assert.throws(() => validateAdmissionClassCeilings(withNoisy(protectedGrants, 0, { maxInFlightTokens: 15_999 }), "sim-protected", "protected"),
      { message: "sim-protected noisy maxInFlightTokens sums to 63999; expected 64000" });
    assert.throws(() => validateAdmissionClassCeilings([], "sim-protected", "protected"), { message: "sim-protected grant set is missing class premium" });
    assert.throws(() => validateAdmissionClassCeilings(protectedGrants, "sim-protected", "other"), { message: "unknown class policy other" });
  });

  test("validateNoisyRequestFitsEveryGrant wants room for one noisy request in every grant", () => {
    assert.equal(validateNoisyRequestFitsEveryGrant(protectedGrants, "sim-protected"), true);
    assert.equal(validateNoisyRequestFitsEveryGrant(protectedGrants, "sim-protected", { requireProtected: true }), true);
    assert.equal(validateNoisyRequestFitsEveryGrant(ceilingGrants, "sim-ceilings"), true);
    assert.equal(validateNoisyRequestFitsEveryGrant(withNoisy(protectedGrants, 2, { protectedInFlightTokens: 7000 }), "sim-protected"), true, "a small floor matters only when it is asked for");
    assert.throws(() => validateNoisyRequestFitsEveryGrant(withNoisy(protectedGrants, 2, { protectedInFlightTokens: 7000 }), "sim-protected", { requireProtected: true }),
      { message: "sim-protected grant 3 gives noisy protectedInFlightTokens 7000; one protected request needs at least 8000" });
    assert.throws(() => validateNoisyRequestFitsEveryGrant(withNoisy(protectedGrants, 1, { maxInFlightTokens: 7999 }), "sim-protected"),
      { message: "sim-protected grant 2 gives noisy maxInFlightTokens 7999; one request needs at least 8000" });
    assert.throws(() => validateNoisyRequestFitsEveryGrant(ceilingGrants, "sim-ceilings", { requireProtected: true }),
      { message: "sim-ceilings grant 1 gives noisy protectedInFlightTokens 0; one protected request needs at least 8000" });
    assert.throws(() => validateNoisyRequestFitsEveryGrant(protectedGrants, "sim-none"), { message: "sim-none has no admission-class grants" });
    assert.throws(() => validateNoisyRequestFitsEveryGrant([{ pool: "p" }], "p"), { message: "p grant 1 gives noisy maxInFlightTokens 0; one request needs at least 8000" });
  });
});
