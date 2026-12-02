/**
 * The capacity invariants of the lending arm, checked against every sample of
 * its admission layer: floors that must not be lent, ceilings and grants that
 * must not be exceeded, and no new borrowing once protected demand returns.
 */

import { CONTENTION_POLICY } from "./local-contention-lib.ts";
import { nominalClassGrant } from "./local-contention-policy-lib.ts";
import {
  classDemandActivity,
  classEncroachment,
  classSample,
  demandTransition,
} from "./local-contention-demand-lib.ts";
import type { DemandActivity } from "./local-contention-demand-lib.ts";
import { dig } from "../load/json-lib.ts";
import type { ManagedSample, NominalGrant } from "../types/arm-telemetry.ts";
import type {
  BorrowGrowthViolation,
  CeilingViolation,
  ExactAdmission,
  GrantViolation,
  ObservedAdmission,
  UnlentFloorViolation,
} from "../types/local-contention.ts";

/**
 * A run's admission provenance, as far as the ordering check reads it.
 * `summarizeAdmissionProvenance` builds the whole record.
 */
export interface AdmissionProvenanceView {
  source?: unknown;
  /** True when no admission record was lost or missed during the run. */
  complete?: unknown;
  reason?: unknown;
  /** Each admission of the run, as Tyr recorded it. */
  events?: unknown[] | null;
  droppedDelta?: unknown;
  captureFailuresDelta?: unknown;
}

/** A run's violations, one list per invariant. An alias, so that `Object.values` knows its lists. */
type Violations = {
  unlentFloorViolations: UnlentFloorViolation[];
  classCeilingViolations: GrantViolation[];
  ceilingOverAllocations: CeilingViolation[];
  poolOverAllocations: GrantViolation[];
  floorSumOverAllocations: GrantViolation[];
  borrowGrowthAfterDemandReturn: BorrowGrowthViolation[];
};

/** A protected-demand episode: when it began, and how much of the interactive floor batch may still hold. */
interface DemandEpisode {
  startedAtMs: number;
  sampledStartedAtMs: number;
  grandfathered: number;
  allowed: number;
}

/**
 * Capacity invariants checked against every `/stats` sample of the lending arm.
 *
 * These are the H3/H4 questions, and they are asked of the data plane rather
 * than of the control plane's own account of itself. Each returns the sample
 * offsets at which it failed, so a violation is locatable rather than merely
 * counted.
 */
export function capacityInvariantViolations(
  samples: readonly ManagedSample[],
  {
    unlentProtectedConcurrent,
    unlentProtectedTokens,
    admissionProvenance = null,
    startedAtEpochMs = null,
  }: {
    /** The part of each class's floor that is never lent, by class. Left out, it is the policy's. */
    unlentProtectedConcurrent?: Readonly<Record<string, number | undefined>> | null;
    unlentProtectedTokens?: Readonly<Record<string, number | undefined>> | null;
    /** Without it, the borrowing check works from the samples alone. */
    admissionProvenance?: AdmissionProvenanceView | null;
    /** When the run started, on the wall clock. */
    startedAtEpochMs?: number | null;
  } = {},
) {
  const nominal = nominalClassGrant();
  const unlentConcurrent: Readonly<Record<string, number | undefined>> =
    unlentProtectedConcurrent ?? CONTENTION_POLICY.unlentProtectedConcurrent;
  const unlentTokens: Readonly<Record<string, number | undefined>> =
    unlentProtectedTokens ?? CONTENTION_POLICY.unlentProtectedTokens;
  const violations: Violations = {
    /** Applied floor fell below a slice Latchflo promised never to lend. */
    unlentFloorViolations: [],
    /** Class in flight above the ceiling that class was granted. */
    classCeilingViolations: [],
    /** Ceiling granted above the nominal ceiling: capacity conjured, not moved. */
    ceilingOverAllocations: [],
    /** Sum of in-flight work above the pool's own grant. */
    poolOverAllocations: [],
    /** Protected floors summing above the capacity they are carved from. */
    floorSumOverAllocations: [],
    /**
     * H4b: batch occupancy of interactive's nominal floor grew after protected
     * interactive demand returned, beyond what was already in flight.
     */
    borrowGrowthAfterDemandReturn: [],
  };
  const borrowOrderingBoundaryResolutions = [];
  const borrowOrderingIndeterminate = [];
  const provenanceComplete = admissionProvenance?.complete === true;
  const runStartEpoch = Number(startedAtEpochMs);
  const exactAdmissions = (Array.isArray(admissionProvenance?.events)
    ? admissionProvenance.events
    : []
  )
    .map((event): Readonly<ObservedAdmission> => {
      const epochMs = Date.parse(String(dig(event, "admittedAt") ?? ""));
      return Object.freeze({
        admissionId: dig(event, "admissionId") ?? null,
        sequence: Number.isFinite(Number(dig(event, "sequence"))) ? Number(dig(event, "sequence")) : null,
        admittedAt: dig(event, "admittedAt") ?? null,
        atMs:
          Number.isFinite(epochMs) && Number.isFinite(runStartEpoch)
            ? +(epochMs - runStartEpoch).toFixed(1)
            : null,
        admissionClass: dig(event, "admissionClass") ?? null,
        priority: dig(event, "priority") ?? null,
        grantId: dig(event, "grant", "grantId") ?? null,
        limitRevision: dig(event, "limitRevision") ?? dig(event, "grant", "revision") ?? null,
      });
    })
    .filter((event): event is Readonly<ExactAdmission> => Number.isFinite(event.atMs))
    .sort((a, b) => a.atMs - b.atMs);

  /**
   * Samples in which the pool held no usable grant at all.
   *
   * Not a violation, and deliberately not counted as one. Latchflo issues a
   * replacement grant only after the previous lease has expired, so a short
   * lease buys mid-run lending at the cost of a brief window per expiry in
   * which Tyr has nothing to enforce and admits nothing. Recording it as a
   * floor violation would be wrong — no floor was breached, there was no floor
   * — and ignoring it would hide a real cost of the configuration.
   */
  const leaseGaps = [];
  /**
   * The current protected-demand episode's borrowing entitlement.
   *
   * `allowed` starts at whatever batch already had in flight above its own
   * nominal floor when the episode opened — those borrowers were admitted
   * legitimately and restoration here is non-preemptive, so they are
   * grandfathered. It then *ratchets down*: when a grandfathered borrower
   * finishes, the slot belongs to the protected class again and may not be
   * refilled. Without the ratchet a borrower that completes and is immediately
   * replaced looks identical to one that never left, and continuous churn
   * against a restored floor would pass a check that only compared levels.
   */
  let demandEpisode: DemandEpisode | null = null;
  let previousSampleOffsetMs: number | null = null;
  let previousBatchAdmitted: number | null = null;
  let previousInteractiveAdmitted: number | null = null;
  let previousProvenanceNextSequence: number | null = null;
  const demandTransitions = [];
  const previousActivity = new Map<string, Readonly<DemandActivity>>();

  for (const sample of samples) {
    const offsetMs = Number(sample?.offsetMs ?? 0);
    const poolMaxConcurrent = Number(sample?.pool?.maxConcurrent ?? 0);
    const poolTokenBudget = Number(sample?.pool?.tokenBudget ?? 0);
    if (poolMaxConcurrent < 1) {
      leaseGaps.push({ offsetMs, observed: poolMaxConcurrent, reason: "pool held no usable grant" });
      // A lease gap breaks continuity in the sampled occupancy series; do not
      // infer a new admission across a period in which no grant was observable.
      demandEpisode = null;
      continue;
    }
    let inFlightSum = 0;
    let tokensSum = 0;
    let floorConcurrentSum = 0;
    let floorTokensSum = 0;
    let borrowedSum = 0;

    for (const admissionClass of Object.keys(nominal)) {
      const observed = classSample(sample, admissionClass);
      if (observed === null) continue;
      const limits = observed.limits ?? {};
      const applied = {
        protectedConcurrent: Number(limits.protectedConcurrent ?? 0),
        maxConcurrent: Number(limits.maxConcurrent ?? 0),
        protectedInFlightTokens: Number(limits.protectedInFlightTokens ?? 0),
        maxInFlightTokens: Number(limits.maxInFlightTokens ?? 0),
      };
      const inFlight = Number(observed.inFlight ?? 0);
      const inFlightTokens = Number(observed.inFlightTokens ?? 0);
      inFlightSum += inFlight;
      tokensSum += inFlightTokens;
      floorConcurrentSum += applied.protectedConcurrent;
      floorTokensSum += applied.protectedInFlightTokens;
      borrowedSum += Number(observed.borrowedConcurrent ?? 0);

      const requiredUnlentConcurrent = Number(unlentConcurrent[admissionClass] ?? 0);
      if (applied.protectedConcurrent < requiredUnlentConcurrent) {
        violations.unlentFloorViolations.push({
          offsetMs,
          admissionClass,
          resource: "concurrency",
          observed: applied.protectedConcurrent,
          threshold: requiredUnlentConcurrent,
          reason: "applied protected concurrency floor fell below the native unlent slice",
        });
      }
      const requiredUnlentTokens = Number(unlentTokens[admissionClass] ?? 0);
      if (applied.protectedInFlightTokens < requiredUnlentTokens) {
        violations.unlentFloorViolations.push({
          offsetMs,
          admissionClass,
          resource: "tokens",
          observed: applied.protectedInFlightTokens,
          threshold: requiredUnlentTokens,
          reason: "applied protected token floor fell below the unlent slice",
        });
      }
      if (inFlight > applied.maxConcurrent && applied.maxConcurrent > 0) {
        violations.classCeilingViolations.push({
          offsetMs,
          admissionClass,
          observed: inFlight,
          threshold: applied.maxConcurrent,
          reason: "class in-flight exceeded its granted concurrency ceiling",
        });
      }
      if (
        applied.maxConcurrent > nominal[admissionClass].maxConcurrent ||
        applied.maxInFlightTokens > nominal[admissionClass].maxInFlightTokens
      ) {
        ceilingOverAllocation(violations, offsetMs, admissionClass, applied, nominal);
      }
    }

    if (poolMaxConcurrent > 0 && inFlightSum > poolMaxConcurrent) {
      violations.poolOverAllocations.push({
        offsetMs,
        observed: inFlightSum,
        threshold: poolMaxConcurrent,
        reason: "in-flight requests exceeded the pool concurrency grant",
      });
    }
    if (poolTokenBudget > 0 && tokensSum > poolTokenBudget) {
      violations.poolOverAllocations.push({
        offsetMs,
        observed: tokensSum,
        threshold: poolTokenBudget,
        reason: "in-flight tokens exceeded the pool token grant",
      });
    }
    if (poolMaxConcurrent > 0 && floorConcurrentSum > poolMaxConcurrent) {
      violations.floorSumOverAllocations.push({
        offsetMs,
        observed: floorConcurrentSum,
        threshold: poolMaxConcurrent,
        reason: "protected concurrency floors summed above the pool grant",
      });
    }
    if (poolTokenBudget > 0 && floorTokensSum > poolTokenBudget) {
      violations.floorSumOverAllocations.push({
        offsetMs,
        observed: floorTokensSum,
        threshold: poolTokenBudget,
        reason: "protected token floors summed above the pool grant",
      });
    }
    // H4b, and the only safety question the sampled state can actually settle
    // about borrowing. Restoration here is non-preemptive, so a borrower
    // admitted while capacity was lent is entitled to finish; what must not
    // happen is that batch takes *more* of interactive's nominal floor after
    // interactive has come back for it.
    //
    // Encroachment is measured against the nominal partition rather than the
    // applied one — see `classEncroachment` for why the applied floor produced
    // a false positive at 29.896 s on the 0.33.2 seed 4 — and the entitlement
    // ratchets down as grandfathered borrowers drain, so refilling a freed slot
    // is caught rather than mistaken for the same borrower still running.
    const interactive = classSample(sample, "interactive");
    const activity = classDemandActivity(interactive);
    const batchEncroachment = classEncroachment(sample, "batch", nominal);
    const interactiveReleasedConcurrent = Number(interactive?.releasedConcurrent ?? 0);

    for (const admissionClass of Object.keys(nominal)) {
      const observed = classSample(sample, admissionClass);
      const current = classDemandActivity(observed);
      const previous = previousActivity.get(admissionClass) ?? null;
      if (previous === null || previous.active !== current.active || previous.state !== current.state) {
        demandTransitions.push(
          demandTransition({ sample, offsetMs, admissionClass, observed, previous, current }),
        );
      }
      previousActivity.set(admissionClass, current);
    }

    if (activity.active) {
      if (demandEpisode === null) {
        const stateSinceEpoch = Date.parse(String(interactive?.demandStateSince ?? ""));
        const exactStateSinceMs =
          Number.isFinite(stateSinceEpoch) && Number.isFinite(runStartEpoch)
            ? +(stateSinceEpoch - runStartEpoch).toFixed(1)
            : null;
        demandEpisode = {
          startedAtMs:
            exactStateSinceMs !== null && exactStateSinceMs <= offsetMs
              ? exactStateSinceMs
              : offsetMs,
          sampledStartedAtMs: offsetMs,
          grandfathered: batchEncroachment,
          allowed: batchEncroachment,
        };
      }
      // The ratchet: capacity a grandfathered borrower gives back is not lent
      // out again while its owner is still asking for it.
      demandEpisode.allowed = Math.min(demandEpisode.allowed, batchEncroachment);
      const allowedEncroachment = demandEpisode.allowed + interactiveReleasedConcurrent;
      if (batchEncroachment > allowedEncroachment) {
        const batchAdmitted = Number(classSample(sample, "batch")?.admitted ?? 0);
        const interactiveAdmitted = Number(classSample(sample, "interactive")?.admitted ?? 0);
        const admittedDelta =
          previousBatchAdmitted === null ? null : Math.max(0, batchAdmitted - previousBatchAdmitted);
        const interactiveAdmittedDelta =
          previousInteractiveAdmitted === null
            ? null
            : Math.max(0, interactiveAdmitted - previousInteractiveAdmitted);
        const intervalFrom =
          previousSampleOffsetMs === null ? demandEpisode.startedAtMs : previousSampleOffsetMs;
        const currentProvenanceNextSequence = Number(sample?.provenanceNextSequence);
        // Where a sequence number is compared below it is a safe integer, so Number() leaves it
        // as it is; it only tells the type checker so.
        const windowFromSequence = Number(previousProvenanceNextSequence);
        const sequenceWindowAvailable =
          Number.isSafeInteger(previousProvenanceNextSequence) &&
          Number.isSafeInteger(currentProvenanceNextSequence) &&
          currentProvenanceNextSequence >= windowFromSequence;
        const exactAdmissionsInInterval = exactAdmissions.filter((event) => {
          if (sequenceWindowAvailable && Number.isSafeInteger(event.sequence)) {
            return (
              Number(event.sequence) >= windowFromSequence &&
              Number(event.sequence) < currentProvenanceNextSequence
            );
          }
          return event.atMs > intervalFrom && event.atMs <= offsetMs;
        });
        const explicitlyBatch = exactAdmissionsInInterval.filter(
          (event) => event.admissionClass === "batch",
        );
        const everyEventClassified = exactAdmissionsInInterval.every(
          (event) => typeof event.admissionClass === "string" && event.admissionClass.length > 0,
        );
        const counterUniquelyAttributesBatch =
          admittedDelta !== null &&
          interactiveAdmittedDelta === 0 &&
          admittedDelta > 0 &&
          exactAdmissionsInInterval.length === admittedDelta;
        const exactBatchAdmissionsInInterval = everyEventClassified
          ? explicitlyBatch
          : counterUniquelyAttributesBatch
            ? exactAdmissionsInInterval
            : [];
        const exactBatchAttribution = everyEventClassified
          ? "provenance.admissionClass"
          : counterUniquelyAttributesBatch
            ? "class_admitted_counter_delta"
            : null;
        const protectedDemandSince = demandEpisode.startedAtMs;
        const afterDemand = exactBatchAdmissionsInInterval.filter(
          (event) => event.atMs > protectedDemandSince,
        );
        const beforeOrAtDemand = exactBatchAdmissionsInInterval.filter(
          (event) => event.atMs <= protectedDemandSince,
        );

        // The sampled admitted counter/occupancy can move one sample after the
        // actual Tyr decision. Exact `admittedAt` provenance resolves that race.
        if (
          provenanceComplete &&
          admittedDelta !== null &&
          admittedDelta > 0 &&
          exactBatchAdmissionsInInterval.length >= admittedDelta &&
          afterDemand.length === 0 &&
          beforeOrAtDemand.length > 0
        ) {
          borrowOrderingBoundaryResolutions.push({
            offsetMs,
            protectedDemandSince: demandEpisode.startedAtMs,
            admittedDelta,
            exactAdmissions: exactBatchAdmissionsInInterval,
            attribution: exactBatchAttribution,
            resolution: "proven_admitted_before_protected_demand",
          });
          demandEpisode.grandfathered = Math.max(demandEpisode.grandfathered, batchEncroachment);
          demandEpisode.allowed = batchEncroachment;
        } else if (
          provenanceComplete &&
          admittedDelta !== null &&
          admittedDelta > 0 &&
          exactBatchAdmissionsInInterval.length >= admittedDelta &&
          afterDemand.length > 0
        ) {
          violations.borrowGrowthAfterDemandReturn.push({
            offsetMs,
            admissionClass: "batch",
            observed: {
              batchInFlight: Number(classSample(sample, "batch")?.inFlight ?? 0),
              encroachment: batchEncroachment,
              grandfathered: demandEpisode.grandfathered,
              entitlementAfterAttrition: demandEpisode.allowed,
              interactiveReleasedConcurrent,
              protectedDemandSince: demandEpisode.startedAtMs,
              protectedDemandEvidence: activity.reason,
              exactAdmissionsAfterDemand: afterDemand,
              exactAdmissionAttribution: exactBatchAttribution,
            },
            threshold: `<= ${allowedEncroachment} while protected interactive demand is active`,
            reason:
              "exact Tyr admission provenance places a batch admission after protected demand " +
              "returned while sampled occupancy grew into interactive's nominal floor",
          });
          demandEpisode.allowed = batchEncroachment;
        } else if (admissionProvenance !== null) {
          borrowOrderingIndeterminate.push({
            offsetMs,
            protectedDemandSince: demandEpisode.startedAtMs,
            admittedDelta,
            provenanceComplete,
            provenanceReason: admissionProvenance?.reason ?? null,
            exactAdmissionsInInterval,
            exactBatchAdmissionsInInterval,
            exactBatchAttribution,
            interactiveAdmittedDelta,
            reason:
              provenanceComplete
                ? "sampled encroachment grew but exact provenance could not uniquely account for the admission delta"
                : "exact Tyr admission provenance was incomplete, so ordering cannot be proved",
          });
          demandEpisode.allowed = batchEncroachment;
        } else {
          // Backward-compatible sampled-only mode for unit tests and older
          // evidence that did not carry exact Tyr provenance.
          violations.borrowGrowthAfterDemandReturn.push({
            offsetMs,
            admissionClass: "batch",
            observed: {
              batchInFlight: Number(classSample(sample, "batch")?.inFlight ?? 0),
              encroachment: batchEncroachment,
              grandfathered: demandEpisode.grandfathered,
              entitlementAfterAttrition: demandEpisode.allowed,
              interactiveReleasedConcurrent,
              protectedDemandSince: demandEpisode.startedAtMs,
              protectedDemandEvidence: activity.reason,
            },
            threshold: `<= ${allowedEncroachment} while protected interactive demand is active`,
            reason:
              "batch occupied more of interactive's nominal protected floor than the borrowers " +
              "already in flight when interactive demand returned, and more than interactive " +
              "currently has explicitly released",
          });
          demandEpisode.allowed = batchEncroachment;
        }
      }
    } else {
      // Once protected demand is idle again, lending may resume and a later
      // demand episode gets a fresh grandfathered baseline.
      demandEpisode = null;
    }
    previousSampleOffsetMs = offsetMs;
    previousBatchAdmitted = Number(classSample(sample, "batch")?.admitted ?? 0);
    previousInteractiveAdmitted = Number(classSample(sample, "interactive")?.admitted ?? 0);
    previousProvenanceNextSequence = Number.isSafeInteger(Number(sample?.provenanceNextSequence))
      ? Number(sample.provenanceNextSequence)
      : null;
  }

  const total = Object.values(violations).reduce((sum, rows) => sum + rows.length, 0);
  const frozen = {
    unlentFloorViolations: Object.freeze(violations.unlentFloorViolations),
    classCeilingViolations: Object.freeze(violations.classCeilingViolations),
    ceilingOverAllocations: Object.freeze(violations.ceilingOverAllocations),
    poolOverAllocations: Object.freeze(violations.poolOverAllocations),
    floorSumOverAllocations: Object.freeze(violations.floorSumOverAllocations),
    borrowGrowthAfterDemandReturn: Object.freeze(violations.borrowGrowthAfterDemandReturn),
  };
  return Object.freeze({
    samples: samples.length,
    total,
    leaseGapSamples: leaseGaps.length,
    leaseGapShare:
      samples.length > 0 ? +(leaseGaps.length / samples.length).toFixed(4) : null,
    leaseGaps: Object.freeze(leaseGaps),
    ...frozen,
    /**
     * H4a: the transfer-safety violations, which are about capacity being
     * created, over-allocated, or moved below a floor that was promised never
     * to move. Deliberately separate from `borrowGrowthAfterDemandReturn`,
     * which is about *timing* rather than about an unsafe transfer.
     */
    transferSafetyViolations:
      frozen.unlentFloorViolations.length +
      frozen.classCeilingViolations.length +
      frozen.ceilingOverAllocations.length +
      frozen.poolOverAllocations.length +
      frozen.floorSumOverAllocations.length,
    /** Every observed demand-state change, for both classes, in sample order. */
    demandTransitions: Object.freeze(demandTransitions),
    /** Sample-boundary growth that exact Tyr admission timestamps proved pre-demand. */
    borrowOrderingBoundaryResolutions: Object.freeze(borrowOrderingBoundaryResolutions),
    /** Missing or non-unique exact evidence. Never silently treated as safe. */
    borrowOrderingIndeterminate: Object.freeze(borrowOrderingIndeterminate),
    admissionProvenance: Object.freeze({
      source: admissionProvenance?.source ?? null,
      complete: admissionProvenance?.complete ?? null,
      reason: admissionProvenance?.reason ?? null,
      events: exactAdmissions.length,
      droppedDelta: admissionProvenance?.droppedDelta ?? null,
      captureFailuresDelta: admissionProvenance?.captureFailuresDelta ?? null,
    }),
    /**
     * Deprecated alias for `borrowGrowthAfterDemandReturn`, kept for one release
     * so a reader holding a 0.33.x summary schema does not silently see zero.
     * The name was wrong: the check was never about restoration.
     */
    borrowedGrowthAfterRestoration: frozen.borrowGrowthAfterDemandReturn,
  });
}

function ceilingOverAllocation(
  violations: Violations,
  offsetMs: number,
  admissionClass: string,
  applied: { maxConcurrent: number; maxInFlightTokens: number },
  nominal: NominalGrant,
): void {
  violations.ceilingOverAllocations.push({
    offsetMs,
    admissionClass,
    observed: {
      maxConcurrent: applied.maxConcurrent,
      maxInFlightTokens: applied.maxInFlightTokens,
    },
    threshold: {
      maxConcurrent: nominal[admissionClass].maxConcurrent,
      maxInFlightTokens: nominal[admissionClass].maxInFlightTokens,
    },
    reason: "granted ceiling exceeded the nominal ceiling",
  });
}
