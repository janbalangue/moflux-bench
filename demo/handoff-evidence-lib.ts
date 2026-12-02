/**
 * handoff-evidence-lib.ts — what the controller's events and Tyr's samples
 * show about one restoration handoff, and about headroom a lender gave up.
 *
 * `lending-evidence-lib.ts` picks the handoff and assembles the published
 * record. This file holds the readings that record is made of: which drain
 * grants were acknowledged, which deadline the handoff had to beat, when the
 * first batch request was admitted and under which grant, when each drain
 * became safe locally, and whether a headroom loan shows in the applied
 * limits.
 */

import { proveAdmissionUsesSuccessorGrant } from "./admission-provenance-lib.ts";
import type { ProvenanceEvidence, SuccessorGrantProof } from "./admission-provenance-lib.ts";
import { correlateHeadroomByGrant, restrictiveGrantLineage } from "./handoff-lineage-lib.ts";
import type { CapacityTimelineSample, HeadroomGuarantees, RestorationObservation } from "./handoff-lineage-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";

type GrantId = HandoffGrant["grantId"];

/** One replica's interactive pool in a sample: what it held, and under which grants. */
interface ReplicaOccupancy {
  port?: unknown;
  interactive?: {
    inFlight?: unknown;
    inFlightTokens?: unknown;
    grants?: ({ grantId?: string | null } | null)[] | null;
  } | null;
}

/** One sample of Tyr: both pools' applied limits, and each replica's interactive pool. */
export interface AppliedCapacitySample extends CapacityTimelineSample {
  replicas?: (ReplicaOccupancy | null)[] | null;
}

/**
 * What the presenter's samples of Tyr established during a lending run. A
 * field it copied from a stats response is typed `unknown`.
 */
export interface AppliedCapacity {
  timeline?: AppliedCapacitySample[] | null;
  /** The first sample that showed the batch floor back. */
  restorationObservation?: RestorationObservation | null;
  /** True once a sample showed the restored partition applied. */
  observedRestoredPartition?: unknown;
  /** The polls on either side of the first admitted batch request. */
  admissionObservation?: {
    sampleIntervalMs?: unknown;
    previousPollStartedAt?: unknown;
    firstObservedAt?: unknown;
    admittedCountAtFirstObservation?: unknown;
  } | null;
  /** Tyr's own record of the admissions, by pool. Present from Tyr 0.21. */
  admissionProvenance?: { batch?: ProvenanceEvidence | null } | null;
  /** What the sampler concluded about headroom from the limits alone, before any grant was matched. */
  observedHeadroomTransfer?: unknown;
  headroomTransferObservation?: unknown;
  noAppliedOverallocation?: unknown;
}

/** When the controller created an event, in epoch milliseconds. */
export function eventTime(event: ControllerEvent | null | undefined): number | null {
  const value = Date.parse(event?.createdAt ?? "");
  return Number.isFinite(value) ? value : null;
}

/** A number, or text that reads as one. Anything else is null, and so is an empty string. */
export const finiteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** A timestamp given as text, in epoch milliseconds. */
export const parsedTime = (value: unknown): number | null => {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const iso = (value: number | null): string | null =>
  value !== null && Number.isFinite(value) ? new Date(value).toISOString() : null;

/** Which of a handoff's drain grants Tyr acknowledged, and when. */
export interface DrainAcknowledgments {
  /** The acknowledgment events that name one of the drain grants. */
  drainAppliedEvents: ControllerEvent[];
  firstAckByGrantId: Map<GrantId, number>;
  lastAckByGrantId: Map<GrantId, number>;
  ackCountByGrantId: Map<GrantId, number>;
  everyDrainApplied: boolean;
  /** When the last of the drain grants was first acknowledged: the barrier a commit waits for. */
  allDrainsAcknowledgedAt: number | null;
  lastDrainAckAt: number | null;
}

export function drainAcknowledgments(
  drainGrants: readonly HandoffGrant[],
  appliedDrainEvents: readonly ControllerEvent[],
): DrainAcknowledgments {
  const drainIds = new Set<GrantId>(drainGrants.map((grant) => grant.grantId).filter(Boolean));
  const drainAppliedEvents = appliedDrainEvents.filter((event) =>
    drainIds.has(event?.entityId ?? event?.payload?.grantId),
  );
  const firstAckByGrantId = new Map<GrantId, number>();
  const lastAckByGrantId = new Map<GrantId, number>();
  const ackCountByGrantId = new Map<GrantId, number>();
  for (const event of drainAppliedEvents) {
    const grantId = event?.entityId ?? event?.payload?.grantId;
    const at = eventTime(event);
    if (!grantId || at === null) continue;
    // A grant that has an entry has a time, so Number() restates it.
    if (!firstAckByGrantId.has(grantId) || at < Number(firstAckByGrantId.get(grantId))) {
      firstAckByGrantId.set(grantId, at);
    }
    if (!lastAckByGrantId.has(grantId) || at > Number(lastAckByGrantId.get(grantId))) {
      lastAckByGrantId.set(grantId, at);
    }
    ackCountByGrantId.set(grantId, (ackCountByGrantId.get(grantId) ?? 0) + 1);
  }
  const everyDrainApplied =
    drainIds.size > 0 && [...drainIds].every((grantId) => firstAckByGrantId.has(grantId));
  const allDrainsAcknowledgedAt = everyDrainApplied
    ? Math.max(...[...drainIds].map((grantId) => Number(firstAckByGrantId.get(grantId))))
    : null;
  const lastDrainAckAt = drainAppliedEvents
    .map(eventTime)
    .filter((value): value is number => value !== null)
    .reduce<number | null>((latest, value) => latest === null ? value : Math.max(latest, value), null);
  return {
    drainAppliedEvents,
    firstAckByGrantId,
    lastAckByGrantId,
    ackCountByGrantId,
    everyDrainApplied,
    allDrainsAcknowledgedAt,
    lastDrainAckAt,
  };
}

/** The deadlines a handoff runs against, in epoch milliseconds. */
export interface HandoffDeadlines {
  /** When the last of the replaced leases expires. */
  predecessorLeaseDeadline: number | null;
  /** When the first of the prepared successor grants expires. Null unless every one of them is listed. */
  successorGrantDeadline: number | null;
  /** The deadline that carries safety authority once the acknowledgments are counted. */
  safetyDeadline: number | null;
  safetyDeadlineSource: "prepared_successor_grants" | "predecessor_leases" | "controller_fallback" | null;
}

export function handoffDeadlines({ grants, preparedEntries, reportedFallbackDeadline, everyDrainApplied }: {
  /** Every grant the controller listed, for the leases' expiry times. */
  grants: HandoffGrant[];
  /** The grants of the handoff's prepared event. */
  preparedEntries: readonly HandoffGrant[];
  /** The fallback deadline the controller reported, in epoch milliseconds. NaN without one. */
  reportedFallbackDeadline: number;
  everyDrainApplied: boolean;
}): HandoffDeadlines {
  const grantById = new Map(
    (Array.isArray(grants) ? grants : []).map((grant) => [grant?.grantId, grant]),
  );
  const sourceExpiries = preparedEntries
    .map((entry) => grantById.get(entry?.fromGrantId))
    .map((grant) => Date.parse(grant?.expiresAt ?? ""))
    .filter(Number.isFinite);
  const successorExpiries = preparedEntries
    .map((entry) => grantById.get(entry?.grantId))
    .map((grant) => Date.parse(grant?.expiresAt ?? ""))
    .filter(Number.isFinite);
  const predecessorLeaseDeadline = sourceExpiries.length > 0
    ? Math.max(...sourceExpiries)
    : null;
  const successorGrantDeadline = successorExpiries.length === preparedEntries.length && successorExpiries.length > 0
    ? Math.min(...successorExpiries)
    : null;
  // Latchflo 0.12.4 transfers physical handoff safety authority after the ACK
  // barrier. Before every restrictive drain is applied, the predecessor lease
  // is the fallback. Afterwards the prepared successor envelope is already
  // authoritative at Tyr, so natural predecessor expiry is not a failure; the
  // earliest successor-grant expiry becomes the safety deadline.
  const safetyDeadline = everyDrainApplied
    ? successorGrantDeadline
    : predecessorLeaseDeadline ?? (Number.isFinite(reportedFallbackDeadline) ? reportedFallbackDeadline : null);
  const safetyDeadlineSource = everyDrainApplied
    ? (successorGrantDeadline !== null ? "prepared_successor_grants" : null)
    : predecessorLeaseDeadline !== null
      ? "predecessor_leases"
      : Number.isFinite(reportedFallbackDeadline)
        ? "controller_fallback"
        : null;
  return { predecessorLeaseDeadline, successorGrantDeadline, safetyDeadline, safetyDeadlineSource };
}

/** The interval the first batch admission fell in, in epoch milliseconds. */
export interface AdmissionWindow {
  /** The sampler's own record of the two polls. */
  admissionObservation: NonNullable<AppliedCapacity["admissionObservation"]> | null;
  firstBatchAdmissionNotBeforeAt: number | null;
  firstBatchAdmissionNotAfterAt: number | null;
  admissionWindowMs: number | null;
  firstAdmissionCounterObservedAt: number | null;
  providerDispatchAt: number | null;
}

export function firstBatchAdmissionWindow({ appliedCapacity, providerCounters, batchModel }: {
  appliedCapacity: AppliedCapacity | null | undefined;
  /** The simulator's counters, for when it first received a request for the batch model. */
  providerCounters: { firstRequestReceivedAtEpochMsByModel?: Readonly<Record<string, unknown>> | null } | null | undefined;
  batchModel: string;
}): AdmissionWindow {
  // Tyr's admitted counter is sampled independently of client response timing.
  // The previous poll gives a conservative lower bound; the provider's first
  // receipt of the batch model is an upper bound because Tyr cannot dispatch
  // upstream until its local bulkhead has admitted the request. If provider
  // timing is absent, the first counter observation remains a coarser upper
  // bound. This is intentionally an interval, not a fabricated point estimate.
  const admissionObservation = appliedCapacity?.admissionObservation ?? null;
  const previousAdmissionPollStartedAt = parsedTime(
    admissionObservation?.previousPollStartedAt ?? null,
  );
  const firstAdmissionCounterObservedAt = parsedTime(
    admissionObservation?.firstObservedAt ?? null,
  );
  const providerDispatchAt = finiteNumber(
    providerCounters?.firstRequestReceivedAtEpochMsByModel?.[batchModel],
  );
  const firstBatchAdmissionNotBeforeAt = previousAdmissionPollStartedAt;
  const upperCandidates = [providerDispatchAt, firstAdmissionCounterObservedAt]
    .filter((value): value is number => value !== null);
  const firstBatchAdmissionNotAfterAt = upperCandidates.length > 0
    ? Math.min(...upperCandidates)
    : null;
  const admissionWindowMs =
    firstBatchAdmissionNotBeforeAt !== null && firstBatchAdmissionNotAfterAt !== null
      ? Math.max(0, firstBatchAdmissionNotAfterAt - firstBatchAdmissionNotBeforeAt)
      : null;
  return {
    admissionObservation,
    firstBatchAdmissionNotBeforeAt,
    firstBatchAdmissionNotAfterAt,
    admissionWindowMs,
    firstAdmissionCounterObservedAt,
    providerDispatchAt,
  };
}

type IntervalOrderingStatus = "proven_after_commit" | "proven_before_commit" | "inconclusive" | "unobserved";

/** Whether the handoff committed before the first batch admission, and what proves it. */
export interface AdmissionOrdering {
  exactAdmissionProof: SuccessorGrantProof;
  /** Null when neither order is proven. */
  commitBeforeBatchAdmission: boolean | null;
  admissionOrderingStatus: SuccessorGrantProof["status"] | IntervalOrderingStatus;
  admissionOrderingProofSource: string | undefined;
  /** What the admission interval alone shows. It decides only when Tyr recorded no provenance. */
  intervalCommitBeforeBatchAdmission: boolean | null;
  intervalAdmissionOrderingStatus: IntervalOrderingStatus;
}

export function admissionOrdering({
  preparedAt,
  commitAt,
  firstBatchAdmissionNotBeforeAt,
  firstBatchAdmissionNotAfterAt,
  preparedEntries,
  batchPool,
  appliedCapacity,
  events,
  committed,
}: {
  preparedAt: number | null;
  commitAt: number | null;
  firstBatchAdmissionNotBeforeAt: number | null;
  firstBatchAdmissionNotAfterAt: number | null;
  /** The grants of the handoff's prepared event. */
  preparedEntries: readonly HandoffGrant[];
  batchPool: string;
  appliedCapacity: AppliedCapacity | null | undefined;
  /** The capacity group's events, for the lineage of a restrictive successor. */
  events: readonly ControllerEvent[];
  /** The handoff's commit event. */
  committed: ControllerEvent | null;
}): AdmissionOrdering {
  const intervalCommitBeforeBatchAdmission =
    commitAt === null
      ? null
      : firstBatchAdmissionNotBeforeAt !== null && commitAt <= firstBatchAdmissionNotBeforeAt
        ? true
        : firstBatchAdmissionNotAfterAt !== null && commitAt > firstBatchAdmissionNotAfterAt
          ? false
          : null;
  const intervalAdmissionOrderingStatus =
    intervalCommitBeforeBatchAdmission === true
      ? "proven_after_commit"
      : intervalCommitBeforeBatchAdmission === false
        ? "proven_before_commit"
        : firstBatchAdmissionNotAfterAt !== null
          ? "inconclusive"
          : "unobserved";

  const stagedBatchEntries = preparedEntries.filter(
    (entry) => entry?.pool === batchPool && entry?.role === "staged",
  );
  const successorBatchGrantIds = stagedBatchEntries.map((entry) => entry?.grantId).filter(Boolean);
  const predecessorBatchGrantIds = stagedBatchEntries.map((entry) => entry?.fromGrantId).filter(Boolean);
  const exactAdmissionProof = proveAdmissionUsesSuccessorGrant({
    provenance: appliedCapacity?.admissionProvenance?.batch ?? null,
    successorGrantIds: successorBatchGrantIds,
    successorGrantLineage: restrictiveGrantLineage({
      rootEntries: stagedBatchEntries, events, committedAt: committed?.createdAt,
    }),
    predecessorGrantIds: predecessorBatchGrantIds,
    notBeforeAt: preparedAt,
  });
  const exactAdmissionAvailable = appliedCapacity?.admissionProvenance?.batch !== undefined;
  const commitBeforeBatchAdmission = exactAdmissionAvailable
    ? exactAdmissionProof.proven === true
      ? true
      : exactAdmissionProof.violated === true
        ? false
        : null
    : intervalCommitBeforeBatchAdmission;
  const admissionOrderingStatus = exactAdmissionAvailable
    ? exactAdmissionProof.status
    : intervalAdmissionOrderingStatus;
  const admissionOrderingProofSource = exactAdmissionAvailable
    ? exactAdmissionProof.source
    : "tyr.stats.llm.admitted+provider.request_received";
  return {
    exactAdmissionProof,
    commitBeforeBatchAdmission,
    admissionOrderingStatus,
    admissionOrderingProofSource,
    intervalCommitBeforeBatchAdmission,
    intervalAdmissionOrderingStatus,
  };
}

/**
 * The lending events that count as demanding-state headroom: inside the
 * measured run, lent by a demanding interactive pool, and within the policy's
 * active-demand lend caps. Without caps every candidate counts.
 */
export function demandingHeadroomLending(candidates: readonly ControllerEvent[], { caps, withinMeasuredRun, batchPool }: {
  caps: { maxDemandingConcurrentLend: number; maxDemandingTokenLend: number } | null;
  /** True for an epoch time inside the measured run. */
  withinMeasuredRun: (at: number | null) => boolean;
  batchPool: string;
}): ControllerEvent[] {
  return candidates.filter((event) => {
    if (!caps) return true;
    const eventAt = eventTime(event);
    if (!withinMeasuredRun(eventAt)) return false;
    const lenders = Array.isArray(event?.payload?.lenders) ? event.payload.lenders : [];
    const borrowers = Array.isArray(event?.payload?.borrowers) ? event.payload.borrowers : [];
    const lender = lenders.find((member) => member?.pool === "sim-interactive") ?? null;
    const borrower = borrowers.find((member) => member?.pool === batchPool) ?? null;
    if (!lender || !borrower) return false;
    if (lender?.demandState !== "demanding" || lender?.reason !== "headroom") return false;
    const releasedConcurrent = finiteNumber(lender?.released?.maxConcurrent) ?? 0;
    const releasedTokens = finiteNumber(lender?.released?.tokenBudget) ?? 0;
    const borrowedConcurrent = finiteNumber(borrower?.borrowed?.maxConcurrent) ?? 0;
    const borrowedTokens = finiteNumber(borrower?.borrowed?.tokenBudget) ?? 0;
    const hasPositiveTransfer =
      (releasedConcurrent > 0 || releasedTokens > 0) &&
      (borrowedConcurrent > 0 || borrowedTokens > 0);
    return hasPositiveTransfer &&
      releasedConcurrent <= caps.maxDemandingConcurrentLend &&
      borrowedConcurrent <= caps.maxDemandingConcurrentLend &&
      releasedTokens <= caps.maxDemandingTokenLend &&
      borrowedTokens <= caps.maxDemandingTokenLend;
  });
}

/**
 * The applied-capacity evidence with its headroom verdict replaced: a transfer
 * counts only where a lending event's own grants show in a sample. What the
 * sampler concluded from the limits alone is kept beside it as `raw…`.
 */
export function correlateAppliedCapacity({ appliedCapacity, headroomLending, events, appliedTimeline, batchPool, guarantees, withinMeasuredRun }: {
  appliedCapacity: AppliedCapacity | null | undefined;
  headroomLending: readonly ControllerEvent[];
  /** The capacity group's events. */
  events: readonly ControllerEvent[];
  appliedTimeline: readonly AppliedCapacitySample[];
  batchPool: string;
  guarantees: HeadroomGuarantees;
  withinMeasuredRun: (at: number | null) => boolean;
}) {
  const rawHeadroomTransferCandidateObserved = appliedCapacity?.observedHeadroomTransfer === true;
  const rawHeadroomTransferObservation = appliedCapacity?.headroomTransferObservation ?? null;
  const headroomTransferCorrelations = headroomLending.flatMap((event) => {
    const correlation = correlateHeadroomByGrant({
      event,
      events,
      timeline: appliedTimeline,
      batchPool,
      guarantees,
      withinRun: withinMeasuredRun,
    });
    return correlation ? [correlation] : [];
  });
  const correlatedHeadroomTransferObservation = headroomTransferCorrelations.at(0) ?? null;
  return appliedCapacity === null || appliedCapacity === undefined
    ? appliedCapacity
    : {
        ...appliedCapacity,
        rawHeadroomTransferCandidateObserved,
        rawHeadroomTransferObservation,
        observedHeadroomTransfer: correlatedHeadroomTransferObservation !== null,
        headroomTransferObservation: correlatedHeadroomTransferObservation,
        headroomTransferCorrelations,
      };
}

/** For each drain grant: when Tyr acknowledged it, and the first sample that shows it applied and safe. */
export function drainGrantReadiness(
  drainGrants: readonly HandoffGrant[],
  appliedTimeline: readonly AppliedCapacitySample[],
  { firstAckByGrantId, lastAckByGrantId, ackCountByGrantId }: Pick<DrainAcknowledgments,
    "firstAckByGrantId" | "lastAckByGrantId" | "ackCountByGrantId">,
) {
  return drainGrants.map((grant) => {
    const grantId = grant?.grantId ?? null;
    const targetConcurrent = Number(grant?.limits?.maxConcurrent ?? 0);
    const targetTokens = Number(grant?.limits?.tokenBudget?.budget ?? 0);
    const matching = appliedTimeline.flatMap((sample) =>
      (Array.isArray(sample?.replicas) ? sample.replicas : [])
        .filter((replica) => replica?.interactive?.grants?.some((entry) => entry?.grantId === grantId))
        .map((replica) => ({ sample, replica })),
    );
    const firstApplied = matching.at(0) ?? null;
    const firstOccupancyReady = matching.find(({ replica }) =>
      Number(replica?.interactive?.inFlight ?? 0) <= targetConcurrent &&
      Number(replica?.interactive?.inFlightTokens ?? 0) <= targetTokens
    ) ?? null;
    return {
      grantId,
      instanceId: grant?.instanceId ?? null,
      target: { maxConcurrent: targetConcurrent, tokenBudget: targetTokens },
      firstAckAt: iso(firstAckByGrantId.get(grantId) ?? null),
      lastAckAt: iso(lastAckByGrantId.get(grantId) ?? null),
      ackEvents: ackCountByGrantId.get(grantId) ?? 0,
      firstObservedAppliedAt: firstApplied?.sample?.observedAt ?? null,
      firstObservedOccupancyReadyAt: firstOccupancyReady?.sample?.observedAt ?? null,
      firstObservedOccupancy: firstOccupancyReady
        ? {
            port: firstOccupancyReady.replica?.port ?? null,
            inFlight: firstOccupancyReady.replica?.interactive?.inFlight ?? null,
            inFlightTokens: firstOccupancyReady.replica?.interactive?.inFlightTokens ?? null,
          }
        : null,
    };
  });
}
