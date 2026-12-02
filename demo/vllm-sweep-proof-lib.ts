/**
 * What the arms of one vLLM seed show side by side, and what a sweep of seeds
 * proves: how the MoFlux arm's interactive floor was lent and came back, the
 * differences the hypotheses are about, the hypotheses themselves, and the
 * manipulation check for an admission boundary above the engine's own.
 *
 * `vllm-proof-lib.ts` decides first whether a seed is valid evidence at all.
 */

import {
  VLLM_ARM_IDS,
  VLLM_HYPOTHESIS_THRESHOLDS,
  VLLM_MAX_NUM_SEQS,
  VLLM_PUBLICATION_SEED_COUNT,
  VLLM_WORKLOAD,
  armOrderIsCounterbalanced,
} from "./vllm-contention-lib.ts";
import { VLLM_POLICY, partitionLabel } from "./vllm-policy-lib.ts";
import { gate } from "./vllm-proof-lib.ts";
import { isFiniteNumber, observed, round } from "./vllm-telemetry-lib.ts";
import type { DemandReturn, ManagedSample } from "../types/arm-telemetry.ts";
import type { VllmArmResult, VllmPolicy, VllmSeedRow, VllmWorkload } from "../types/vllm.ts";

export function summarizeManagedRecovery(
  samples: readonly ManagedSample[] = [],
  workload: Pick<VllmWorkload, "batchStartMs" | "interactiveResumeStartMs"> = VLLM_WORKLOAD,
  demandReturn: DemandReturn | null = null,
  policy: Pick<VllmPolicy, "classes" | "unlentProtectedConcurrent" | "lending"> = VLLM_POLICY,
) {
  const ordered = [...samples].sort((a, b) => Number(a.offsetMs) - Number(b.offsetMs));
  const resume = Number.isFinite(Number(demandReturn?.benchmarkMarkedActiveAtMs))
    ? Number(demandReturn?.benchmarkMarkedActiveAtMs)
    : workload.interactiveResumeStartMs;
  const nominalFloor = policy.classes.interactive.globalProtectedConcurrent;
  const borrowWindow = ordered.filter(
    (sample) => sample.offsetMs >= workload.batchStartMs && sample.offsetMs < resume,
  );
  const afterReturn = ordered.filter((sample) => sample.offsetMs >= resume);
  const lent = borrowWindow.some(
    (sample) => Number(sample?.classes?.interactive?.limits?.protectedConcurrent) < nominalFloor,
  );
  const atReturn = afterReturn[0] ?? null;
  const restorationRequired = demandReturn?.restorationWasNeeded === true ||
    (atReturn !== null &&
      (Number(atReturn?.classes?.interactive?.limits?.protectedConcurrent ?? 0) < nominalFloor ||
        Number(atReturn?.classes?.batch?.inFlight ?? 0) >
          policy.classes.batch.globalProtectedConcurrent));
  const restored = afterReturn.find(
    (sample) => Number(sample?.classes?.interactive?.limits?.protectedConcurrent) >= nominalFloor,
  );
  const occupancy = afterReturn.find(
    (sample) => Number(sample?.classes?.batch?.inFlight ?? 0) <=
      policy.classes.batch.globalProtectedConcurrent,
  );
  const floorLatency = restorationRequired && restored
    ? Math.max(0, Number(restored.offsetMs) - resume)
    : null;
  const occupancyLatency = restorationRequired && occupancy
    ? Math.max(0, Number(occupancy.offsetMs) - resume)
    : null;
  const unlentBreaches = ordered.filter((sample) => {
    if (Number(sample?.pool?.maxConcurrent ?? 0) < 1) return false;
    return Number(sample?.classes?.interactive?.limits?.protectedConcurrent ?? 0) <
      policy.unlentProtectedConcurrent.interactive;
  }).length;
  return Object.freeze({
    lendingObserved: lent,
    demandReturnAtMs: resume,
    restorationRequired,
    floorRestored: !restorationRequired || restored !== undefined,
    floorRestorationLatencyMs: floorLatency,
    floorWithinSlo:
      !restorationRequired ||
      (floorLatency !== null && floorLatency <= policy.lending.restorationSloMs),
    occupancyRestored: !restorationRequired || occupancy !== undefined,
    occupancyRestorationLatencyMs: occupancyLatency,
    occupancyWithinSlo:
      !restorationRequired ||
      (occupancyLatency !== null && occupancyLatency <= policy.lending.restorationSloMs),
    nativeUnlentConcurrentBreaches: unlentBreaches,
  });
}

function delta(left: unknown, right: unknown): number | null {
  const a = observed(left);
  const b = observed(right);
  return a === null || b === null ? null : round(a - b);
}

export function compareVllmArms(arms: Readonly<Record<string, VllmArmResult | null | undefined>>) {
  const contentionGoodput = (id: string) => arms[id]?.classes?.interactive?.windows?.contention?.sloGoodputRps;
  const borrowGoodput = (id: string) => arms[id]?.classes?.batch?.windows?.borrow?.goodputRps;
  const ttft = (id: string) => arms[id]?.classes?.interactive?.windows?.contention?.ttftP95Ms;
  return Object.freeze({
    traceHash: arms[String(VLLM_ARM_IDS.find((id) => arms[id]))]?.trace?.hash ?? null,
    metricDefinitions: {
      batchBorrowGoodputRps: "Eventual successful completions of borrow-phase arrivals / borrow duration; not completion throughput within that window.",
      mofluxBatchBorrowDeltaVsStaticRps: "Paired difference in arrival-cohort goodput; historical gate name retained.",
      interactiveContentionTtftP95Ms: "Successful requests only; read alongside SLO goodput and rejections.",
    },
    batchBorrowWindowCompletionRps: Object.fromEntries(VLLM_ARM_IDS.map((id) =>
      [id, arms[id]?.batchBorrowAccounting?.completionWindow?.goodputRps ?? null])),
    interactiveContentionSloGoodputRps: Object.freeze(
      Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, observed(contentionGoodput(id))])),
    ),
    interactiveContentionTtftP95Ms: Object.freeze(
      Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, observed(ttft(id))])),
    ),
    // Compatibility name: eventual successful completions attributed to borrow-phase arrivals.
    batchBorrowGoodputRps: Object.freeze(
      Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, observed(borrowGoodput(id))])),
    ),
    priorityGoodputDeltaVsFcfsRps: delta(contentionGoodput("vllm-priority"), contentionGoodput("vllm-fcfs")),
    mofluxGoodputDeltaVsPriorityRps: delta(contentionGoodput("moflux"), contentionGoodput("vllm-priority")),
    mofluxBatchBorrowDeltaVsStaticRps: delta(borrowGoodput("moflux"), borrowGoodput("static")),
  });
}

export function median(values: readonly unknown[]): number | null {
  const ordered = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (ordered.length === 0) return null;
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? round((ordered[middle - 1] + ordered[middle]) / 2) : ordered[middle];
}

export function vllmSweepProof({ rows = [], armOrder = [], requiredSeeds = VLLM_PUBLICATION_SEED_COUNT }: {
  rows?: readonly VllmSeedRow[];
  /** The order the arms ran in on each seed. */
  armOrder?: readonly { order: readonly string[] }[];
  requiredSeeds?: number;
} = {}) {
  const validityGates = [
    gate("publicationSeedCount", rows.length >= requiredSeeds, rows.length, `>=${requiredSeeds}`, "publication claims require the preregistered seed count"),
    gate("counterbalancedOrder", armOrderIsCounterbalanced(armOrder), armOrder, "every arm in every position", "thermal and warm-state order must be balanced"),
    gate("allSeedsValid", rows.every((row) => row?.proof?.valid === true), rows.filter((row) => row?.proof?.valid === true).length, rows.length, "invalid seeds are not silently dropped"),
  ];
  const comparisons: NonNullable<VllmSeedRow["comparison"]>[] = rows.map((row) => row.comparison ?? {});
  const priorityDelta = median(comparisons.map((row) => row.priorityGoodputDeltaVsFcfsRps));
  const mofluxDelta = median(comparisons.map((row) => row.mofluxGoodputDeltaVsPriorityRps));
  const borrowDelta = median(comparisons.map((row) => row.mofluxBatchBorrowDeltaVsStaticRps));
  const recovery = rows.map((row) => row?.evidence?.moflux?.recovery)
    .filter((value): value is NonNullable<typeof value> => Boolean(value));
  const lendingSeeds = recovery.filter((value) => value.lendingObserved).length;
  const restorationSeeds = recovery.filter((value) => value.restorationRequired).length;
  const hypothesisGates = [
    gate("h1PriorityVsFcfs", priorityDelta !== null && priorityDelta >= VLLM_HYPOTHESIS_THRESHOLDS.priorityGoodputDeltaMinRps, priorityDelta, `>=${VLLM_HYPOTHESIS_THRESHOLDS.priorityGoodputDeltaMinRps} req/s`, "native priority should not reduce interactive contention-window SLO goodput"),
    gate("h2MofluxVsPriority", mofluxDelta !== null && mofluxDelta >= VLLM_HYPOTHESIS_THRESHOLDS.mofluxPriorityNonInferiorityRps, mofluxDelta, `>=${VLLM_HYPOTHESIS_THRESHOLDS.mofluxPriorityNonInferiorityRps} req/s`, "MoFlux interactive SLO goodput must be non-inferior to native priority within one request per window"),
    gate("h3BorrowVsStatic", borrowDelta !== null && borrowDelta >= VLLM_HYPOTHESIS_THRESHOLDS.batchBorrowGoodputDeltaMinRps, borrowDelta, `>=${VLLM_HYPOTHESIS_THRESHOLDS.batchBorrowGoodputDeltaMinRps} req/s`, "lending should improve eventual completion goodput for borrow-phase arrivals; this is not within-window throughput"),
    gate("h4LendingObserved", lendingSeeds >= Math.min(requiredSeeds, VLLM_HYPOTHESIS_THRESHOLDS.minimumSeedsWithLending), lendingSeeds, `>=${Math.min(requiredSeeds, VLLM_HYPOTHESIS_THRESHOLDS.minimumSeedsWithLending)} seeds`, "restoration cannot be tested unless capacity was first lent"),
    gate("h5GrantRestoration", restorationSeeds >= Math.min(requiredSeeds, VLLM_HYPOTHESIS_THRESHOLDS.minimumSeedsWithRestoration) && recovery.every((value) => value.floorWithinSlo && value.nativeUnlentConcurrentBreaches === 0), { restorationSeeds, recovery }, `>=${Math.min(requiredSeeds, VLLM_HYPOTHESIS_THRESHOLDS.minimumSeedsWithRestoration)} restoration-required seeds; all grant floors restored within 15s; zero reserve breaches`, "raw occupancy recovery is reported separately; this is an admission-grant claim, not GPU reclamation"),
  ];
  const valid = validityGates.every(({ passed }) => passed);
  const hypothesesPassed = hypothesisGates.every(({ passed }) => passed);
  return Object.freeze({
    status: valid ? (hypothesesPassed ? "pass" : "fail") : "inconclusive",
    valid,
    hypothesesPassed,
    passed: valid && hypothesesPassed,
    validityGates,
    hypothesisGates,
    medians: { priorityGoodputDeltaVsFcfsRps: priorityDelta, mofluxGoodputDeltaVsPriorityRps: mofluxDelta, mofluxBatchBorrowDeltaVsStaticRps: borrowDelta },
  });
}

/**
 * Preregistered manipulation check for an admission boundary above
 * `max_num_seqs` (demo/ADMISSION-BOUNDARY.md). The boundary question is
 * answered only if the MoFlux arm's sampled vLLM queue reaches two during the
 * contention phase in at least 60% of planned seeds: three of five, or the one
 * pilot seed. Published boundary-4 MoFlux arms never queued more than one.
 */
export const VLLM_ADMISSION_BOUNDARY_CHECK = Object.freeze({
  arm: "moflux",
  phase: "contention",
  minWaitingPeak: 2,
  minSeedShare: 0.6,
});

/**
 * Report the boundary manipulation check. It is not an H1-H5 proof gate: a
 * failure leaves the boundary question inconclusive while the proof is still
 * reported. Planned seeds with no row count as not meeting it. Returns null for
 * a policy that admits no more than vLLM can run.
 */
export function vllmAdmissionBoundaryCheck({ rows = [], seeds = [], policy = VLLM_POLICY }: {
  rows?: readonly (VllmSeedRow | null | undefined)[];
  /** The seeds the sweep planned. Left out, they are the seeds that have a row. */
  seeds?: readonly unknown[];
  policy?: Pick<VllmPolicy, "physical" | "classes">;
} = {}) {
  if (policy.physical.maxConcurrent <= VLLM_MAX_NUM_SEQS) return null;
  const { arm, phase, minWaitingPeak, minSeedShare } = VLLM_ADMISSION_BOUNDARY_CHECK;
  const planned = seeds.length > 0 ? seeds : rows.map((row) => row?.seed);
  const peak = (row: VllmSeedRow | null | undefined, id: string) => observed(row?.arms?.[id]?.vllm?.phases?.[phase]?.waiting?.max);
  const bySeed = planned.map((seed) => {
    const row = rows.find((candidate) => candidate?.seed === seed);
    const mofluxPeak = peak(row, arm);
    return Object.freeze({
      seed,
      mofluxWaitingPeak: mofluxPeak,
      staticWaitingPeak: peak(row, "static"),
      met: mofluxPeak !== null && mofluxPeak >= minWaitingPeak,
    });
  });
  const requiredSeeds = Math.ceil(planned.length * minSeedShare);
  const seedsMeeting = bySeed.filter(({ met }) => met).length;
  return Object.freeze({
    admissionConcurrent: policy.physical.maxConcurrent,
    maxNumSeqs: VLLM_MAX_NUM_SEQS,
    partition: partitionLabel(policy),
    metric: `arms.${arm}.vllm.phases.${phase}.waiting.max`,
    threshold: `>=${minWaitingPeak}`,
    requiredSeeds,
    seedsMeeting,
    passed: planned.length > 0 && seedsMeeting >= requiredSeeds,
    bySeed,
    note: "Preregistered in demo/ADMISSION-BOUNDARY.md. A failure means vLLM's scheduler did not take " +
      "part and the boundary question is inconclusive; it does not change the H1-H5 proof. " +
      "The static arm's queue is reported, not gated.",
  });
}
