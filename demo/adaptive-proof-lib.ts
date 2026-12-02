/**
 * adaptive-proof-lib.ts — whether a sweep proves the adaptive 28/4 policy:
 * that capacity was lent, that the batch floor came back through a safe
 * handoff, and that the first batch admission after it ran under the
 * successor grant, on every seed.
 *
 * `seed-sweep-lib.ts` calls it once per sweep and saves the result as the
 * summary's `adaptiveProof`.
 */

import { HEADROOM_PROFILES } from "./capacity-lib.ts";
import { keysOf } from "../load/json-lib.ts";
import type { SavedCapacity, SavedHandoff, SavedLending, SweepArmSummary, SweepRecord } from "../types/sweep.ts";

const ADAPTIVE_MIN_INTERACTIVE_SUCCESS_RATE = 0.9;
const ADAPTIVE_MIN_BATCH_SUCCESSES = 4;

/**
 * Null for a sweep that did not run an adaptive profile. `context` is
 * "headroom-compare" for a sweep whose workload keeps both classes busy, where
 * idle occupancy above the static floor is not expected.
 */
export function adaptiveProof(
  records: readonly SweepRecord[],
  capacity: SavedCapacity | null | undefined,
  { context = "default" }: { context?: string } = {},
) {
  const headroomProfile = HEADROOM_PROFILES[String(capacity?.profile)] ?? null;
  if (!capacity || (capacity.profile !== "adaptive-28-4" && !headroomProfile)) return null;

  const idleOccupancyRequired = context !== "headroom-compare";
  const interactivePool = capacity.pools?.find((pool) => pool.name === "sim-interactive");
  const batchPool = capacity.pools?.find((pool) => pool.name === "sim-batch");
  // headroomLending is a capacity-group member policy. The resolved pool
  // projection intentionally does not carry it, so validate the authoritative
  // capacityGroup.members representation instead of the derived pool summary.
  const capacityGroup = capacity.capacityGroup;
  const interactiveMember = capacityGroup?.members?.find(
    (member) => member.pool === "sim-interactive",
  );
  const headroom = interactiveMember?.headroomLending;
  const policyMatches =
    capacity.policy === (headroomProfile
      ? "interactive-first-headroom-aware"
      : "interactive-first-demand-aware") &&
    capacity.interactiveConcurrencySlots === 28 &&
    capacity.batchConcurrencySlots === 4 &&
    capacity.envelope === 32 &&
    capacity.tokenBudget === 64_000 &&
    capacity.batchTokenPercent === 62.5 &&
    Boolean(capacityGroup) &&
    capacity.demandPolicy?.enabled === true &&
    interactivePool?.guaranteedMaxConcurrent === 28 &&
    interactivePool?.guaranteedTokenBudget === 24_000 &&
    interactivePool?.ceilingMaxConcurrent === 32 &&
    interactivePool?.ceilingTokenBudget === 64_000 &&
    (headroomProfile
      ? keysOf(headroomProfile).every((key) => headroom?.[key] === headroomProfile[key])
      : headroom === undefined) &&
    batchPool?.guaranteedMaxConcurrent === 4 &&
    batchPool?.guaranteedTokenBudget === 40_000 &&
    batchPool?.ceilingMaxConcurrent === 32 &&
    batchPool?.ceilingTokenBudget === 64_000;


  const perSeed = records.map((record) => {
    const moflux: Partial<SweepArmSummary> = record.moflux ?? {};
    const lending: SavedLending = moflux.lending ?? {};
    const upstream429s =
      Number(moflux.classes?.interactive?.upstreamReject ?? 0) +
      Number(moflux.classes?.batch?.upstreamReject ?? 0);
    const interactiveSuccessRate = Number(moflux.classes?.interactive?.successRate ?? 0);
    const batchSuccessRate = Number(moflux.classes?.batch?.successRate ?? 0);
    const batchSuccess = Number(moflux.classes?.batch?.success ?? 0);
    const interactiveTargetMet = interactiveSuccessRate >= ADAPTIVE_MIN_INTERACTIVE_SUCCESS_RATE;
    const minimumBatchSuccesses = Math.max(
      ADAPTIVE_MIN_BATCH_SUCCESSES,
      Number(capacity.batchConcurrencySlots ?? 0),
    );
    const batchTargetMet = batchSuccess >= minimumBatchSuccesses;
    const occupancyLendingObserved = lending.idleWindow?.borrowed === true;
    const controllerLendingObserved = lending.controlPlane?.lendingObserved === true;
    const headroomLendingObserved = lending.controlPlane?.headroomLendingObserved === true;
    const dataPlaneHeadroomObserved =
      lending.controlPlane?.handoff?.appliedCapacity?.observedHeadroomTransfer === true;
    const floorRestored = lending.controlPlane?.floorRestored === true;
    const controllerFloorRestored = lending.controlPlane?.controllerFloorRestored === true;
    const dataPlaneFloorRestored = lending.controlPlane?.dataPlaneFloorRestored === true;
    const handoff: SavedHandoff = lending.controlPlane?.handoff ?? {};
    const handoffObserved = handoff.observed === true;
    const handoffCommitted = typeof handoff.committedAt === "string";
    const handoffAborted = handoff.aborted === true;
    const handoffAbortReason = handoff.abortReason ?? null;
    const handoffEveryDrainApplied = handoff.everyDrainApplied === true;
    const handoffSafeEventOrder = handoff.safeEventOrder === true;
    const handoffCommitBeforeBatchAdmission = handoff.commitBeforeBatchAdmission === true;
    const handoffAdmissionOrderingStatus = handoff.admissionOrderingStatus ?? "unobserved";
    const handoffAdmissionOrderingProofSource = handoff.admissionOrderingProofSource ?? null;
    const handoffExactAdmissionProvenanceComplete = handoff.exactAdmissionProvenance?.complete === true;
    const handoffExactAdmissionProof =
      handoffCommitBeforeBatchAdmission &&
      handoffAdmissionOrderingStatus === "proven_after_commit_by_successor_grant" &&
      handoffAdmissionOrderingProofSource === "tyr.stats.tyr.admissionProvenance" &&
      handoffExactAdmissionProvenanceComplete;
    const handoffAdmissionOrderViolated = handoffAdmissionOrderingStatus.startsWith("proven_before_commit");
    const handoffCommittedBeforeSafetyDeadline =
      (handoff.committedBeforeSafetyDeadline ?? handoff.committedBeforeLeaseExpiry) === true;
    const handoffCommittedBeforeLeaseExpiry = handoff.committedBeforeLeaseExpiry === true;
    const noAppliedOverallocation = handoff.appliedCapacity?.noAppliedOverallocation === true;
    const batchServed = batchSuccess > 0;
    const passed =
      policyMatches &&
      upstream429s === 0 &&
      interactiveTargetMet &&
      batchTargetMet &&
      controllerLendingObserved &&
      floorRestored &&
      handoffObserved &&
      handoffSafeEventOrder &&
      handoffExactAdmissionProof &&
      handoffCommittedBeforeSafetyDeadline &&
      noAppliedOverallocation &&
      batchServed;

    return {
      seed: record.seed,
      passed,
      upstream429s,
      interactiveSuccessRate,
      batchSuccessRate,
      batchSuccess,
      minimumBatchSuccesses,
      interactiveTargetMet,
      batchTargetMet,
      occupancyLendingObserved,
      controllerLendingObserved,
      headroomLendingObserved,
      dataPlaneHeadroomObserved,
      floorRestored,
      controllerFloorRestored,
      dataPlaneFloorRestored,
      handoffObserved,
      handoffCommitted,
      handoffAborted,
      handoffAbortReason,
      handoffEveryDrainApplied,
      handoffSafeEventOrder,
      handoffCommitBeforeBatchAdmission,
      handoffAdmissionOrderingStatus,
      handoffAdmissionOrderingProofSource,
      handoffExactAdmissionProvenanceComplete,
      handoffExactAdmissionProof,
      handoffAdmissionOrderViolated,
      handoffCommittedBeforeSafetyDeadline,
      handoffCommittedBeforeLeaseExpiry,
      handoffCommittedAt: handoff.committedAt ?? null,
      handoffFirstBatchAdmissionWindow: handoff.firstBatchAdmissionWindow ?? null,
      handoffSafetyDeadline: handoff.safetyDeadline ?? handoff.fallbackDeadline ?? null,
      handoffFallbackDeadline: handoff.fallbackDeadline ?? handoff.safetyDeadline ?? null,
      handoffSafetyDeadlineSource: handoff.safetyDeadlineSource ?? null,
      handoffPredecessorLeaseDeadline: handoff.predecessorLeaseDeadline ?? null,
      handoffSuccessorGrantDeadline: handoff.successorGrantDeadline ?? null,
      duplicateDrainAckEvents: Number(handoff.duplicateDrainAckEvents ?? 0),
      lastDrainAckAt: handoff.lastDrainAckAt ?? null,
      drainReadiness: handoff.drainReadiness ?? [],
      batchLastAttemptAtMs: moflux.classes?.batch?.lastAttemptAtMs ?? null,
      batchLastLocalRejectAtMs: moflux.classes?.batch?.lastLocalRejectAtMs ?? null,
      noAppliedOverallocation,
      borrowedSlots: lending.idleWindow?.borrowedSlots ?? null,
      floorRestorationDurationMs: lending.controlPlane?.restorationDurationMs ?? null,
      batchFirstAdmissionGapMinMs: lending.floorReassertion?.admissionGapMinMs ?? null,
      batchFirstAdmissionGapMaxMs: lending.floorReassertion?.admissionGapMaxMs ?? null,
      batchFirstResponseHeadersGapMs:
        lending.floorReassertion?.responseHeadersGapMs ??
        lending.floorReassertion?.admissionGapMs ?? null,
      batchFirstSuccessGapMs: lending.floorReassertion?.firstSuccessGapMs ?? null,
      handoffDurationMs: handoff.handoffDurationMs ?? null,
      demandToDrainStartMs: handoff.demandToDrainStartMs ?? null,
      drainStartToAcknowledgedMs: handoff.drainStartToAcknowledgedMs ?? null,
      acknowledgedToCommitMs: handoff.acknowledgedToCommitMs ?? null,
      commitToFirstBatchAdmissionMinMs: handoff.commitToFirstBatchAdmissionMinMs ?? null,
      commitToFirstBatchAdmissionMaxMs: handoff.commitToFirstBatchAdmissionMaxMs ?? null,
      demandToFirstBatchAdmissionMinMs: handoff.demandToFirstBatchAdmissionMinMs ?? null,
      demandToFirstBatchAdmissionMaxMs: handoff.demandToFirstBatchAdmissionMaxMs ?? null,
      commitToFirstBatchResponseHeadersMs:
        handoff.commitToFirstBatchResponseHeadersMs ?? handoff.commitToFirstBatchAdmissionMs ?? null,
      demandToFirstBatchResponseHeadersMs:
        handoff.demandToFirstBatchResponseHeadersMs ?? handoff.demandToFirstBatchAdmissionMs ?? null,
      safetyTimeRemainingMs: handoff.safetyTimeRemainingMs ?? handoff.leaseTimeAvoidedMs ?? null,
      predecessorLeaseLeadMs: handoff.predecessorLeaseLeadMs ?? handoff.leaseTimeAvoidedMs ?? null,
      leaseTimeAvoidedMs: handoff.leaseTimeAvoidedMs ?? null,
    };
  });

  const count = (key: keyof (typeof perSeed)[number]): number => perSeed.filter((seed) => seed[key] === true).length;
  const failures: string[] = [];
  if (!policyMatches) failures.push(`capacity policy is not the exact ${capacity.profile} profile`);
  for (const seed of perSeed) {
    const missing: string[] = [];
    if (seed.upstream429s !== 0) missing.push(`${seed.upstream429s} upstream 429s`);
    if (!seed.interactiveTargetMet) {
      missing.push(
        `interactive success ${(seed.interactiveSuccessRate * 100).toFixed(1)}% < ` +
          `${(ADAPTIVE_MIN_INTERACTIVE_SUCCESS_RATE * 100).toFixed(0)}%`,
      );
    }
    if (!seed.batchTargetMet) {
      missing.push(
        `batch completions ${seed.batchSuccess} < protected floor ${seed.minimumBatchSuccesses}`,
      );
    }
    if (!seed.controllerLendingObserved) missing.push("no controller lending event");
    if (!seed.floorRestored) missing.push("batch floor not restored");
    if (!seed.handoffObserved) {
      missing.push("no restoration handoff");
    } else {
      if (seed.handoffAborted) {
        missing.push(
          seed.handoffAbortReason
            ? `handoff aborted (${seed.handoffAbortReason})`
            : "handoff aborted",
        );
      } else if (!seed.handoffCommitted) {
        missing.push("handoff commit not observed");
      }

      if (!seed.handoffSafeEventOrder && !seed.handoffAborted && seed.handoffCommitted) {
        missing.push(
          seed.handoffEveryDrainApplied
            ? "handoff order not proven safe"
            : "not every drain grant was acknowledged before commit",
        );
      }

      if (seed.handoffCommitted && !seed.handoffExactAdmissionProof) {
        missing.push(
          seed.handoffAdmissionOrderViolated
            ? "batch admission proven under predecessor authority"
            : seed.handoffExactAdmissionProvenanceComplete
              ? `exact successor-grant admission proof missing (${seed.handoffAdmissionOrderingStatus})`
              : "exact Tyr admission provenance incomplete",
        );
      }

      if (seed.handoffCommitted && !seed.handoffCommittedBeforeSafetyDeadline) {
        const committedAt = Date.parse(seed.handoffCommittedAt ?? "");
        const safetyAt = Date.parse(seed.handoffSafetyDeadline ?? "");
        missing.push(
          Number.isFinite(committedAt) && Number.isFinite(safetyAt) && committedAt >= safetyAt
            ? "handoff exceeded its safety-authority deadline"
            : "handoff successor safety deadline not proven",
        );
      }
    }
    if (!seed.noAppliedOverallocation) missing.push("applied capacity safety not proven");
    if (seed.batchSuccess <= 0) missing.push("no batch success");
    if (missing.length > 0) failures.push(`seed ${seed.seed}: ${missing.join(", ")}`);
  }

  const occupancyObservedSeeds = count("occupancyLendingObserved");
  if (idleOccupancyRequired && occupancyObservedSeeds === 0) {
    failures.push("no seed showed idle occupancy above the static 28-slot floor");
  }
  const headroomEvidenceSeeds = perSeed.filter(
    (seed) => seed.headroomLendingObserved && seed.dataPlaneHeadroomObserved,
  ).length;
  if (headroomProfile && headroomEvidenceSeeds === 0) {
    failures.push("no seed proved interactive-to-batch headroom lending at both controller and data plane");
  }

  return {
    profile: capacity.profile,
    targets: {
      minimumInteractiveSuccessRate: ADAPTIVE_MIN_INTERACTIVE_SUCCESS_RATE,
      minimumBatchSuccesses: ADAPTIVE_MIN_BATCH_SUCCESSES,
      maximumUpstream429s: 0,
    },
    policyMatches,
    proofContext: context,
    idleOccupancyRequired,
    seeds: perSeed.length,
    passedSeeds: perSeed.filter((seed) => seed.passed).length,
    zeroUpstream429Seeds: perSeed.filter((seed) => seed.upstream429s === 0).length,
    interactiveTargetSeeds: count("interactiveTargetMet"),
    batchTargetSeeds: count("batchTargetMet"),
    occupancyObservedSeeds,
    controllerObservedSeeds: count("controllerLendingObserved"),
    headroomObservedSeeds: count("headroomLendingObserved"),
    dataPlaneHeadroomObservedSeeds: count("dataPlaneHeadroomObserved"),
    headroomEvidenceSeeds,
    floorRestoredSeeds: count("floorRestored"),
    controllerFloorRestoredSeeds: count("controllerFloorRestored"),
    dataPlaneFloorRestoredSeeds: count("dataPlaneFloorRestored"),
    handoffObservedSeeds: count("handoffObserved"),
    handoffCommittedSeeds: count("handoffCommitted"),
    safeHandoffSeeds: count("handoffSafeEventOrder"),
    commitBeforeAdmissionSeeds: count("handoffCommitBeforeBatchAdmission"),
    exactAdmissionProofSeeds: count("handoffExactAdmissionProof"),
    exactAdmissionProvenanceCompleteSeeds: count("handoffExactAdmissionProvenanceComplete"),
    admissionOrderViolationSeeds: count("handoffAdmissionOrderViolated"),
    admissionOrderInconclusiveSeeds: perSeed.filter(
      (seed) => !seed.handoffExactAdmissionProof && !seed.handoffAdmissionOrderViolated,
    ).length,
    handoffWithinSafetyDeadlineSeeds: count("handoffCommittedBeforeSafetyDeadline"),
    handoffBeatLeaseExpirySeeds: count("handoffCommittedBeforeLeaseExpiry"),
    noAppliedOverallocationSeeds: count("noAppliedOverallocation"),
    batchServedSeeds: perSeed.filter((seed) => seed.batchSuccess > 0).length,
    passed:
      policyMatches &&
      perSeed.length > 0 &&
      (!idleOccupancyRequired || occupancyObservedSeeds > 0) &&
      (!headroomProfile || headroomEvidenceSeeds > 0) &&
      perSeed.every((seed) => seed.passed),
    failures,
    perSeed,
  };
}

/** A sweep's adaptive proof: the verdict, why it failed, and one row per seed. */
export type AdaptiveProof = NonNullable<ReturnType<typeof adaptiveProof>>;

export function adaptiveProofFailureMessage(
  proof: Pick<AdaptiveProof, "passed" | "failures"> | null | undefined,
): string | null {
  if (!proof) return "the run did not use an adaptive 28/4 capacity profile";
  if (proof.passed) return null;
  return proof.failures.length > 0
    ? proof.failures.join("; ")
    : "adaptive proof did not pass on every seed";
}
