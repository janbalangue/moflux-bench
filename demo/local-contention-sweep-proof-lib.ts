/**
 * How a seed's arms compare, what a sweep of seeds proves about the
 * benchmark's hypotheses, and the cross-seed aggregate of one arm's class.
 */

import { HYPOTHESIS_THRESHOLDS } from "./local-contention-lib.ts";
import { count, isFiniteNumber, median, observed } from "./local-contention-metrics-lib.ts";
import { gate } from "./local-contention-proof-lib.ts";
import type {
  ContentionArmClass,
  ContentionArmResult,
  ContentionComparison,
} from "../types/local-contention.ts";

/** The safety gates of a seed that the sweep's hypotheses are judged on. */
type JudgedSafetyGate =
  | "noUnsafeHandoff"
  | "handoffProofComplete"
  | "noUnlentFloorViolations"
  | "noClassCeilingViolations"
  | "noCeilingOverAllocation"
  | "noPoolOverAllocation"
  | "noFloorSumOverAllocation"
  | "noBorrowGrowthAfterDemandReturn"
  | "borrowOrderingProofComplete"
  | "everyLentFloorRestored";

/** A seed's verdict, as far as the sweep proof reads it. `localContentionSeedProof` builds it. */
export interface SeedVerdict {
  passed: boolean;
  safety: Readonly<Record<JudgedSafetyGate, { passed: boolean }>>;
}

/**
 * A ratio, or `null` when either side is missing.
 *
 * A ratio built from an absent latency distribution is not zero and not
 * infinite; it is undefined, and the only honest way to carry it is `null`.
 * `bottom <= 0` is refused for the same reason a division by zero is.
 */
function ratio(numerator: unknown, denominator: unknown): number | null {
  const top = observed(numerator);
  const bottom = observed(denominator);
  if (top === null || bottom === null || bottom <= 0) return null;
  return +(top / bottom).toFixed(4);
}

/**
 * Cross-arm comparison for one seed.
 *
 * The contention window (interactive back, batch still running) is the window
 * H1 is about; the borrow window (interactive quiet, batch running) is the one
 * H2 is about. Both are fixed offsets from the trace, identical in every arm,
 * so the windows are comparable by construction rather than by inspection.
 */
export function compareLocalContention(arms: Record<string, ContentionArmResult | null | undefined>) {
  const ids = Object.keys(arms);
  const traceHashes = [...new Set(ids.map((id) => arms[id]?.trace?.hash))];
  const interactive = Object.fromEntries(
    ids.map((id) => [id, arms[id]?.classes?.interactive ?? null]),
  );
  const batch = Object.fromEntries(ids.map((id) => [id, arms[id]?.classes?.batch ?? null]));

  const contention = (id: string, workload: string) =>
    (workload === "interactive" ? interactive : batch)[id]?.windows?.contention ?? null;
  const borrow = (id: string, workload: string) =>
    (workload === "interactive" ? interactive : batch)[id]?.windows?.borrow ?? null;

  const interactiveTtftRatio = ratio(
    contention("moflux", "interactive")?.ttftP95Ms,
    contention("direct", "interactive")?.ttftP95Ms,
  );
  const interactiveGoodputRatio = ratio(
    contention("moflux", "interactive")?.goodputRps,
    contention("direct", "interactive")?.goodputRps,
  );
  const interactiveSloGoodputDelta = (() => {
    const moflux = Number(contention("moflux", "interactive")?.sloGoodputRps);
    const direct = Number(contention("direct", "interactive")?.sloGoodputRps);
    return Number.isFinite(moflux) && Number.isFinite(direct) ? +(moflux - direct).toFixed(4) : null;
  })();
  const batchBorrowRatio = ratio(
    borrow("moflux", "batch")?.completed,
    borrow("static", "batch")?.completed,
  );

  return Object.freeze({
    traceHashMatches: traceHashes.length === 1 && typeof traceHashes[0] === "string",
    traceHash: traceHashes.length === 1 ? traceHashes[0] : null,
    interactive: Object.freeze(interactive),
    batch: Object.freeze(batch),
    /** Descriptive only: successful-request tail latency under contention. */
    interactiveTtftP95RatioVsDirect: interactiveTtftRatio,
    /** Descriptive only: all successful interactive work, regardless of SLO. */
    interactiveGoodputRatioVsDirect: interactiveGoodputRatio,
    /** H1: useful interactive work, charging both deep queues and local rejection. */
    interactiveSloGoodputDeltaRpsVsDirect: interactiveSloGoodputDelta,
    /** H2: batch completions while the interactive floor was idle, versus static. */
    batchBorrowWindowRatioVsStatic: batchBorrowRatio,
    batchBorrowWindowCompleted: Object.freeze(
      Object.fromEntries(ids.map((id) => [id, borrow(id, "batch")?.completed ?? 0])),
    ),
    interactiveContentionTtftP95Ms: Object.freeze(
      Object.fromEntries(ids.map((id) => [id, contention(id, "interactive")?.ttftP95Ms ?? null])),
    ),
    interactiveContentionGoodputRps: Object.freeze(
      Object.fromEntries(ids.map((id) => [id, contention(id, "interactive")?.goodputRps ?? null])),
    ),
    interactiveContentionSloGoodputRps: Object.freeze(
      Object.fromEntries(ids.map((id) => [id, contention(id, "interactive")?.sloGoodputRps ?? null])),
    ),
  });
}

/**
 * The benchmark's own acceptance object.
 *
 * Named `localContentionProof` in the summary and never merged with any other
 * benchmark's gates: an earlier release taught this repository that a shared
 * `passed` field turns one benchmark's regression into another's silent pass.
 *
 * The performance gates are evaluated on medians across seeds, against the
 * thresholds pre-registered in `HYPOTHESIS_THRESHOLDS`. They can fail, and a
 * run in which MoFlux does not protect interactive traffic is required to say
 * so — that is the difference between a benchmark and a demonstration.
 */
export function localContentionProof({ seeds, seedProofs, comparisons, requiredSeeds = 1 }: {
  seeds: readonly unknown[];
  seedProofs: readonly SeedVerdict[];
  comparisons: readonly ContentionComparison[];
  /** How many seeds the sweep must carry. */
  requiredSeeds?: number;
}) {
  const ttftRatios = comparisons
    .map((row) => row.interactiveTtftP95RatioVsDirect)
    .filter(Number.isFinite);
  const goodputRatios = comparisons
    .map((row) => row.interactiveGoodputRatioVsDirect)
    .filter(Number.isFinite);
  const sloGoodputDeltas = comparisons
    .map((row) => row.interactiveSloGoodputDeltaRpsVsDirect)
    .filter(Number.isFinite);
  const borrowRatios = comparisons
    .map((row) => row.batchBorrowWindowRatioVsStatic)
    .filter(Number.isFinite);

  const ttftMedian = median(ttftRatios);
  const goodputMedian = median(goodputRatios);
  const sloGoodputDeltaMedian = median(sloGoodputDeltas);
  const borrowMedian = median(borrowRatios);

  // H1 is deliberately based on SLO-good work, not the latency distribution of
  // survivors. A proxy that rejects most interactive requests must not win just
  // because the few requests it admitted were fast.
  const sloGoodputImproved =
    isFiniteNumber(sloGoodputDeltaMedian) &&
    sloGoodputDeltaMedian >= HYPOTHESIS_THRESHOLDS.interactiveSloGoodputDeltaMinRps;

  /** H4a: nothing unsafe was transferred. */
  const transferSafe = (proof: SeedVerdict) =>
    proof.safety.noUnsafeHandoff.passed &&
    proof.safety.handoffProofComplete.passed &&
    proof.safety.noUnlentFloorViolations.passed &&
    proof.safety.noClassCeilingViolations.passed &&
    proof.safety.noCeilingOverAllocation.passed &&
    proof.safety.noPoolOverAllocation.passed &&
    proof.safety.noFloorSumOverAllocation.passed;
  /** H4b: nothing new was borrowed after the owner came back, and it converged. */
  const postDemandSafe = (proof: SeedVerdict) =>
    proof.safety.noBorrowGrowthAfterDemandReturn.passed &&
    proof.safety.borrowOrderingProofComplete.passed &&
    proof.safety.everyLentFloorRestored.passed;

  const checks = Object.freeze({
    enoughSeeds: gate(
      seeds.length >= requiredSeeds,
      seeds.length,
      requiredSeeds,
      "a single run is not evidence; the sweep must carry the seed count it claims",
    ),
    everySeedValidAndSafe: gate(
      seedProofs.length > 0 && seedProofs.every((proof) => proof.passed),
      seedProofs.filter((proof) => proof.passed).length,
      seedProofs.length,
      "validity and safety are absolute, not averaged: one unsafe seed fails the run",
    ),
    h1InteractivePreserved: gate(
      sloGoodputImproved,
      {
        sloGoodputDeltaRpsMedian: sloGoodputDeltaMedian,
        descriptiveTtftP95RatioMedian: ttftMedian,
        descriptiveGoodputRatioMedian: goodputMedian,
      },
      {
        sloGoodputDeltaMinRps: HYPOTHESIS_THRESHOLDS.interactiveSloGoodputDeltaMinRps,
        ttftSloMs: HYPOTHESIS_THRESHOLDS.interactiveSloTtftMaxMs,
        latencySloMs: HYPOTHESIS_THRESHOLDS.interactiveSloLatencyMaxMs,
      },
      "H1: under contention MoFlux must complete materially more interactive work within the predeclared TTFT and completion-latency SLOs than unmanaged Ollama",
    ),
    h2BatchBorrowedIdleCapacity: gate(
      isFiniteNumber(borrowMedian) &&
        borrowMedian >= HYPOTHESIS_THRESHOLDS.batchBorrowRatioMin,
      { batchBorrowRatioMedian: borrowMedian },
      HYPOTHESIS_THRESHOLDS.batchBorrowRatioMin,
      "H2: while the interactive floor is idle, MoFlux must complete materially more batch " +
        "work than a rigid static partition",
    ),
    h3ProtectedFloorNeverViolated: gate(
      seedProofs.every((proof) => proof.safety.noUnlentFloorViolations.passed) &&
        seedProofs.every((proof) => proof.safety.everyLentFloorRestored.passed),
      seedProofs.filter(
        (proof) =>
          proof.safety.noUnlentFloorViolations.passed &&
          proof.safety.everyLentFloorRestored.passed,
      ).length,
      seedProofs.length,
      "H3: the configured interactive protected floor is never violated",
    ),
    /**
     * H4a — capacity transfer safety.
     *
     * Everything that would mean capacity was created, over-allocated, moved
     * below a floor promised never to move, or handed over before its previous
     * holder acknowledged letting go. These are absolute: a system that does
     * any of them is unsafe regardless of timing.
     *
     * Split from H4b in 0.34.0 because the combined gate could not say which
     * kind of failure had occurred, and had twice reported an
     * acknowledged-and-aborted-safe handoff run as "unsafe capacity handoff"
     * when what actually happened was borrow growth at a suspect instant.
     */
    h4aNoUnsafeCapacityTransfer: gate(
      seedProofs.every((proof) => transferSafe(proof)),
      seedProofs.filter((proof) => transferSafe(proof)).length,
      seedProofs.length,
      "H4a: lending and restoration move capacity without creating it, without breaching a " +
        "class ceiling, pool grant, floor sum or unlent slice, and without committing a " +
        "handoff that was never acknowledged",
    ),
    /**
     * H4b — no new borrowing after protected demand returns.
     *
     * A timing property, not a safety-of-transfer property. Borrowers already
     * in flight are grandfathered because restoration here is non-preemptive;
     * what must hold is that no new loan is made after the owner asks again,
     * that a slot a grandfathered borrower gives back is not refilled, and that
     * every episode which actually required restoration converged.
     */
    h4bNoBorrowingAfterProtectedDemandReturn: gate(
      seedProofs.every((proof) => postDemandSafe(proof)),
      seedProofs.filter((proof) => postDemandSafe(proof)).length,
      seedProofs.length,
      "H4b: once protected demand returns, no new borrowing of that class's floor begins and " +
        "every restoration-required episode converges",
    ),
  });

  return Object.freeze({
    passed: Object.values(checks).every((entry) => entry.passed),
    hypotheses: Object.freeze({
      h1: checks.h1InteractivePreserved.passed,
      h2: checks.h2BatchBorrowedIdleCapacity.passed,
      h3: checks.h3ProtectedFloorNeverViolated.passed,
      h4a: checks.h4aNoUnsafeCapacityTransfer.passed,
      h4b: checks.h4bNoBorrowingAfterProtectedDemandReturn.passed,
      /**
       * Deprecated: the 0.33.x combined verdict, retained for one release as
       * the conjunction of the two gates that replaced it. A reader who needs
       * to know *which* failed must read h4a and h4b.
       */
      h4:
        checks.h4aNoUnsafeCapacityTransfer.passed &&
        checks.h4bNoBorrowingAfterProtectedDemandReturn.passed,
    }),
    checks,
    failed: Object.freeze(
      Object.entries(checks)
        .filter(([, entry]) => !entry.passed)
        .map(([name, entry]) => Object.freeze({ gate: name, ...entry })),
    ),
    thresholds: HYPOTHESIS_THRESHOLDS,
    sampleCounts: Object.freeze({
      seeds: seeds.length,
      ttftRatioSamples: ttftRatios.length,
      goodputRatioSamples: goodputRatios.length,
      sloGoodputDeltaSamples: sloGoodputDeltas.length,
      batchBorrowRatioSamples: borrowRatios.length,
    }),
  });
}

/**
 * Cross-seed aggregate for one arm and one workload class.
 *
 * Medians with min/max and an explicit `n`, because a median without its sample
 * count is a number pretending to be a distribution.
 */
export function aggregateArmClass(rows: readonly ContentionArmClass[]) {
  const pick = (selector: (row: ContentionArmClass) => unknown) => rows.map(selector).filter(isFiniteNumber);
  const spread = (values: readonly number[]) =>
    Object.freeze({
      median: median(values),
      min: values.length > 0 ? +Math.min(...values).toFixed(2) : null,
      max: values.length > 0 ? +Math.max(...values).toFixed(2) : null,
      n: values.length,
    });
  return Object.freeze({
    logicalTotal: rows.reduce((sum, row) => sum + count(row.logical), 0),
    successTotal: rows.reduce((sum, row) => sum + count(row.success), 0),
    successRate: spread(pick((row) => row.successRate)),
    goodputRps: spread(pick((row) => row.goodputRps)),
    ttftP50Ms: spread(pick((row) => row.ttftMs?.p50)),
    ttftP95Ms: spread(pick((row) => row.ttftMs?.p95)),
    latencyP50Ms: spread(pick((row) => row.latencyMs?.p50)),
    latencyP95Ms: spread(pick((row) => row.latencyMs?.p95)),
    promptTokensTotal: rows.reduce((sum, row) => sum + count(row.promptTokens), 0),
    completionTokensTotal: rows.reduce((sum, row) => sum + count(row.completionTokens), 0),
    totalTokensTotal: rows.reduce((sum, row) => sum + count(row.totalTokens), 0),
    rejectedAdmissionsTotal: rows.reduce((sum, row) => sum + count(row.rejectedAdmissions), 0),
    deadlineAbandonmentsTotal: rows.reduce((sum, row) => sum + count(row.deadlineAbandonments), 0),
    tornStreamsTotal: rows.reduce((sum, row) => sum + count(row.tornStreams), 0),
    serverErrorsTotal: rows.reduce((sum, row) => sum + count(row.serverErrors), 0),
    drainTimeoutCensoredTotal: rows.reduce(
      (sum, row) => sum + count(row.drainTimeoutCensored),
      0,
    ),
    borrowWindowCompleted: spread(pick((row) => row.windows?.borrow?.completed)),
    contentionWindowCompleted: spread(pick((row) => row.windows?.contention?.completed)),
    contentionWindowGoodputRps: spread(pick((row) => row.windows?.contention?.goodputRps)),
    contentionWindowSloGoodputRps: spread(pick((row) => row.windows?.contention?.sloGoodputRps)),
    contentionWindowTtftP95Ms: spread(pick((row) => row.windows?.contention?.ttftP95Ms)),
    idleWindowTtftP95Ms: spread(pick((row) => row.windows?.idle?.ttftP95Ms)),
  });
}
