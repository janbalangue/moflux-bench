/**
 * lending-evidence-lib.ts — what a demand-aware capacity group did during a
 * run, read from Latchflo's events, demand and grants and from Tyr's samples.
 *
 * `capacity-group-lib.ts` configures the group. `handoff-evidence-lib.ts`
 * holds the readings of the restoration handoff that this summary is
 * assembled from.
 */

import { DEFAULT_CAPACITY_GROUP_NAME } from "./capacity-group-lib.ts";
import {
  admissionOrdering,
  correlateAppliedCapacity,
  demandingHeadroomLending,
  drainAcknowledgments,
  drainGrantReadiness,
  eventTime,
  finiteNumber,
  firstBatchAdmissionWindow,
  handoffDeadlines,
  iso,
  parsedTime,
} from "./handoff-evidence-lib.ts";
import type { AppliedCapacity } from "./handoff-evidence-lib.ts";
import { selectRestorationHandoff } from "./handoff-lineage-lib.ts";
import type {
  AllocatedMember,
  ControllerEvent,
  DemandRecord,
  HandoffGrant,
  RebalanceResult,
} from "../types/grant-lineage.ts";

/** What `summarizeControllerLending` reads. Every field has a default. */
export interface ControllerLendingInput {
  groupName?: string;
  /** The controller's events, demand records and grants, as its endpoints list them. */
  events?: ControllerEvent[];
  demand?: DemandRecord[];
  grants?: HandoffGrant[];
  /** The response to the run's final rebalance. */
  finalRebalance?: RebalanceResult | null;
  batchPool?: string;
  batchGuaranteedMaxConcurrent?: number;
  batchGuaranteedTokenBudget?: number;
  interactiveGuaranteedMaxConcurrent?: number | null;
  interactiveGuaranteedTokenBudget?: number | null;
  /** The interactive member's headroom policy. Its lend caps bound what counts as headroom lending. */
  interactiveHeadroomLending?: {
    maxDemandingConcurrentLend?: number | null;
    maxDemandingTokenLend?: number | null;
  } | null;
  /** When the load generator started, and how long the run it measured was. */
  loadgenStartedAtEpochMs?: number | null;
  measuredRunDurationMs?: number | null;
  /** The batch class's first attempt and first response headers, as offsets into the run. */
  batchFirstAttemptAtMs?: number | null;
  batchFirstResponseHeadersAtMs?: number | null;
  /** The response-header offset under the name it had before 0.21. */
  batchFirstAdmissionAtMs?: number | null;
  batchModel?: string;
  /** The simulator's counters, for when it first received a request for the batch model. */
  providerCounters?: { firstRequestReceivedAtEpochMsByModel?: Readonly<Record<string, unknown>> | null } | null;
  appliedCapacity?: AppliedCapacity | null;
}

function eventMembers(event: ControllerEvent | null | undefined): AllocatedMember[] {
  return Array.isArray(event?.payload?.members) ? event.payload.members : [];
}

function allocatedFloor(
  event: ControllerEvent | null | undefined,
  pool: string,
  guaranteedMaxConcurrent: number,
  guaranteedTokenBudget: number,
): boolean {
  const member = eventMembers(event).find((candidate) => candidate?.pool === pool);
  if (!member) return false;
  const concurrent = Number(member?.allocated?.maxConcurrent ?? 0);
  const tokens = Number(member?.allocated?.tokenBudget ?? 0);
  return concurrent >= guaranteedMaxConcurrent && tokens >= guaranteedTokenBudget;
}

const delta = (from: number | null, to: number | null): number | null =>
  from !== null && to !== null && Number.isFinite(from) && Number.isFinite(to) && to >= from
    ? to - from
    : null;

/**
 * Converts raw /v1/events, /v1/demand, and the final rebalance response into a
 * compact, publishable proof record. The event stream remains the source of
 * truth for lending; occupancy alone is deliberately not enough.
 */
export function summarizeControllerLending({
  groupName = DEFAULT_CAPACITY_GROUP_NAME,
  events = [],
  demand = [],
  grants = [],
  finalRebalance = null,
  batchPool = "sim-batch",
  batchGuaranteedMaxConcurrent = 1,
  batchGuaranteedTokenBudget = 1,
  interactiveGuaranteedMaxConcurrent = null,
  interactiveGuaranteedTokenBudget = null,
  interactiveHeadroomLending = null,
  loadgenStartedAtEpochMs = null,
  measuredRunDurationMs = null,
  batchFirstAttemptAtMs = null,
  batchFirstResponseHeadersAtMs = null,
  // Compatibility only for synthetic fixtures and pre-0.21 callers. This was
  // client-visible 2xx timing, not an admission timestamp.
  batchFirstAdmissionAtMs = null,
  batchModel = "sim-model-batch",
  providerCounters = null,
  appliedCapacity = null,
}: ControllerLendingInput) {
  const allEvents = [...events].sort((a, b) => Number(a?.id ?? 0) - Number(b?.id ?? 0));
  const relevant = allEvents.filter(
    (event) =>
      (event?.entityType === "capacity_group" && event?.entityId === groupName) ||
      event?.payload?.capacityGroup === groupName,
  );
  const lending = relevant.filter((event) => event.type === "capacity_group.lending_observed");
  // Direction-only candidates are retained for diagnostics. They are not
  // demanding-state headroom proof until the event is shown to occur inside
  // the measured workload and within the configured active-demand lend caps.
  const headroomLendingCandidates = lending.filter((event) => {
    const lenders = Array.isArray(event?.payload?.lenders) ? event.payload.lenders : [];
    const borrowers = Array.isArray(event?.payload?.borrowers) ? event.payload.borrowers : [];
    return lenders.some((member) => member?.pool === "sim-interactive") &&
      borrowers.some((member) => member?.pool === batchPool);
  });
  const pending = relevant.filter((event) => event.type === "capacity_group.floor_restore_pending");
  const rebalanced = relevant.filter((event) => event.type === "capacity_group.rebalanced");

  // A controller may prepare more than one handoff whose target happens to
  // include the protected batch floor. Bind proof to the restoration episode
  // that actually produced the first data-plane floor restoration, rather than
  // blindly taking the last matching handoff in the run. This prevents a later
  // post-workload handoff from retroactively reclassifying earlier admissions.
  const restorationPreparedCandidates = relevant
    .filter((event) => event.type === "capacity_group.handoff_prepared")
    .filter((event) => {
      const grants = Array.isArray(event?.payload?.grants) ? event.payload.grants : [];
      return grants.some((grant) => {
        if (grant?.pool !== batchPool) return false;
        const concurrent = Number(grant?.limits?.maxConcurrent ?? 0);
        const tokens = Number(grant?.limits?.tokenBudget?.budget ?? 0);
        return (
          concurrent >= batchGuaranteedMaxConcurrent &&
          tokens >= batchGuaranteedTokenBudget
        );
      });
    });
  const restorationSelection = selectRestorationHandoff(
    restorationPreparedCandidates, pending, appliedCapacity?.restorationObservation,
    { events: relevant, batchPool },
  );
  const restorationPrepared = restorationSelection.event;
  const handoffId = restorationPrepared?.payload?.handoffId ?? null;
  const handoffEvents = handoffId === null
    ? []
    : relevant.filter((event) => event?.payload?.handoffId === handoffId);
  const drainGrants = Array.isArray(restorationPrepared?.payload?.grants)
    ? restorationPrepared.payload.grants.filter((grant) => grant?.role === "drain")
    : [];
  const appliedDrainEvents = handoffEvents.filter(
    (event) => event.type === "capacity_group.handoff_grant_applied",
  );
  const committed = handoffEvents.find(
    (event) => event.type === "capacity_group.handoff_committed",
  ) ?? null;
  const aborted = handoffEvents.find(
    (event) => event.type === "capacity_group.handoff_aborted",
  ) ?? null;
  const matchingPending = handoffId === null
    ? pending.at(-1) ?? null
    : pending.filter((event) => event?.payload?.handoffId === handoffId).at(-1) ?? pending.at(-1) ?? null;

  const latestPending = matchingPending;
  const pendingId = Number(latestPending?.id ?? -1);
  const restoredEvent = rebalanced.find(
    (event) =>
      Number(event?.id ?? -1) > pendingId &&
      allocatedFloor(
        event,
        batchPool,
        batchGuaranteedMaxConcurrent,
        batchGuaranteedTokenBudget,
      ),
  ) ?? null;

  const finalBatch = Array.isArray(finalRebalance?.members)
    ? finalRebalance.members.find((member) => member?.pool === batchPool)
    : null;
  const finalFloorRestored = finalBatch
    ? Number(finalBatch?.allocated?.maxConcurrent ?? 0) >= batchGuaranteedMaxConcurrent &&
      Number(finalBatch?.allocated?.tokenBudget ?? 0) >= batchGuaranteedTokenBudget
    : false;

  const pendingAt = eventTime(latestPending);
  const restoredAt = eventTime(restoredEvent) ?? eventTime(committed);
  const restorationDurationMs = pendingAt !== null && restoredAt !== null
    ? Math.max(0, restoredAt - pendingAt)
    : null;

  const latestDemandByPool = Object.fromEntries(
    [...demand]
      .sort((a, b) => Date.parse(a?.receivedAt ?? "") - Date.parse(b?.receivedAt ?? ""))
      .map((record) => [record.pool, {
        instanceId: record.instanceId,
        receivedAt: record.receivedAt,
        stateSince: record.stateSince,
        hasDemand: record.hasDemand,
        inFlight: record.inFlight,
        inFlightTokens: record.inFlightTokens,
        pending: record.pending,
        recentAdmissions: record.recentAdmissions,
        recentRejections: record.recentRejections,
        recentBudgetRejections: record.recentBudgetRejections,
        recentConcurrencyRejections: record.recentConcurrencyRejections,
      }]),
  );

  const preparedAt = eventTime(restorationPrepared);
  const commitAt = eventTime(committed);
  const {
    drainAppliedEvents,
    firstAckByGrantId,
    lastAckByGrantId,
    ackCountByGrantId,
    everyDrainApplied,
    allDrainsAcknowledgedAt,
    lastDrainAckAt,
  } = drainAcknowledgments(drainGrants, appliedDrainEvents);
  const latestBatchDemand = latestDemandByPool[batchPool] ?? null;
  const demandStateSince = latestBatchDemand?.hasDemand === true
    ? Date.parse(latestBatchDemand.stateSince ?? "")
    : Number.NaN;
  // /v1/demand is a current-state view, not a demand-event history. A final idle
  // snapshot can therefore describe a state transition that happened after the
  // restoration handoff. Only use stateSince when it is temporally compatible
  // with the prepared handoff; otherwise leave demand detection unobserved.
  const demandDetectedAt =
    Number.isFinite(demandStateSince) && preparedAt !== null && demandStateSince <= preparedAt
      ? demandStateSince
      : null;
  const preparedEntries = Array.isArray(restorationPrepared?.payload?.grants)
    ? restorationPrepared.payload.grants
    : [];
  const { predecessorLeaseDeadline, successorGrantDeadline, safetyDeadline, safetyDeadlineSource } = handoffDeadlines({
    grants,
    preparedEntries,
    reportedFallbackDeadline: Date.parse(
      finalRebalance?.handoff?.fallbackDeadline ??
        matchingPending?.payload?.floorRestorationDeadline ??
        finalRebalance?.floorRestorationDeadline ??
        "",
    ),
    everyDrainApplied,
  });
  const loadgenStartedAt = finiteNumber(loadgenStartedAtEpochMs);
  const measuredDuration = finiteNumber(measuredRunDurationMs);
  const measuredRunEndedAt =
    loadgenStartedAt !== null && measuredDuration !== null && measuredDuration > 0
      ? loadgenStartedAt + measuredDuration
      : null;
  const maxDemandingConcurrentLend = finiteNumber(
    interactiveHeadroomLending?.maxDemandingConcurrentLend,
  );
  const maxDemandingTokenLend = finiteNumber(
    interactiveHeadroomLending?.maxDemandingTokenLend,
  );
  const strictDemandingHeadroomConfigured =
    maxDemandingConcurrentLend !== null && maxDemandingConcurrentLend > 0 &&
    maxDemandingTokenLend !== null && maxDemandingTokenLend > 0;
  const withinMeasuredRun = (at: number | null): boolean =>
    at !== null &&
    (loadgenStartedAt === null || at >= loadgenStartedAt) &&
    (measuredRunEndedAt === null || at <= measuredRunEndedAt);
  const headroomLending = demandingHeadroomLending(headroomLendingCandidates, {
    caps: strictDemandingHeadroomConfigured ? { maxDemandingConcurrentLend, maxDemandingTokenLend } : null,
    withinMeasuredRun,
    batchPool,
  });
  const batchAttemptOffset = finiteNumber(batchFirstAttemptAtMs);
  const responseHeadersOffset = finiteNumber(
    batchFirstResponseHeadersAtMs ?? batchFirstAdmissionAtMs,
  );
  const firstBatchAttemptAt =
    loadgenStartedAt !== null && batchAttemptOffset !== null
      ? loadgenStartedAt + batchAttemptOffset
      : null;
  const firstBatchResponseHeadersAt =
    loadgenStartedAt !== null && responseHeadersOffset !== null
      ? loadgenStartedAt + responseHeadersOffset
      : null;

  const {
    admissionObservation,
    firstBatchAdmissionNotBeforeAt,
    firstBatchAdmissionNotAfterAt,
    admissionWindowMs,
    firstAdmissionCounterObservedAt,
    providerDispatchAt,
  } = firstBatchAdmissionWindow({ appliedCapacity, providerCounters, batchModel });

  const appliedDrainIds = new Set(firstAckByGrantId.keys());
  const safeEventOrder =
    preparedAt !== null &&
    allDrainsAcknowledgedAt !== null &&
    commitAt !== null &&
    preparedAt <= allDrainsAcknowledgedAt &&
    allDrainsAcknowledgedAt <= commitAt &&
    aborted === null &&
    everyDrainApplied;
  const {
    exactAdmissionProof,
    commitBeforeBatchAdmission,
    admissionOrderingStatus,
    admissionOrderingProofSource,
    intervalCommitBeforeBatchAdmission,
    intervalAdmissionOrderingStatus,
  } = admissionOrdering({
    preparedAt,
    commitAt,
    firstBatchAdmissionNotBeforeAt,
    firstBatchAdmissionNotAfterAt,
    preparedEntries,
    batchPool,
    appliedCapacity,
    events: relevant,
    committed,
  });
  const committedBeforeSafetyDeadline =
    commitAt !== null && safetyDeadline !== null
      ? commitAt < safetyDeadline
      : null;
  // Retain the predecessor comparison as a diagnostic so 0.12.0 runs can show
  // that a safe handoff legitimately committed after old source expiry.
  const committedBeforeLeaseExpiry =
    commitAt !== null && predecessorLeaseDeadline !== null
      ? commitAt < predecessorLeaseDeadline
      : null;
  const controllerFloorRestored = committed !== null || restoredEvent !== null || finalFloorRestored;
  const dataPlaneFloorRestored = appliedCapacity?.observedRestoredPartition === true;
  const restoredObservedAt = parsedTime(appliedCapacity?.restorationObservation?.firstObservedAt ?? null);
  const effectiveRestoredAt = appliedCapacity === null || appliedCapacity === undefined
    ? eventTime(restoredEvent) ?? eventTime(committed)
    : restoredObservedAt;
  const effectiveFloorRestored = appliedCapacity === null || appliedCapacity === undefined
    ? controllerFloorRestored
    : controllerFloorRestored && dataPlaneFloorRestored;
  const effectiveRestorationDurationMs =
    pendingAt !== null && effectiveRestoredAt !== null && effectiveRestoredAt >= pendingAt
      ? effectiveRestoredAt - pendingAt
      : null;

  const appliedTimeline = Array.isArray(appliedCapacity?.timeline) ? appliedCapacity.timeline : [];
  const correlatedAppliedCapacity = correlateAppliedCapacity({
    appliedCapacity,
    headroomLending,
    events: relevant,
    appliedTimeline,
    batchPool,
    guarantees: {
      interactiveConcurrent: finiteNumber(interactiveGuaranteedMaxConcurrent),
      interactiveTokens: finiteNumber(interactiveGuaranteedTokenBudget),
      batchConcurrent: finiteNumber(batchGuaranteedMaxConcurrent),
      batchTokens: finiteNumber(batchGuaranteedTokenBudget),
    },
    withinMeasuredRun,
  });
  const drainReadiness = drainGrantReadiness(drainGrants, appliedTimeline, {
    firstAckByGrantId,
    lastAckByGrantId,
    ackCountByGrantId,
  });
  const evidencePools: readonly HandoffGrant["pool"][] = ["sim-interactive", batchPool];

  return {
    group: groupName,
    demandAware: finalRebalance?.demandAware === true,
    lendingObserved: lending.length > 0,
    controllerEvidence: {
      schema: "moflux.controller-lending-evidence.v1",
      eventLimitReached: events.length >= 1000,
      grantLimitReached: grants.length >= 1000,
      events: relevant.filter((event) => [
        "capacity_group.handoff_prepared", "capacity_group.handoff_grant_applied",
        "capacity_group.handoff_committed", "capacity_group.handoff_aborted",
        "capacity_group.floor_restore_pending", "capacity_group.rebalanced",
        "capacity_group.lending_observed",
      ].includes(event.type)),
      grants: grants.filter((grant) => evidencePools.includes(grant.pool)).map((grant) => ({
        grantId: grant.grantId,
        instanceId: grant.instanceId,
        pool: grant.pool,
        controllerEpoch: grant.controllerEpoch,
        revision: grant.revision,
        issuedAt: grant.issuedAt,
        expiresAt: grant.expiresAt,
        limits: grant.limits,
        lifecycle: grant.lifecycle,
      })),
    },
    lendingEvents: lending.map((event) => ({
      id: event.id,
      createdAt: event.createdAt,
      lenders: event?.payload?.lenders ?? [],
      borrowers: event?.payload?.borrowers ?? [],
    })),
    headroomCandidateLendingObserved: headroomLendingCandidates.length > 0,
    headroomCandidateLendingEvents: headroomLendingCandidates.map((event) => ({
      id: event.id,
      createdAt: event.createdAt,
      lenders: event?.payload?.lenders ?? [],
      borrowers: event?.payload?.borrowers ?? [],
    })),
    headroomEvidenceWindow: {
      measuredRunStartedAt: iso(loadgenStartedAt),
      measuredRunEndedAt: iso(measuredRunEndedAt),
      demandingOnly: strictDemandingHeadroomConfigured,
      maxDemandingConcurrentLend,
      maxDemandingTokenLend,
    },
    headroomLendingObserved: headroomLending.length > 0,
    headroomLendingEvents: headroomLending.map((event) => ({
      id: event.id,
      createdAt: event.createdAt,
      lenders: event?.payload?.lenders ?? [],
      borrowers: event?.payload?.borrowers ?? [],
    })),
    floorRestorePendingObserved: pending.length > 0,
    floorRestorationDeadline: matchingPending?.payload?.floorRestorationDeadline ??
      finalRebalance?.floorRestorationDeadline ?? null,
    floorRestored: effectiveFloorRestored,
    controllerFloorRestored,
    dataPlaneFloorRestored,
    floorRestoredAt: iso(effectiveRestoredAt),
    restorationDurationMs: effectiveRestorationDurationMs,
    handoff: {
      observed: restorationPrepared !== null,
      handoffId,
      selection: {
        source: restorationSelection.source,
        status: restorationSelection.status,
        grantIds: restorationSelection.grantIds,
      },
      drainGrants: drainGrants.length,
      appliedDrainGrants: appliedDrainIds.size,
      everyDrainApplied,
      drainGrantAcks: drainGrants.map((grant) => ({
        grantId: grant?.grantId ?? null,
        instanceId: grant?.instanceId ?? null,
        firstAckAt: iso(firstAckByGrantId.get(grant?.grantId) ?? null),
        lastAckAt: iso(lastAckByGrantId.get(grant?.grantId) ?? null),
        ackEvents: ackCountByGrantId.get(grant?.grantId) ?? 0,
      })),
      duplicateDrainAckEvents: Math.max(0, drainAppliedEvents.length - appliedDrainIds.size),
      aborted: aborted !== null,
      abortReason: aborted?.payload?.reason ?? null,
      demandDetectedAt: iso(demandDetectedAt),
      demandDetectionSource: demandDetectedAt !== null ? "demand.stateSince" : null,
      restorePendingObservedAt: iso(pendingAt),
      drainStartedAt: iso(preparedAt),
      capacityAcknowledgedAt: iso(allDrainsAcknowledgedAt),
      lastDrainAckAt: iso(lastDrainAckAt),
      committedAt: iso(commitAt),
      exactAdmissionProvenance: appliedCapacity?.admissionProvenance?.batch ?? null,
      exactAdmissionProof,
      admissionOrderingProofSource,
      firstBatchAdmissionWindow: {
        source: "tyr.stats.llm.admitted+provider.request_received",
        sampleIntervalMs: admissionObservation?.sampleIntervalMs ?? null,
        notBeforeAt: iso(firstBatchAdmissionNotBeforeAt),
        notAfterAt: iso(firstBatchAdmissionNotAfterAt),
        widthMs: admissionWindowMs,
        firstCounterObservedAt: iso(firstAdmissionCounterObservedAt),
        firstProviderDispatchAt: iso(providerDispatchAt),
        admittedCountAtFirstObservation:
          admissionObservation?.admittedCountAtFirstObservation ?? null,
      },
      firstBatchAttemptAt: iso(firstBatchAttemptAt),
      firstBatchResponseHeadersAt: iso(firstBatchResponseHeadersAt),
      fallbackDeadline: safetyDeadline !== null
        ? new Date(safetyDeadline).toISOString()
        : null,
      safetyDeadline: safetyDeadline !== null ? new Date(safetyDeadline).toISOString() : null,
      safetyDeadlineSource,
      predecessorLeaseDeadline: predecessorLeaseDeadline !== null
        ? new Date(predecessorLeaseDeadline).toISOString()
        : null,
      successorGrantDeadline: successorGrantDeadline !== null
        ? new Date(successorGrantDeadline).toISOString()
        : null,
      demandToDrainStartMs: delta(demandDetectedAt, preparedAt),
      drainStartToAcknowledgedMs: delta(preparedAt, allDrainsAcknowledgedAt),
      acknowledgedToCommitMs: delta(allDrainsAcknowledgedAt, commitAt),
      commitToFirstBatchAdmissionMinMs:
        commitAt !== null && firstBatchAdmissionNotBeforeAt !== null
          ? Math.max(0, firstBatchAdmissionNotBeforeAt - commitAt)
          : null,
      commitToFirstBatchAdmissionMaxMs:
        commitAt !== null && firstBatchAdmissionNotAfterAt !== null
          ? Math.max(0, firstBatchAdmissionNotAfterAt - commitAt)
          : null,
      demandToFirstBatchAdmissionMinMs:
        demandDetectedAt !== null && firstBatchAdmissionNotBeforeAt !== null
          ? Math.max(0, firstBatchAdmissionNotBeforeAt - demandDetectedAt)
          : null,
      demandToFirstBatchAdmissionMaxMs:
        demandDetectedAt !== null && firstBatchAdmissionNotAfterAt !== null
          ? Math.max(0, firstBatchAdmissionNotAfterAt - demandDetectedAt)
          : null,
      attemptToFirstBatchAdmissionMinMs:
        firstBatchAttemptAt !== null && firstBatchAdmissionNotBeforeAt !== null
          ? Math.max(0, firstBatchAdmissionNotBeforeAt - firstBatchAttemptAt)
          : null,
      attemptToFirstBatchAdmissionMaxMs:
        firstBatchAttemptAt !== null && firstBatchAdmissionNotAfterAt !== null
          ? Math.max(0, firstBatchAdmissionNotAfterAt - firstBatchAttemptAt)
          : null,
      commitToFirstBatchResponseHeadersMs: delta(commitAt, firstBatchResponseHeadersAt),
      demandToFirstBatchResponseHeadersMs: delta(demandDetectedAt, firstBatchResponseHeadersAt),
      attemptToFirstBatchResponseHeadersMs: delta(firstBatchAttemptAt, firstBatchResponseHeadersAt),
      handoffDurationMs: delta(preparedAt, commitAt),
      leaseTimeAvoidedMs:
        commitAt !== null && predecessorLeaseDeadline !== null
          ? Math.max(0, predecessorLeaseDeadline - commitAt)
          : null,
      predecessorLeaseLeadMs:
        commitAt !== null && predecessorLeaseDeadline !== null
          ? predecessorLeaseDeadline - commitAt
          : null,
      safetyTimeRemainingMs:
        commitAt !== null && safetyDeadline !== null
          ? safetyDeadline - commitAt
          : null,
      safeEventOrder,
      drainReadiness,
      commitBeforeBatchAdmission,
      admissionOrderingStatus,
      intervalCommitBeforeBatchAdmission,
      intervalAdmissionOrderingStatus,
      committedBeforeSafetyDeadline,
      committedBeforeLeaseExpiry,
      appliedCapacity: correlatedAppliedCapacity,
    },
    finalMembers: Array.isArray(finalRebalance?.members) ? finalRebalance.members : [],
    latestDemandByPool,
  };
}
