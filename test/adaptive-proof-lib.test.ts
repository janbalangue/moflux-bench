import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { adaptiveProof, adaptiveProofFailureMessage } from "../demo/adaptive-proof-lib.ts";
import type { SavedCapacity, SavedHandoff, SavedHeadroomPolicy } from "../types/sweep.ts";
import { HEADROOM_28_4, adaptiveArm, adaptiveCapacity, adaptiveLending, mofluxRecords, safeHandoff } from "./sweep-support.ts";
import type { AdaptiveArmOptions } from "./sweep-support.ts";

/** The failures of a one-seed sweep whose MoFlux arm is built from `options`. */
function failuresOf(options: AdaptiveArmOptions = {}, context?: string): string[] | undefined {
  const arm = adaptiveArm(7, options);
  return adaptiveProof([{ seed: 7, moflux: arm }], arm.capacity, context === undefined ? undefined : { context })?.failures;
}
const withHandoff = (handoff: SavedHandoff) => failuresOf({ lending: adaptiveLending(safeHandoff(handoff)) });

describe("adaptiveProof", () => {
  test("there is no proof for a sweep that did not run an adaptive profile", () => {
    const records = mofluxRecords([1, 2]);
    for (const capacity of [null, undefined, {}, { profile: null }, { profile: "static-31-1" }, { ...adaptiveCapacity(), profile: "adaptive-28-8" }]) {
      assert.equal(adaptiveProof(records, capacity), null);
    }
  });

  test("a sweep whose every seed lent, restored through a safe handoff and proved the admission passes", () => {
    const proof = adaptiveProof(mofluxRecords([1, 2]), adaptiveCapacity());
    assert.ok(proof);
    const { perSeed, ...verdict } = proof;
    assert.deepEqual(verdict, {
      profile: "adaptive-28-4",
      targets: { minimumInteractiveSuccessRate: 0.9, minimumBatchSuccesses: 4, maximumUpstream429s: 0 },
      policyMatches: true, proofContext: "default", idleOccupancyRequired: true,
      seeds: 2, passedSeeds: 2, zeroUpstream429Seeds: 2, interactiveTargetSeeds: 2, batchTargetSeeds: 2,
      occupancyObservedSeeds: 2, controllerObservedSeeds: 2, headroomObservedSeeds: 0, dataPlaneHeadroomObservedSeeds: 0, headroomEvidenceSeeds: 0,
      floorRestoredSeeds: 2, controllerFloorRestoredSeeds: 2, dataPlaneFloorRestoredSeeds: 2,
      handoffObservedSeeds: 2, handoffCommittedSeeds: 2, safeHandoffSeeds: 2, commitBeforeAdmissionSeeds: 2,
      exactAdmissionProofSeeds: 2, exactAdmissionProvenanceCompleteSeeds: 2, admissionOrderViolationSeeds: 0, admissionOrderInconclusiveSeeds: 0,
      handoffWithinSafetyDeadlineSeeds: 2, handoffBeatLeaseExpirySeeds: 0, noAppliedOverallocationSeeds: 2, batchServedSeeds: 2,
      passed: true, failures: [],
    });
    assert.deepEqual(perSeed.map((row) => row.seed), [1, 2]);
    assert.deepEqual(perSeed[0], {
      seed: 1, passed: true, upstream429s: 0, interactiveSuccessRate: 0.95, batchSuccessRate: 0.12, batchSuccess: 4, minimumBatchSuccesses: 4,
      interactiveTargetMet: true, batchTargetMet: true,
      occupancyLendingObserved: true, controllerLendingObserved: true, headroomLendingObserved: false, dataPlaneHeadroomObserved: false,
      floorRestored: true, controllerFloorRestored: true, dataPlaneFloorRestored: true,
      handoffObserved: true, handoffCommitted: true, handoffAborted: false, handoffAbortReason: null, handoffEveryDrainApplied: true,
      handoffSafeEventOrder: true, handoffCommitBeforeBatchAdmission: true,
      handoffAdmissionOrderingStatus: "proven_after_commit_by_successor_grant", handoffAdmissionOrderingProofSource: "tyr.stats.tyr.admissionProvenance",
      handoffExactAdmissionProvenanceComplete: true, handoffExactAdmissionProof: true, handoffAdmissionOrderViolated: false,
      handoffCommittedBeforeSafetyDeadline: true, handoffCommittedBeforeLeaseExpiry: false, handoffCommittedAt: "2026-08-08T20:00:27.900Z",
      handoffFirstBatchAdmissionWindow: { notBeforeAt: "2026-08-08T20:00:27.950Z", notAfterAt: "2026-08-08T20:00:28.050Z", widthMs: 100 },
      handoffSafetyDeadline: "2026-08-08T20:01:27.200Z", handoffFallbackDeadline: "2026-08-08T20:01:27.200Z", handoffSafetyDeadlineSource: "prepared_successor_grants",
      handoffPredecessorLeaseDeadline: "2026-08-08T20:00:27.700Z", handoffSuccessorGrantDeadline: "2026-08-08T20:01:27.200Z",
      duplicateDrainAckEvents: 0, lastDrainAckAt: null, drainReadiness: [], batchLastAttemptAtMs: null, batchLastLocalRejectAtMs: null,
      noAppliedOverallocation: true, borrowedSlots: 4, floorRestorationDurationMs: 500,
      batchFirstAdmissionGapMinMs: 50, batchFirstAdmissionGapMaxMs: 150, batchFirstResponseHeadersGapMs: 750, batchFirstSuccessGapMs: null,
      handoffDurationMs: 450, demandToDrainStartMs: 100, drainStartToAcknowledgedMs: 150, acknowledgedToCommitMs: 200,
      commitToFirstBatchAdmissionMinMs: 50, commitToFirstBatchAdmissionMaxMs: 150, demandToFirstBatchAdmissionMinMs: 500, demandToFirstBatchAdmissionMaxMs: 600,
      commitToFirstBatchResponseHeadersMs: 250, demandToFirstBatchResponseHeadersMs: 700,
      safetyTimeRemainingMs: 59_300, predecessorLeaseLeadMs: -200, leaseTimeAvoidedMs: 0,
    });
  });

  test("a seed without a MoFlux arm fails every check, and a sweep with no seeds proves nothing", () => {
    const proof = adaptiveProof([{ seed: 3 }], adaptiveCapacity());
    assert.equal(proof?.passed, false);
    assert.deepEqual(proof?.failures, [
      "seed 3: interactive success 0.0% < 90%, batch completions 0 < protected floor 4, no controller lending event, batch floor not restored, " +
        "no restoration handoff, applied capacity safety not proven, no batch success",
      "no seed showed idle occupancy above the static 28-slot floor",
    ]);
    assert.equal(proof?.perSeed[0].handoffAdmissionOrderingStatus, "unobserved");
    const empty = adaptiveProof([], adaptiveCapacity());
    assert.deepEqual([empty?.passed, empty?.seeds, empty?.failures], [false, 0, ["no seed showed idle occupancy above the static 28-slot floor"]]);
  });

  test("the policy has to be the exact 28/4 profile", () => {
    const mismatches: SavedCapacity[] = [
      { envelope: 31 }, { tokenBudget: 60_000 }, { batchTokenPercent: 50 }, { interactiveConcurrencySlots: 27 }, { batchConcurrencySlots: 5 },
      { policy: "interactive-first-static" }, { capacityGroup: null }, { demandPolicy: { enabled: false } }, { demandPolicy: null }, { pools: null },
      { pools: adaptiveCapacity().pools?.map((pool) => ({ ...pool, ceilingMaxConcurrent: 28 })) },
      { pools: adaptiveCapacity().pools?.map((pool) => (pool.name === "sim-batch" ? { ...pool, guaranteedTokenBudget: 39_999 } : pool)) },
    ];
    for (const change of mismatches) {
      const capacity = adaptiveCapacity(change);
      const proof = adaptiveProof(mofluxRecords([1], (seed) => adaptiveArm(seed, { capacity })), capacity);
      assert.deepEqual([proof?.policyMatches, proof?.passed, proof?.perSeed[0].passed], [false, false, false], JSON.stringify(change));
      assert.equal(proof?.failures[0], "capacity policy is not the exact adaptive-28-4 profile");
    }
    // A member with a headroom policy is not the demand-aware 28/4 profile, whatever the policy is called.
    const lends = { ...adaptiveCapacity({ headroomLending: HEADROOM_28_4 }), profile: "adaptive-28-4", policy: "interactive-first-demand-aware" };
    assert.equal(adaptiveProof(mofluxRecords([1]), lends)?.policyMatches, false);
  });

  test("names what each seed is missing", () => {
    assert.deepEqual(failuresOf(), []);
    assert.deepEqual(failuresOf({ interactive429s: 2, batch429s: 1 }), ["seed 7: 3 upstream 429s"]);
    assert.deepEqual(failuresOf({ interactiveSuccessRate: 0.899 }), ["seed 7: interactive success 89.9% < 90%"]);
    assert.deepEqual(failuresOf({ batchSuccess: 3 }), ["seed 7: batch completions 3 < protected floor 4"]);
    assert.deepEqual(failuresOf({ batchSuccess: 0 }), ["seed 7: batch completions 0 < protected floor 4, no batch success"]);
    assert.deepEqual(failuresOf({ lending: adaptiveLending(safeHandoff(), { lendingObserved: false }) }), ["seed 7: no controller lending event"]);
    assert.deepEqual(failuresOf({ lending: adaptiveLending(safeHandoff(), { floorRestored: false }) }), ["seed 7: batch floor not restored"]);
    assert.deepEqual(withHandoff({ appliedCapacity: { noAppliedOverallocation: false } }), ["seed 7: applied capacity safety not proven"]);
    assert.deepEqual(withHandoff({ appliedCapacity: null }), ["seed 7: applied capacity safety not proven"]);
    // The protected floor is the batch slots when the policy gives batch more than four.
    const six = adaptiveCapacity({ batchConcurrencySlots: 6 });
    assert.equal(adaptiveProof(mofluxRecords([1], (seed) => adaptiveArm(seed, { capacity: six, batchSuccess: 5 })), six)?.failures[1],
      "seed 1: batch completions 5 < protected floor 6");
  });

  test("says how a handoff fell short", () => {
    assert.deepEqual(withHandoff({ observed: false }), ["seed 7: no restoration handoff"]);
    assert.deepEqual(withHandoff({ aborted: true, abortReason: "drain_timeout", committedAt: null, safeEventOrder: false }),
      ["seed 7: handoff aborted (drain_timeout)"]);
    assert.deepEqual(withHandoff({ aborted: true, committedAt: null, safeEventOrder: false }), ["seed 7: handoff aborted"]);
    assert.deepEqual(withHandoff({ committedAt: null }), ["seed 7: handoff commit not observed"]);
    assert.deepEqual(withHandoff({ safeEventOrder: false }), ["seed 7: handoff order not proven safe"]);
    assert.deepEqual(withHandoff({ safeEventOrder: false, everyDrainApplied: false }), ["seed 7: not every drain grant was acknowledged before commit"]);
    // An uncommitted handoff is reported once, not also as an unsafe order.
    assert.deepEqual(withHandoff({ committedAt: null, safeEventOrder: false }), ["seed 7: handoff commit not observed"]);
  });

  test("the admission has to be proven under the successor grant, from complete provenance", () => {
    assert.deepEqual(withHandoff({ admissionOrderingStatus: "proven_before_commit_by_predecessor_grant", commitBeforeBatchAdmission: false }),
      ["seed 7: batch admission proven under predecessor authority"]);
    assert.deepEqual(withHandoff({ admissionOrderingStatus: "inconclusive" }), ["seed 7: exact successor-grant admission proof missing (inconclusive)"]);
    assert.deepEqual(withHandoff({ admissionOrderingProofSource: "tyr.stats.llm.admitted+provider.request_received", admissionOrderingStatus: "proven_after_commit" }),
      ["seed 7: exact successor-grant admission proof missing (proven_after_commit)"]);
    assert.deepEqual(withHandoff({ commitBeforeBatchAdmission: null }),
      ["seed 7: exact successor-grant admission proof missing (proven_after_commit_by_successor_grant)"]);
    assert.deepEqual(withHandoff({ exactAdmissionProvenance: { complete: false, droppedDelta: 1 }, admissionOrderingStatus: "inconclusive_provenance_loss" }),
      ["seed 7: exact Tyr admission provenance incomplete"]);
    const proof = adaptiveProof(mofluxRecords([1, 2, 3], (seed) => adaptiveArm(seed, { lending: adaptiveLending(safeHandoff(
      seed === 2 ? { admissionOrderingStatus: "proven_before_commit" } : seed === 3 ? { admissionOrderingStatus: null, exactAdmissionProvenance: null } : {})) })), adaptiveCapacity());
    assert.deepEqual([proof?.exactAdmissionProofSeeds, proof?.admissionOrderViolationSeeds, proof?.admissionOrderInconclusiveSeeds, proof?.passedSeeds], [1, 1, 1, 1]);
  });

  test("a commit has to beat the deadline that carried safety authority", () => {
    assert.deepEqual(withHandoff({ committedBeforeSafetyDeadline: false, safetyDeadline: "2026-08-08T20:00:27.900Z" }),
      ["seed 7: handoff exceeded its safety-authority deadline"]);
    assert.deepEqual(withHandoff({ committedBeforeSafetyDeadline: false, safetyDeadline: null, fallbackDeadline: "2026-08-08T20:00:27.000Z" }),
      ["seed 7: handoff exceeded its safety-authority deadline"]);
    assert.deepEqual(withHandoff({ committedBeforeSafetyDeadline: false }), ["seed 7: handoff successor safety deadline not proven"]);
    assert.deepEqual(withHandoff({ committedBeforeSafetyDeadline: false, safetyDeadline: null, fallbackDeadline: null }),
      ["seed 7: handoff successor safety deadline not proven"]);
    // A record from before the safety deadline existed is judged by the predecessor lease.
    assert.deepEqual(withHandoff({ committedBeforeSafetyDeadline: null, committedBeforeLeaseExpiry: true }), []);
    assert.deepEqual(withHandoff({ committedBeforeSafetyDeadline: null }), ["seed 7: handoff successor safety deadline not proven"]);
  });

  test("a row reads a record from before a field was renamed", () => {
    const proof = adaptiveProof([{ seed: 1, moflux: adaptiveArm(1, { lending: {
      idleWindow: { borrowed: true, borrowedSlots: 2 },
      floorReassertion: { admissionGapMs: 640, firstSuccessGapMs: 900 },
      controlPlane: { lendingObserved: true, floorRestored: true, handoff: safeHandoff({
        safetyDeadline: null, fallbackDeadline: "2026-08-08T20:00:40.000Z", commitToFirstBatchResponseHeadersMs: null, demandToFirstBatchResponseHeadersMs: null,
        commitToFirstBatchAdmissionMs: 210, demandToFirstBatchAdmissionMs: 660, safetyTimeRemainingMs: null, predecessorLeaseLeadMs: null, leaseTimeAvoidedMs: 300,
        duplicateDrainAckEvents: 2, lastDrainAckAt: "2026-08-08T20:00:27.750Z", drainReadiness: [{ grantId: "g" }],
      }) },
    } }) }], adaptiveCapacity());
    const row = proof?.perSeed[0];
    assert.deepEqual({
      safety: row?.handoffSafetyDeadline, fallback: row?.handoffFallbackDeadline, gap: row?.batchFirstResponseHeadersGapMs, success: row?.batchFirstSuccessGapMs,
      commit: row?.commitToFirstBatchResponseHeadersMs, demand: row?.demandToFirstBatchResponseHeadersMs, remaining: row?.safetyTimeRemainingMs,
      lead: row?.predecessorLeaseLeadMs, duplicates: row?.duplicateDrainAckEvents, lastAck: row?.lastDrainAckAt, readiness: row?.drainReadiness,
      controller: row?.controllerFloorRestored, dataPlane: row?.dataPlaneFloorRestored,
    }, {
      safety: "2026-08-08T20:00:40.000Z", fallback: "2026-08-08T20:00:40.000Z", gap: 640, success: 900, commit: 210, demand: 660, remaining: 300, lead: 300,
      duplicates: 2, lastAck: "2026-08-08T20:00:27.750Z", readiness: [{ grantId: "g" }], controller: false, dataPlane: false,
    });
  });

  test("idle occupancy above the floor is required on some seed, except where the workload keeps both classes busy", () => {
    const neverIdle = { lending: { ...adaptiveLending(), idleWindow: { borrowed: false, borrowedSlots: 0 } } };
    assert.deepEqual(failuresOf(neverIdle), ["no seed showed idle occupancy above the static 28-slot floor"]);
    assert.deepEqual(failuresOf(neverIdle, "headroom-compare"), []);
    const records = mofluxRecords([1, 2], (seed) => adaptiveArm(seed, seed === 1 ? neverIdle : {}));
    const oneSeed = adaptiveProof(records, adaptiveCapacity());
    assert.deepEqual([oneSeed?.occupancyObservedSeeds, oneSeed?.passed], [1, true]);
    const compare = adaptiveProof(mofluxRecords([1], (seed) => adaptiveArm(seed, neverIdle)), adaptiveCapacity(), { context: "headroom-compare" });
    assert.deepEqual([compare?.proofContext, compare?.idleOccupancyRequired, compare?.occupancyObservedSeeds, compare?.passed], ["headroom-compare", false, 0, true]);
  });

  test("a headroom profile also has to show its headroom lent, at the controller and in the applied limits of one seed", () => {
    const capacity = adaptiveCapacity({ headroomLending: HEADROOM_28_4 });
    const arm = (controller: boolean, dataPlane: boolean) => adaptiveArm(1, { capacity, lending: adaptiveLending(
      safeHandoff({ appliedCapacity: { noAppliedOverallocation: true, observedHeadroomTransfer: dataPlane } }), { headroomLendingObserved: controller }) });
    const none = adaptiveProof([{ seed: 1, moflux: arm(true, false) }, { seed: 2, moflux: arm(false, true) }], capacity);
    assert.deepEqual([none?.profile, none?.policyMatches, none?.headroomObservedSeeds, none?.dataPlaneHeadroomObservedSeeds, none?.headroomEvidenceSeeds, none?.passedSeeds, none?.passed],
      ["adaptive-headroom-28-4", true, 1, 1, 0, 2, false]);
    assert.deepEqual(none?.failures, ["no seed proved interactive-to-batch headroom lending at both controller and data plane"]);
    const one = adaptiveProof([{ seed: 1, moflux: arm(true, true) }, { seed: 2, moflux: arm(false, false) }], capacity);
    assert.deepEqual([one?.headroomEvidenceSeeds, one?.passed, one?.failures], [1, true, []]);
  });

  test("each headroom profile matches only its own lend caps", () => {
    const lend1: SavedHeadroomPolicy = { ...HEADROOM_28_4, maxDemandingConcurrentLend: 1 };
    const matches = (profile: string, headroomLending?: SavedHeadroomPolicy, change: SavedCapacity = {}) =>
      adaptiveProof(mofluxRecords([1]), adaptiveCapacity({ profile, headroomLending, ...change }))?.policyMatches;
    assert.equal(matches("adaptive-headroom-28-4", HEADROOM_28_4), true);
    assert.equal(matches("adaptive-headroom-28-4-lend1", lend1), true);
    assert.equal(matches("adaptive-headroom-28-4", lend1), false);
    assert.equal(matches("adaptive-headroom-28-4-lend1", HEADROOM_28_4), false);
    assert.equal(matches("adaptive-headroom-28-4", { ...HEADROOM_28_4, demandingSustainMs: null }), false);
    assert.equal(matches("adaptive-headroom-28-4", undefined), false);
    assert.equal(matches("adaptive-headroom-28-4", HEADROOM_28_4, { policy: "interactive-first-demand-aware" }), false);
  });
});

describe("adaptiveProofFailureMessage", () => {
  test("is null for a proof that passed, and joins the failures of one that did not", () => {
    assert.equal(adaptiveProofFailureMessage(adaptiveProof(mofluxRecords([1, 2]), adaptiveCapacity())), null);
    assert.equal(adaptiveProofFailureMessage({ passed: true, failures: ["ignored"] }), null);
    assert.equal(adaptiveProofFailureMessage({ passed: false, failures: ["seed 1: no batch success", "seed 2: handoff aborted"] }),
      "seed 1: no batch success; seed 2: handoff aborted");
    assert.equal(adaptiveProofFailureMessage({ passed: false, failures: [] }), "adaptive proof did not pass on every seed");
  });

  test("says so when the run was not adaptive", () => {
    assert.equal(adaptiveProofFailureMessage(null), "the run did not use an adaptive 28/4 capacity profile");
    assert.equal(adaptiveProofFailureMessage(undefined), "the run did not use an adaptive 28/4 capacity profile");
    assert.equal(adaptiveProofFailureMessage(adaptiveProof(mofluxRecords([1]), { profile: "static-31-1" })), "the run did not use an adaptive 28/4 capacity profile");
  });
});
