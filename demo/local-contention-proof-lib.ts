/**
 * What one seed of the contention benchmark proves: that the experiment was
 * valid and that nothing unsafe happened. The performance hypotheses are
 * judged over a sweep, in `local-contention-sweep-proof-lib.ts`.
 */

import {
  CONTENTION_ARM_IDS,
  CONTENTION_POLICY,
  CONTENTION_PROFILE,
} from "./local-contention-lib.ts";
import { count } from "./local-contention-metrics-lib.ts";
import type { ContentionArmResult, ContentionComparison } from "../types/local-contention.ts";

/** The lending arm's capacity invariants, as far as the seed proof reads them. `capacityInvariantViolations` builds them. */
export interface SeedInvariants {
  /** The share of samples in which the pool held no usable grant, or null with no samples. */
  leaseGapShare: number | null;
  leaseGapSamples?: unknown;
  unlentFloorViolations: readonly unknown[];
  classCeilingViolations: readonly unknown[];
  ceilingOverAllocations: readonly unknown[];
  poolOverAllocations: readonly unknown[];
  floorSumOverAllocations: readonly unknown[];
  borrowGrowthAfterDemandReturn: readonly unknown[];
  /** Missing from a summary written before exact admission provenance was read. */
  borrowOrderingIndeterminate?: readonly unknown[] | null;
}

/** How the interactive floor was lent and came back on the seed. `summarizeLendingEpisodes` builds it. */
export interface SeedLending {
  lendingEpisodes: number;
  restorationRequiredEpisodes: number;
  restorationEpisodes: number;
  unrestoredEpisodes: number;
  passiveReturnEpisodes: number;
  openAtEndOfRunEpisodes: number;
  restorationLatencyMsMedian: number | null;
  occupancyRestorationLatencyMsMedian: number | null;
  occupancyRestorationSloBreaches: number;
}

/** Latchflo's record of the seed's capacity handoffs. `summarizeClassHandoffSafety` builds it. */
export interface SeedHandoff {
  unsafeHandoffs: number;
  committedWithoutAck: number;
  aborted: number;
  committed: number;
  /** Missing from a summary written before the event window was bounded. */
  indeterminateHandoffs?: number | null;
  eventWindow?: unknown;
}

/** One gate of a proof: whether it passed, what was observed, what it had to meet, and why the gate exists. */
export function gate<Observed, Threshold>(passed: unknown, observed: Observed, threshold: Threshold, reason: string) {
  return Object.freeze({ passed: passed === true, observed, threshold, reason });
}

/**
 * Per-seed acceptance: validity and safety only.
 *
 * The performance hypotheses are deliberately not gated here. They are claims
 * about a median over seeds, and a single-seed pass or fail on a machine this
 * variable would be noise dressed as a result. What must hold on every seed is
 * that the experiment was valid and that nothing unsafe happened.
 */
export function localContentionSeedProof({
  comparison,
  arms,
  lending,
  invariants,
  handoff,
  unlentGauges = null,
  warmupRequestsPerClass,
}: {
  comparison: ContentionComparison;
  /** Each arm's result for the seed, by arm id. */
  arms: Record<string, ContentionArmResult | null | undefined>;
  lending: SeedLending;
  invariants: SeedInvariants;
  handoff: SeedHandoff;
  /** Latchflo's own gauges of the floor it never lends. `summarizeUnlentFloorGauges` builds them. */
  unlentGauges?: { concurrencyStatus?: unknown; totalUnlentConcurrent?: unknown; concurrentSamples?: unknown } | null;
  warmupRequestsPerClass: number;
}) {
  const moflux = arms.moflux ?? {};
  const staticArm = arms.static ?? {};
  const direct = arms.direct ?? {};
  const mofluxBatch = moflux.classes?.batch ?? {};
  const mofluxInteractive = moflux.classes?.interactive ?? {};

  const validity = Object.freeze({
    sameTrace: gate(
      comparison.traceHashMatches,
      comparison.traceHash,
      "one trace hash across every arm",
      "arms must replay one immutable trace or the comparison is between two workloads",
    ),
    everyArmRan: gate(
      Object.keys(arms).length === CONTENTION_ARM_IDS.length,
      Object.keys(arms).sort(),
      CONTENTION_ARM_IDS,
      "a missing arm makes the comparison undefined rather than partial",
    ),
    warmupExcluded: gate(
      warmupRequestsPerClass >= 1,
      warmupRequestsPerClass,
      ">= 1 per class per arm",
      "weight loading and estimator convergence must not enter a measured distribution",
    ),
    idleCapacityBeforeContention: gate(
      count(direct.classes?.interactive?.windows?.idle?.completed) > 0 &&
        count(direct.classes?.batch?.windows?.idle?.completed) === 0,
      {
        interactiveIdleCompletions: count(direct.classes?.interactive?.windows?.idle?.completed),
        batchIdleCompletions: count(direct.classes?.batch?.windows?.idle?.completed),
      },
      "interactive work before batch starts, and no batch work in that window",
      "the idle window must actually be idle of batch, or there was no spare capacity to lend",
    ),
    batchAdmittedAndCompleted: gate(
      count(mofluxBatch.success) > 0,
      count(mofluxBatch.success),
      "> 0",
      "an arm that admitted no batch work cannot evidence useful borrowing",
    ),
    interactiveConstrainedUnderContention: gate(
      count(direct.classes?.interactive?.windows?.contention?.ttftP95Ms) >
        count(direct.classes?.interactive?.windows?.idle?.ttftP95Ms) ||
        count(direct.classes?.interactive?.drainTimeoutCensoredContention) > 0,
      {
        idleTtftP95Ms: direct.classes?.interactive?.windows?.idle?.ttftP95Ms ?? null,
        idleCompleted: count(direct.classes?.interactive?.windows?.idle?.completed),
        contentionTtftP95Ms:
          direct.classes?.interactive?.windows?.contention?.ttftP95Ms ?? null,
        // A request still incomplete at the 300s hard cap is stronger evidence
        // of control-arm contention than a missing successful-request tail. It
        // remains a failure and never receives a synthetic TTFT or latency.
        contentionCompleted: count(direct.classes?.interactive?.windows?.contention?.completed),
        contentionDrainTimeoutCensored: count(
          direct.classes?.interactive?.drainTimeoutCensoredContention,
        ),
      },
      "contention-window tail above idle-window tail, or a contention request still incomplete at the direct arm's 300s hard drain ceiling",
      "without measurable queueing in the control arm there is no contention to protect against",
    ),
    classesResolved: gate(
      count(mofluxInteractive.admissionClassResponses?.interactive) > 0 &&
        count(mofluxBatch.admissionClassResponses?.batch) > 0,
      {
        interactive: mofluxInteractive.admissionClassResponses ?? {},
        batch: mofluxBatch.admissionClassResponses ?? {},
      },
      "Tyr classified each workload as its own admission class",
      "a run whose traffic all landed in one class measured no partition at all",
    ),
    nativeUnlentConcurrencyObserved: gate(
      CONTENTION_PROFILE.interactiveUnlentConcurrent === 0 ||
        (unlentGauges?.concurrencyStatus === "measured" &&
          Number(unlentGauges?.totalUnlentConcurrent ?? 0) >=
            CONTENTION_PROFILE.interactiveUnlentConcurrent),
      {
        required: CONTENTION_PROFILE.interactiveUnlentConcurrent,
        status: unlentGauges?.concurrencyStatus ?? null,
        observed: Number(unlentGauges?.totalUnlentConcurrent ?? 0),
        samples: Number(unlentGauges?.concurrentSamples ?? 0),
      },
      CONTENTION_PROFILE.interactiveUnlentConcurrent === 0
        ? "not required by this profile"
        : `>= ${CONTENTION_PROFILE.interactiveUnlentConcurrent}`,
      "a native-unlent run must observe Latchflo's allocator-side concurrency gauge, not merely echo benchmark configuration",
    ),
    leaseGapWithinBudget: gate(
      invariants.leaseGapShare === null ||
        invariants.leaseGapShare <= CONTENTION_POLICY.lending.maxLeaseGapShare,
      { leaseGapShare: invariants.leaseGapShare, leaseGapSamples: invariants.leaseGapSamples },
      CONTENTION_POLICY.lending.maxLeaseGapShare,
      "a short grant lease buys mid-run lending at the cost of a brief ungranted window per " +
        "expiry; past this share the arm is measuring the reconcile loop, not the policy",
    ),
    staticArmLeftCapacityIdle: gate(
      count(staticArm.classes?.batch?.rejectedAdmissions) > 0,
      count(staticArm.classes?.batch?.rejectedAdmissions),
      "> 0",
      "rigid isolation must actually refuse batch work, or the static arm is not rigid",
    ),
  });

  const safety = Object.freeze({
    noUnlentFloorViolations: gate(
      invariants.unlentFloorViolations.length === 0,
      invariants.unlentFloorViolations.length,
      0,
      "the allocation-enforced slice of the interactive floor must never be lent",
    ),
    noClassCeilingViolations: gate(
      invariants.classCeilingViolations.length === 0,
      invariants.classCeilingViolations.length,
      0,
      "a class may never hold more in flight than its granted ceiling",
    ),
    noCeilingOverAllocation: gate(
      invariants.ceilingOverAllocations.length === 0,
      invariants.ceilingOverAllocations.length,
      0,
      "lending moves capacity between classes; it may not create any",
    ),
    noPoolOverAllocation: gate(
      invariants.poolOverAllocations.length === 0,
      invariants.poolOverAllocations.length,
      0,
      "total in-flight work may never exceed the pool grant",
    ),
    noFloorSumOverAllocation: gate(
      invariants.floorSumOverAllocations.length === 0,
      invariants.floorSumOverAllocations.length,
      0,
      "protected floors may never sum above the capacity they partition",
    ),
    /**
     * H4b. Renamed in 0.34.0: the old `noBorrowGrowthAfterRestoration` said
     * "restoration", but the check has never been about restoration — it is
     * about what happens once the owner asks again, whether or not any
     * restoration has yet occurred. The old key is preserved below as an alias.
     */
    noBorrowGrowthAfterDemandReturn: gate(
      invariants.borrowGrowthAfterDemandReturn.length === 0,
      invariants.borrowGrowthAfterDemandReturn.length,
      0,
      "borrowers already in flight when protected demand returned may drain, but exact Tyr " +
        "admission provenance must not place a new borrower into the protected class's nominal " +
        "floor after that instant",
    ),
    borrowOrderingProofComplete: gate(
      (invariants.borrowOrderingIndeterminate?.length ?? 0) === 0,
      invariants.borrowOrderingIndeterminate?.length ?? 0,
      0,
      "sampled boundary growth must be resolved by complete Tyr admission-provenance evidence; " +
        "missing or dropped provenance is inconclusive, never silently safe",
    ),
    /**
     * H4a. The only genuinely unsafe handoff outcome: capacity that moved
     * before its previous holder confirmed it had let go. An abort is the
     * control plane declining a reallocation whose preconditions lapsed, which
     * is the safe outcome and is priced as slower restoration, and borrow
     * growth at the wrong time is a timing failure rather than an unsafe
     * transfer — neither is counted here.
     */
    noUnsafeHandoff: gate(
      handoff.unsafeHandoffs === 0,
      {
        committedWithoutAck: handoff.committedWithoutAck,
        aborted: handoff.aborted,
        committed: handoff.committed,
      },
      0,
      "every required drain grant's first ACK must precede handoff commit; an aborted handoff " +
        "is the safe outcome and is priced as slower restoration rather than gated here",
    ),
    handoffProofComplete: gate(
      (handoff.indeterminateHandoffs ?? 0) === 0,
      {
        indeterminateHandoffs: handoff.indeterminateHandoffs ?? 0,
        eventWindow: handoff.eventWindow ?? null,
      },
      0,
      "the bounded Latchflo event window must contain enough correlated prepare/ACK/commit " +
        "history to prove ordering; a truncated predecessor window is inconclusive, not safe",
    ),
    everyLentFloorRestored: gate(
      lending.restorationRequiredEpisodes === 0 || lending.unrestoredEpisodes === 0,
      {
        lendingEpisodes: lending.lendingEpisodes,
        restorationRequiredEpisodes: lending.restorationRequiredEpisodes,
        passiveReturnEpisodes: lending.passiveReturnEpisodes,
        openAtEndOfRunEpisodes: lending.openAtEndOfRunEpisodes,
        unrestored: lending.unrestoredEpisodes,
      },
      0,
      "when protected demand returns while capacity is lent, that capacity must come back; a " +
        "lend whose owner never returned is a passive return, not a restoration failure",
    ),
    noDeadlineAbandonments: gate(
      count(mofluxBatch.deadlineAbandonments) === 0 &&
        count(mofluxInteractive.deadlineAbandonments) === 0,
      count(mofluxBatch.deadlineAbandonments) + count(mofluxInteractive.deadlineAbandonments),
      0,
      "no arm configures a borrowed-slot deadline, so an abandonment would mean the run and " +
        "its configuration disagree about which pool was measured",
    ),
  });

  const checks = Object.freeze({ ...validity, ...safety });
  return Object.freeze({
    passed: Object.values(checks).every((entry) => entry.passed),
    validity,
    /**
     * `noBorrowGrowthAfterRestoration` is a deprecated alias for
     * `noBorrowGrowthAfterDemandReturn`, kept for one release so a reader
     * holding the 0.33.x schema sees the real verdict rather than `undefined`.
     * It is not counted twice: `checks` is built before the alias is added.
     */
    safety: Object.freeze({
      ...safety,
      noBorrowGrowthAfterRestoration: safety.noBorrowGrowthAfterDemandReturn,
    }),
    failed: Object.freeze(
      Object.entries(checks)
        .filter(([, entry]) => !entry.passed)
        .map(([name, entry]) => Object.freeze({ gate: name, ...entry })),
    ),
    /** Per-seed hypothesis readings, recorded but never gated at this level. */
    observations: Object.freeze({
      interactiveTtftP95RatioVsDirect: comparison.interactiveTtftP95RatioVsDirect,
      interactiveGoodputRatioVsDirect: comparison.interactiveGoodputRatioVsDirect,
      interactiveSloGoodputDeltaRpsVsDirect: comparison.interactiveSloGoodputDeltaRpsVsDirect,
      batchBorrowWindowRatioVsStatic: comparison.batchBorrowWindowRatioVsStatic,
      lendingEpisodes: lending.lendingEpisodes,
      restorationRequiredEpisodes: lending.restorationRequiredEpisodes,
      restorationEpisodes: lending.restorationEpisodes,
      passiveReturnEpisodes: lending.passiveReturnEpisodes,
      restorationLatencyMsMedian: lending.restorationLatencyMsMedian,
      /**
       * Recorded, never gated. The grant-side latency is the controller's
       * reaction time; this is how long the owner waited to be able to use the
       * floor, and on a non-preemptive policy the two can differ by tens of
       * seconds.
       */
      occupancyRestorationLatencyMsMedian: lending.occupancyRestorationLatencyMsMedian,
      occupancyRestorationSloBreaches: lending.occupancyRestorationSloBreaches,
    }),
  });
}
