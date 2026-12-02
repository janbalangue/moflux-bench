import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { armMetrics } from "../demo/arm-metrics-lib.ts";
import type { SavedHandoff, SweepArmSummary, SweepClassSummary } from "../types/sweep.ts";

const cls = (overrides: Partial<SweepClassSummary> = {}): SweepClassSummary => ({
  successRate: 0.9, retryAmplification: 1.2, localReject: 2, upstreamReject: 0,
  latencyMs: { p50: 800, p95: 1200 }, ttftMs: { p50: 100, p95: 200 }, ...overrides,
});
const batchClass = (overrides: Partial<SweepClassSummary> = {}) => cls({ successRate: 0.5, localReject: 3, upstreamReject: 1, ...overrides });
const summary = (overrides: Partial<SweepArmSummary> = {}): SweepArmSummary => ({
  classes: { interactive: cls(), batch: batchClass() }, ...overrides,
});
const withHandoff = (handoff: SavedHandoff) => armMetrics(summary({ lending: { controlPlane: { handoff } } }));

/** Every value is different, so a metric read from the wrong field shows. */
const handoff: SavedHandoff = {
  observed: true, safeEventOrder: true, commitBeforeBatchAdmission: true,
  admissionOrderingStatus: "proven_after_commit_by_successor_grant", admissionOrderingProofSource: "tyr.stats.tyr.admissionProvenance",
  exactAdmissionProvenance: { complete: true, droppedDelta: 0, captureFailuresDelta: 1 },
  committedBeforeSafetyDeadline: true, committedBeforeLeaseExpiry: false,
  appliedCapacity: { observedHeadroomTransfer: true, noAppliedOverallocation: true },
  handoffDurationMs: 201, demandToDrainStartMs: 202, drainStartToAcknowledgedMs: 203, acknowledgedToCommitMs: 204,
  attemptToFirstBatchAdmissionMinMs: 205, attemptToFirstBatchAdmissionMaxMs: 206,
  commitToFirstBatchAdmissionMinMs: 207, commitToFirstBatchAdmissionMaxMs: 208,
  demandToFirstBatchAdmissionMinMs: 209, demandToFirstBatchAdmissionMaxMs: 210,
  commitToFirstBatchResponseHeadersMs: 211, demandToFirstBatchResponseHeadersMs: 212,
  commitToFirstBatchAdmissionMs: 213, demandToFirstBatchAdmissionMs: 214,
  safetyTimeRemainingMs: 215, predecessorLeaseLeadMs: 216, leaseTimeAvoidedMs: 217,
};

describe("armMetrics", () => {
  test("an arm that recorded only its two classes reports their rates and counts, and null for the rest", () => {
    const metrics = armMetrics(summary());
    assert.deepEqual(Object.fromEntries(Object.entries(metrics).filter(([, value]) => value !== null)), {
      interactiveSuccessRate: 0.9, interactiveGoodputRps: 0, interactiveP50Ms: 800, interactiveP95Ms: 1200, interactiveTailRatio: 1.5,
      interactiveTtftP50Ms: 100, interactiveTtftP95Ms: 200, interactiveRetryAmplification: 1.2, batchSuccessRate: 0.5,
      localRejects: 5, rejectionSnapshotsCaptured: 0, rejectionSnapshotsWithDetail: 0,
      globalConstraintRejects: 0, admissionClassConstraintRejects: 0, admissionClassProtectionRejects: 0, unspecifiedConstraintRejects: 0,
      upstream429s: 1, peakActive: 0, coordinatorLatencyMs: 0,
    });
    assert.equal(Object.keys(metrics).length, 77);
    assert.ok(Object.values(metrics).every((value) => value !== undefined));
  });

  test("every metric comes from its own field of the summary", () => {
    const metrics = armMetrics(summary({
      config: { durationMs: 10_000 },
      classes: {
        interactive: cls({
          success: 90,
          localRejectConstraints: { global: 3, admission_class: 4, admission_class_protection: 5, unspecified: 6 },
          bindingConstraint: { budgetLimited: 15, concurrencyLimited: 25, tokenBoundShare: 0.375 },
          requestSizes: { p50: 1215, p95: 2400, spread: 32 },
        }),
        batch: batchClass({ upstreamReject: 7, localRejectConstraints: { global: 10, unspecified: 1 }, responseHeadersGapMs: 310, admissionGapMs: 999 }),
      },
      simCounters: { peakActive: 32 },
      coordinatorLatencyMs: 15, coordinatorOnAdmissionPath: true, coordinatorLadderRungMs: 30,
      admissionDecision: {
        status: "measured",
        outcomes: { admitted: { decisionMsAvg: 0.21, decisions: 400, queueWaitMsAvg: 0.05 }, rejected: { decisionMsAvg: 0.11, decisions: 60, queueWaitMsAvg: 0.02 } },
        instrumentationOverhead: { runtimeTaxNsPerDecision: 180, reportedTimerFloorNs: 42 },
        overheadMsAvg: 0.19, decisions: 460, totalDecisions: 461,
      },
      health: { unattributed: 2 },
      lending: {
        idleWindow: { borrowedSlots: 3, borrowed: true },
        floorReassertion: { admissionGapMinMs: 101, admissionGapMaxMs: 102, responseHeadersGapMs: 103, admissionGapMs: 104, firstSuccessGapMs: 105 },
        controlPlane: {
          lendingObserved: true, headroomLendingObserved: false, floorRestored: true, controllerFloorRestored: true,
          dataPlaneFloorRestored: false, restorationDurationMs: 4000, handoff,
        },
      },
    }));
    assert.deepEqual(metrics, {
      interactiveSuccessRate: 0.9, interactiveGoodputRps: 9, interactiveP50Ms: 800, interactiveP95Ms: 1200, interactiveTailRatio: 1.5,
      interactiveTtftP50Ms: 100, interactiveTtftP95Ms: 200, interactiveRetryAmplification: 1.2, batchSuccessRate: 0.5,
      localRejects: 5, rejectionSnapshotsCaptured: 0, rejectionSnapshotsWithDetail: 0,
      globalConstraintRejects: 13, admissionClassConstraintRejects: 4, admissionClassProtectionRejects: 5, unspecifiedConstraintRejects: 7,
      upstream429s: 7, peakActive: 32, batchResponseHeadersGapMs: 310,
      coordinatorLatencyMs: 15, coordinatorOnAdmissionPath: true, coordinatorLadderRungMs: 30,
      admissionDecisionAdmittedMs: 0.21, admissionDecisionRejectedMs: 0.11, admissionDecisionAdmittedSamples: 400, admissionDecisionRejectedSamples: 60,
      admissionQueueWaitAdmittedMs: 0.05, admissionQueueWaitRejectedMs: 0.02, admissionDecisionStatus: "measured",
      instrumentationRuntimeTaxNs: 180, instrumentationTimerFloorNs: 42, admissionOverheadMs: 0.19, admissionDecisionSamples: 460,
      unattributedFailures: 2, budgetLimitedRejects: 15, concurrencyLimitedRejects: 25, tokenBoundShare: 0.375,
      requestSizeP50: 1215, requestSizeP95: 2400, requestSizeSpread: 32,
      borrowedSlots: 3, occupancyLendingObserved: true, controllerLendingObserved: true, headroomLendingObserved: false, dataPlaneHeadroomObserved: true,
      floorRestored: true, controllerFloorRestored: true, dataPlaneFloorRestored: false, floorRestorationDurationMs: 4000,
      batchFloorAdmissionGapMinMs: 101, batchFloorAdmissionGapMaxMs: 102, batchFloorResponseHeadersGapMs: 103, batchFloorFirstSuccessGapMs: 105,
      handoffObserved: true, handoffSafeEventOrder: true, handoffCommitBeforeBatchAdmission: true,
      handoffAdmissionOrderingStatus: "proven_after_commit_by_successor_grant", handoffAdmissionOrderingProofSource: "tyr.stats.tyr.admissionProvenance",
      handoffExactAdmissionProvenanceComplete: true, handoffAdmissionProvenanceDroppedDelta: 0, handoffAdmissionProvenanceCaptureFailuresDelta: 1,
      handoffCommittedBeforeSafetyDeadline: true, handoffCommittedBeforeLeaseExpiry: false, noAppliedOverallocation: true,
      handoffDurationMs: 201, demandToDrainStartMs: 202, drainStartToAcknowledgedMs: 203, acknowledgedToCommitMs: 204,
      commitToFirstBatchAdmissionMinMs: 207, commitToFirstBatchAdmissionMaxMs: 208, demandToFirstBatchAdmissionMinMs: 209, demandToFirstBatchAdmissionMaxMs: 210,
      commitToFirstBatchResponseHeadersMs: 211, demandToFirstBatchResponseHeadersMs: 212,
      safetyTimeRemainingMs: 215, predecessorLeaseLeadMs: 216, leaseTimeAvoidedMs: 217,
    });
  });

  test("interactive goodput is completions per second of the configured run, or of the scenario's when the summary has no configuration", () => {
    const interactive = cls({ success: 45 });
    const goodput = (overrides: Partial<SweepArmSummary>) => armMetrics(summary({ classes: { interactive, batch: batchClass() }, ...overrides })).interactiveGoodputRps;
    assert.equal(goodput({ config: { durationMs: 30_000 } }), 1.5);
    assert.equal(goodput({ config: { durationMs: 30_000 }, scenario: { workload: { durationMs: 10_000 } } }), 1.5);
    assert.equal(goodput({ scenario: { workload: { durationMs: 10_000 } } }), 4.5);
    assert.equal(goodput({ config: { durationMs: null }, scenario: { workload: { durationMs: 45_000 } } }), 1);
    assert.equal(goodput({}), 0);
    assert.equal(goodput({ config: { durationMs: 0 } }), 0);
    assert.equal(armMetrics(summary({ config: { durationMs: 30_000 } })).interactiveGoodputRps, 0);
  });

  test("the tail ratio is p95 over p50, and zero when the class completed nothing", () => {
    const ratio = (p50: number | null, p95: number | null) =>
      armMetrics(summary({ classes: { interactive: cls({ latencyMs: { p50, p95 } }), batch: batchClass() } })).interactiveTailRatio;
    assert.equal(ratio(1000, 2500), 2.5);
    assert.equal(ratio(400, 400), 1);
    assert.equal(ratio(0, 900), 0);
    assert.equal(ratio(null, null), 0);
    assert.ok(Number.isNaN(ratio(500, Number.NaN)));
  });

  test("counts the rejection snapshots of both classes, and those that carry the admission layer's detail", () => {
    const metrics = armMetrics(summary({ classes: {
      interactive: cls({ localRejectSnapshots: [{ detail: { budget: 1 } }, { detail: null }, {}, null, { detail: 0 }] }),
      batch: batchClass({ localRejectSnapshots: [{ detail: "" }] }),
    } }));
    assert.equal(metrics.rejectionSnapshotsCaptured, 6);
    assert.equal(metrics.rejectionSnapshotsWithDetail, 3);
    const none = armMetrics(summary({ classes: { interactive: cls({ localRejectSnapshots: null }), batch: batchClass({ localRejectSnapshots: [] }) } }));
    assert.deepEqual([none.rejectionSnapshotsCaptured, none.rejectionSnapshotsWithDetail], [0, 0]);
  });

  test("an arm that consults no coordinator records zero, while the rung it ran at is kept apart", () => {
    const metrics = armMetrics(summary({ coordinatorOnAdmissionPath: false, coordinatorLadderRungMs: 50 }));
    assert.deepEqual([metrics.coordinatorLatencyMs, metrics.coordinatorOnAdmissionPath, metrics.coordinatorLadderRungMs], [0, false, 50]);
  });

  test("reads a summary from before a field was renamed", () => {
    // Before 0.10.0 the response-header gap was called an admission gap.
    assert.equal(armMetrics(summary({ classes: { interactive: cls(), batch: batchClass({ admissionGapMs: 420 }) } })).batchResponseHeadersGapMs, 420);
    const reassertion = armMetrics(summary({ lending: { floorReassertion: { admissionGapMs: 104 } } }));
    assert.deepEqual([reassertion.batchFloorResponseHeadersGapMs, reassertion.batchFloorAdmissionGapMinMs, reassertion.batchFloorAdmissionGapMaxMs], [104, null, null]);
    // Before 0.26.0 the decisions were pooled, under either of two names.
    const pooled = armMetrics(summary({ admissionDecision: { overheadMsAvg: 0.3, totalDecisions: 77 } }));
    assert.deepEqual([pooled.admissionOverheadMs, pooled.admissionDecisionSamples, pooled.admissionDecisionAdmittedMs], [0.3, 77, null]);
    // Before 0.21 the response-header timings were called admission timings, and the lease lead was time avoided.
    const old = withHandoff({ commitToFirstBatchAdmissionMs: 213, demandToFirstBatchAdmissionMs: 214, leaseTimeAvoidedMs: 217, committedBeforeLeaseExpiry: true });
    assert.deepEqual({
      commit: old.commitToFirstBatchResponseHeadersMs, demand: old.demandToFirstBatchResponseHeadersMs, safety: old.safetyTimeRemainingMs,
      lead: old.predecessorLeaseLeadMs, avoided: old.leaseTimeAvoidedMs, beforeDeadline: old.handoffCommittedBeforeSafetyDeadline, beforeExpiry: old.handoffCommittedBeforeLeaseExpiry,
    }, { commit: 213, demand: 214, safety: 217, lead: 217, avoided: 217, beforeDeadline: true, beforeExpiry: true });
  });

  test("the floor's admission gap falls back to the handoff's own bounds", () => {
    const fromHandoff = withHandoff({ attemptToFirstBatchAdmissionMinMs: 205, attemptToFirstBatchAdmissionMaxMs: 206 });
    assert.deepEqual([fromHandoff.batchFloorAdmissionGapMinMs, fromHandoff.batchFloorAdmissionGapMaxMs], [205, 206]);
    const both = armMetrics(summary({ lending: {
      floorReassertion: { admissionGapMinMs: 101, admissionGapMaxMs: 102 },
      controlPlane: { handoff: { attemptToFirstBatchAdmissionMinMs: 205, attemptToFirstBatchAdmissionMaxMs: 206 } },
    } }));
    assert.deepEqual([both.batchFloorAdmissionGapMinMs, both.batchFloorAdmissionGapMaxMs], [101, 102]);
  });
});
