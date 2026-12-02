/** Shared builders for the seed-sweep unit tests: arms, the adaptive evidence a MoFlux arm carries, and a sweep's records. */
import type {
  SavedCapacity,
  SavedHandoff,
  SavedHeadroomPolicy,
  SavedLending,
  SweepArmSummary,
  SweepClassSummary,
  SweepRecord,
  SweepScenario,
} from "../types/sweep.ts";

export function classSummary(overrides: Partial<SweepClassSummary> = {}): SweepClassSummary {
  return {
    successRate: 0.9, retryAmplification: 1.2, localReject: 2, upstreamReject: 0,
    latencyMs: { p50: 800, p95: 1200 }, ttftMs: { p50: 100, p95: 200 }, ...overrides,
  };
}

/** The scenario every arm of a seed records. Only the two seeds differ between seeds. */
export function scenario(seed: number, traceHash = `trace-${seed}`): SweepScenario {
  return {
    id: `scenario-${seed}`,
    workload: { durationMs: 10_000, seed, interactiveRps: 6 },
    provider: { api: "anthropic", envelope: 32, seed, sigma: 0.25 },
    trace: { hash: traceHash },
  };
}

/** A static 31/1 policy: what an arm that is not adaptive records. */
export const staticCapacity: SavedCapacity = {
  policy: "interactive-first-static", batchFloorPercent: null, batchConcurrencySlots: 1, interactiveConcurrencySlots: 31,
  batchConcurrencyPercent: 3.125, batchTokenPercent: 25, envelope: 32, tokenBudget: 40_000,
  pools: [{ name: "sim-interactive" }, { name: "sim-batch" }],
};

export interface ArmOptions {
  successRate?: number;
  success?: number;
  p50?: number;
  p95?: number;
  upstream429s?: number;
  /** Tokens the arm's accounting refunded, of 1,000 reserved. */
  refunded?: number;
}

/** One arm of seed `seed`. Its interactive class varies with the options, and its batch class does not. */
export function armSummary(seed: number, { successRate = 0.8, success = 8, p50 = 800, p95 = 1200, upstream429s = 0, refunded = 200 }: ArmOptions = {}): SweepArmSummary {
  return {
    config: { durationMs: 10_000 },
    classes: {
      interactive: classSummary({ successRate, success, upstreamReject: upstream429s, latencyMs: { p50, p95 } }),
      batch: classSummary({ successRate: 0.5, success: 5, retryAmplification: 1.5, localReject: 3, latencyMs: { p50: 1000, p95: 2000 }, ttftMs: { p50: 300, p95: 400 } }),
    },
    simCounters: { peakActive: 32 },
    scenario: scenario(seed),
    capacity: staticCapacity,
    tokenAccounting: {
      totalReserved: 1000, totalConsumed: 1000 - refunded, totalRefunded: refunded, grossRecoveryRate: refunded / 1000,
      progressiveEarlyReleaseRate: 0.5, progressiveConfiguration: { enabled: true, updateStepTokens: 256, outputSafetyMarginTokens: 256 },
    },
  };
}

/** The headroom policy of the `adaptive-headroom-28-4` profile. */
export const HEADROOM_28_4: SavedHeadroomPolicy = {
  minConcurrentHeadroom: 4, minTokenHeadroom: 4000, demandingSustainMs: 3000, maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000,
};

/** The capacity block of an arm that ran the adaptive 28/4 policy, or a headroom profile when a headroom policy is given. */
export function adaptiveCapacity({ profile, headroomLending, ...overrides }: SavedCapacity & { headroomLending?: SavedHeadroomPolicy } = {}): SavedCapacity {
  const headroomAware = headroomLending !== undefined;
  return {
    profile: profile ?? (headroomAware ? "adaptive-headroom-28-4" : "adaptive-28-4"),
    policy: headroomAware ? "interactive-first-headroom-aware" : "interactive-first-demand-aware",
    batchFloorPercent: null, batchConcurrencySlots: 4, interactiveConcurrencySlots: 28, batchConcurrencyPercent: 12.5, batchTokenPercent: 62.5,
    envelope: 32, tokenBudget: 64_000,
    capacityGroup: { members: [
      { pool: "sim-interactive", guaranteedMaxConcurrent: 28, guaranteedTokenBudget: 24_000, ...(headroomAware ? { headroomLending } : {}) },
      { pool: "sim-batch", guaranteedMaxConcurrent: 4, guaranteedTokenBudget: 40_000 },
    ] },
    demandPolicy: { enabled: true },
    pools: [
      { name: "sim-interactive", guaranteedMaxConcurrent: 28, guaranteedTokenBudget: 24_000, ceilingMaxConcurrent: 32, ceilingTokenBudget: 64_000 },
      { name: "sim-batch", guaranteedMaxConcurrent: 4, guaranteedTokenBudget: 40_000, ceilingMaxConcurrent: 32, ceilingTokenBudget: 64_000, reservation: { requiredLocalGrant: 5000 } },
    ],
    ...overrides,
  };
}

/** A handoff that restored the batch floor safely, and proved the first batch admission ran under the successor grant. */
export function safeHandoff(overrides: SavedHandoff = {}): SavedHandoff {
  return {
    observed: true, committedAt: "2026-08-08T20:00:27.900Z",
    firstBatchAdmissionWindow: { notBeforeAt: "2026-08-08T20:00:27.950Z", notAfterAt: "2026-08-08T20:00:28.050Z", widthMs: 100 },
    fallbackDeadline: "2026-08-08T20:01:27.200Z", safetyDeadline: "2026-08-08T20:01:27.200Z", safetyDeadlineSource: "prepared_successor_grants",
    predecessorLeaseDeadline: "2026-08-08T20:00:27.700Z", successorGrantDeadline: "2026-08-08T20:01:27.200Z",
    everyDrainApplied: true, aborted: false, abortReason: null, safeEventOrder: true, commitBeforeBatchAdmission: true,
    admissionOrderingStatus: "proven_after_commit_by_successor_grant", admissionOrderingProofSource: "tyr.stats.tyr.admissionProvenance",
    exactAdmissionProvenance: { complete: true, droppedDelta: 0, captureFailuresDelta: 0 },
    committedBeforeSafetyDeadline: true, committedBeforeLeaseExpiry: false,
    handoffDurationMs: 450, demandToDrainStartMs: 100, drainStartToAcknowledgedMs: 150, acknowledgedToCommitMs: 200,
    commitToFirstBatchAdmissionMinMs: 50, commitToFirstBatchAdmissionMaxMs: 150, demandToFirstBatchAdmissionMinMs: 500, demandToFirstBatchAdmissionMaxMs: 600,
    commitToFirstBatchResponseHeadersMs: 250, demandToFirstBatchResponseHeadersMs: 700,
    leaseTimeAvoidedMs: 0, predecessorLeaseLeadMs: -200, safetyTimeRemainingMs: 59_300,
    appliedCapacity: { noAppliedOverallocation: true },
    ...overrides,
  };
}

/** Lending evidence around a handoff: the floor was lent while batch was idle, and restored. */
export function adaptiveLending(handoff: SavedHandoff = safeHandoff(), controlPlane: NonNullable<SavedLending["controlPlane"]> = {}): SavedLending {
  return {
    idleWindow: { borrowed: true, borrowedSlots: 4 },
    floorReassertion: { admissionGapMinMs: 50, admissionGapMaxMs: 150, responseHeadersGapMs: 750 },
    controlPlane: { lendingObserved: true, floorRestored: true, controllerFloorRestored: true, dataPlaneFloorRestored: true, restorationDurationMs: 500, handoff, ...controlPlane },
  };
}

export interface AdaptiveArmOptions {
  capacity?: SavedCapacity;
  lending?: SavedLending;
  interactiveSuccessRate?: number;
  interactiveP95?: number;
  /** Batch completions. The protected floor asks for four. */
  batchSuccess?: number;
  interactive429s?: number;
  batch429s?: number;
}

/** A MoFlux arm that ran the adaptive policy. With no options it passes the adaptive proof. */
export function adaptiveArm(seed: number, {
  capacity = adaptiveCapacity(), lending = adaptiveLending(), interactiveSuccessRate = 0.95, interactiveP95 = 1200, batchSuccess = 4, interactive429s = 0, batch429s = 0,
}: AdaptiveArmOptions = {}): SweepArmSummary {
  const arm = armSummary(seed, { successRate: interactiveSuccessRate, p95: interactiveP95, upstream429s: interactive429s });
  return {
    ...arm,
    capacity,
    lending,
    classes: { interactive: arm.classes.interactive, batch: { ...arm.classes.batch, successRate: 0.12, success: batchSuccess, upstreamReject: batch429s } },
  };
}

/** One record per seed, each with only a MoFlux arm. */
export function mofluxRecords(seeds: readonly number[], arm: (seed: number) => SweepArmSummary = (seed) => adaptiveArm(seed)): SweepRecord[] {
  return seeds.map((seed) => ({ seed, moflux: arm(seed), scenario: scenario(seed), arms: { moflux: `results/moflux-seed-${seed}.json` } }));
}
