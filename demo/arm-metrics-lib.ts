/**
 * arm-metrics-lib.ts — the metrics a seed sweep takes from one arm's summary.
 *
 * `seed-sweep-lib.ts` aggregates them across seeds. They are flat on purpose:
 * each is one number, flag or label, so a sweep can report its median and
 * range, and a comparison of two policies can read the same name from both.
 */

import type { Percentiles } from "../types/summary.ts";
import type { SweepArmSummary } from "../types/sweep.ts";

function tailRatio(summary: SweepArmSummary): number {
  const latency: Partial<Percentiles> = summary?.classes?.interactive?.latencyMs ?? {};
  return Number(latency.p50) > 0 ? Number(latency.p95) / Number(latency.p50) : 0;
}

function interactiveGoodput(summary: SweepArmSummary): number {
  const durationMs = Number(summary?.config?.durationMs ?? summary?.scenario?.workload?.durationMs ?? 0);
  return durationMs > 0
    ? Number(summary?.classes?.interactive?.success ?? 0) / (durationMs / 1000)
    : 0;
}

export function armMetrics(summary: SweepArmSummary) {
  const interactive = summary.classes.interactive;
  const batch = summary.classes.batch;
  const constraintRejects = (constraint: string): number =>
    Number(interactive.localRejectConstraints?.[constraint] ?? 0) +
    Number(batch.localRejectConstraints?.[constraint] ?? 0);
  const rejectionSnapshotsCaptured =
    (Array.isArray(interactive.localRejectSnapshots) ? interactive.localRejectSnapshots.length : 0) +
    (Array.isArray(batch.localRejectSnapshots) ? batch.localRejectSnapshots.length : 0);
  const rejectionSnapshotsWithDetail = [
    ...(Array.isArray(interactive.localRejectSnapshots) ? interactive.localRejectSnapshots : []),
    ...(Array.isArray(batch.localRejectSnapshots) ? batch.localRejectSnapshots : []),
  ].filter((snapshot) => snapshot?.detail !== null && snapshot?.detail !== undefined).length;
  return {
    interactiveSuccessRate: interactive.successRate,
    interactiveGoodputRps: interactiveGoodput(summary),
    interactiveP50Ms: interactive.latencyMs.p50,
    interactiveP95Ms: interactive.latencyMs.p95,
    interactiveTailRatio: tailRatio(summary),
    interactiveTtftP50Ms: interactive.ttftMs.p50,
    interactiveTtftP95Ms: interactive.ttftMs.p95,
    interactiveRetryAmplification: interactive.retryAmplification,
    batchSuccessRate: batch.successRate,
    localRejects: interactive.localReject + batch.localReject,
    rejectionSnapshotsCaptured,
    rejectionSnapshotsWithDetail,
    globalConstraintRejects: constraintRejects("global"),
    admissionClassConstraintRejects: constraintRejects("admission_class"),
    admissionClassProtectionRejects: constraintRejects("admission_class_protection"),
    unspecifiedConstraintRejects: constraintRejects("unspecified"),
    upstream429s: interactive.upstreamReject + batch.upstreamReject,
    peakActive: Number(summary.simCounters?.peakActive ?? 0),
    batchResponseHeadersGapMs:
      summary.classes.batch?.responseHeadersGapMs ??
      summary.classes.batch?.admissionGapMs ?? null,
    // Truthful per arm since 0.19.0: an arm that does not consult a coordinator
    // while admitting records 0 however far away the rung set the coordinator.
    // The rung itself is carried separately so a ladder can still prove which
    // sweep produced this file.
    coordinatorLatencyMs: summary.coordinatorLatencyMs ?? 0,
    coordinatorOnAdmissionPath: summary.coordinatorOnAdmissionPath ?? null,
    coordinatorLadderRungMs: summary.coordinatorLadderRungMs ?? null,
    // 0.26.0 direct admission timing. Headline values are per outcome; a pooled
    // mean would compare different admitted/rejected mixtures across arms.
    admissionDecisionAdmittedMs: summary.admissionDecision?.outcomes?.admitted?.decisionMsAvg ?? null,
    admissionDecisionRejectedMs: summary.admissionDecision?.outcomes?.rejected?.decisionMsAvg ?? null,
    admissionDecisionAdmittedSamples: summary.admissionDecision?.outcomes?.admitted?.decisions ?? null,
    admissionDecisionRejectedSamples: summary.admissionDecision?.outcomes?.rejected?.decisions ?? null,
    admissionQueueWaitAdmittedMs: summary.admissionDecision?.outcomes?.admitted?.queueWaitMsAvg ?? null,
    admissionQueueWaitRejectedMs: summary.admissionDecision?.outcomes?.rejected?.queueWaitMsAvg ?? null,
    admissionDecisionStatus: summary.admissionDecision?.status ?? null,
    instrumentationRuntimeTaxNs: summary.admissionDecision?.instrumentationOverhead?.runtimeTaxNsPerDecision ?? null,
    instrumentationTimerFloorNs: summary.admissionDecision?.instrumentationOverhead?.reportedTimerFloorNs ?? null,
    // Legacy pooled fields remain readable for pre-0.26 evidence only.
    admissionOverheadMs: summary.admissionDecision?.overheadMsAvg ?? null,
    admissionDecisionSamples: summary.admissionDecision?.decisions ?? summary.admissionDecision?.totalDecisions ?? null,
    unattributedFailures: summary.health?.unattributed ?? null,
    // Which limit actually refused work. Without these in the aggregate, a
    // reader has to open five per-seed files to learn whether the token budget
    // decided anything — and a comparison between a token-aware arm and a
    // concurrency-only one is uninterpretable until they do.
    budgetLimitedRejects: interactive.bindingConstraint?.budgetLimited ?? null,
    concurrencyLimitedRejects: interactive.bindingConstraint?.concurrencyLimited ?? null,
    tokenBoundShare: interactive.bindingConstraint?.tokenBoundShare ?? null,
    // The realized workload, so a claimed size distribution can be checked
    // against what the arm was actually offered.
    requestSizeP50: interactive.requestSizes?.p50 ?? null,
    requestSizeP95: interactive.requestSizes?.p95 ?? null,
    requestSizeSpread: interactive.requestSizes?.spread ?? null,
    borrowedSlots: summary.lending?.idleWindow?.borrowedSlots ?? null,
    occupancyLendingObserved: summary.lending?.idleWindow?.borrowed ?? null,
    controllerLendingObserved: summary.lending?.controlPlane?.lendingObserved ?? null,
    headroomLendingObserved: summary.lending?.controlPlane?.headroomLendingObserved ?? null,
    dataPlaneHeadroomObserved:
      summary.lending?.controlPlane?.handoff?.appliedCapacity?.observedHeadroomTransfer ?? null,
    floorRestored: summary.lending?.controlPlane?.floorRestored ?? null,
    controllerFloorRestored: summary.lending?.controlPlane?.controllerFloorRestored ?? null,
    dataPlaneFloorRestored: summary.lending?.controlPlane?.dataPlaneFloorRestored ?? null,
    floorRestorationDurationMs: summary.lending?.controlPlane?.restorationDurationMs ?? null,
    batchFloorAdmissionGapMinMs:
      summary.lending?.floorReassertion?.admissionGapMinMs ??
      summary.lending?.controlPlane?.handoff?.attemptToFirstBatchAdmissionMinMs ?? null,
    batchFloorAdmissionGapMaxMs:
      summary.lending?.floorReassertion?.admissionGapMaxMs ??
      summary.lending?.controlPlane?.handoff?.attemptToFirstBatchAdmissionMaxMs ?? null,
    batchFloorResponseHeadersGapMs:
      summary.lending?.floorReassertion?.responseHeadersGapMs ??
      summary.lending?.floorReassertion?.admissionGapMs ?? null,
    batchFloorFirstSuccessGapMs: summary.lending?.floorReassertion?.firstSuccessGapMs ?? null,
    handoffObserved: summary.lending?.controlPlane?.handoff?.observed ?? null,
    handoffSafeEventOrder: summary.lending?.controlPlane?.handoff?.safeEventOrder ?? null,
    handoffCommitBeforeBatchAdmission:
      summary.lending?.controlPlane?.handoff?.commitBeforeBatchAdmission ?? null,
    handoffAdmissionOrderingStatus:
      summary.lending?.controlPlane?.handoff?.admissionOrderingStatus ?? null,
    handoffAdmissionOrderingProofSource:
      summary.lending?.controlPlane?.handoff?.admissionOrderingProofSource ?? null,
    handoffExactAdmissionProvenanceComplete:
      summary.lending?.controlPlane?.handoff?.exactAdmissionProvenance?.complete ?? null,
    handoffAdmissionProvenanceDroppedDelta:
      summary.lending?.controlPlane?.handoff?.exactAdmissionProvenance?.droppedDelta ?? null,
    handoffAdmissionProvenanceCaptureFailuresDelta:
      summary.lending?.controlPlane?.handoff?.exactAdmissionProvenance?.captureFailuresDelta ?? null,
    handoffCommittedBeforeSafetyDeadline:
      summary.lending?.controlPlane?.handoff?.committedBeforeSafetyDeadline ??
      summary.lending?.controlPlane?.handoff?.committedBeforeLeaseExpiry ?? null,
    handoffCommittedBeforeLeaseExpiry:
      summary.lending?.controlPlane?.handoff?.committedBeforeLeaseExpiry ?? null,
    noAppliedOverallocation:
      summary.lending?.controlPlane?.handoff?.appliedCapacity?.noAppliedOverallocation ?? null,
    handoffDurationMs: summary.lending?.controlPlane?.handoff?.handoffDurationMs ?? null,
    demandToDrainStartMs: summary.lending?.controlPlane?.handoff?.demandToDrainStartMs ?? null,
    drainStartToAcknowledgedMs:
      summary.lending?.controlPlane?.handoff?.drainStartToAcknowledgedMs ?? null,
    acknowledgedToCommitMs:
      summary.lending?.controlPlane?.handoff?.acknowledgedToCommitMs ?? null,
    commitToFirstBatchAdmissionMinMs:
      summary.lending?.controlPlane?.handoff?.commitToFirstBatchAdmissionMinMs ?? null,
    commitToFirstBatchAdmissionMaxMs:
      summary.lending?.controlPlane?.handoff?.commitToFirstBatchAdmissionMaxMs ?? null,
    demandToFirstBatchAdmissionMinMs:
      summary.lending?.controlPlane?.handoff?.demandToFirstBatchAdmissionMinMs ?? null,
    demandToFirstBatchAdmissionMaxMs:
      summary.lending?.controlPlane?.handoff?.demandToFirstBatchAdmissionMaxMs ?? null,
    commitToFirstBatchResponseHeadersMs:
      summary.lending?.controlPlane?.handoff?.commitToFirstBatchResponseHeadersMs ??
      summary.lending?.controlPlane?.handoff?.commitToFirstBatchAdmissionMs ?? null,
    demandToFirstBatchResponseHeadersMs:
      summary.lending?.controlPlane?.handoff?.demandToFirstBatchResponseHeadersMs ??
      summary.lending?.controlPlane?.handoff?.demandToFirstBatchAdmissionMs ?? null,
    safetyTimeRemainingMs:
      summary.lending?.controlPlane?.handoff?.safetyTimeRemainingMs ??
      summary.lending?.controlPlane?.handoff?.leaseTimeAvoidedMs ?? null,
    predecessorLeaseLeadMs:
      summary.lending?.controlPlane?.handoff?.predecessorLeaseLeadMs ??
      summary.lending?.controlPlane?.handoff?.leaseTimeAvoidedMs ?? null,
    leaseTimeAvoidedMs: summary.lending?.controlPlane?.handoff?.leaseTimeAvoidedMs ?? null,
  };
}

/** One arm's metrics on one seed. */
export type ArmMetrics = ReturnType<typeof armMetrics>;
