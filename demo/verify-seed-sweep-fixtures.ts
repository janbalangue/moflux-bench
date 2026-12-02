/**
 * The arm that demo/verify-seed-sweep.ts builds its sweeps from, and the
 * shapes of what its checks add to that arm.
 *
 * An arm here is one arm's summary as the presenter saves it: what a sweep
 * reads, beside settings a sweep does not read. The adaptive evidence is typed
 * with every part present, so that a check can change or damage any of it.
 */
import type {
  SavedCapacity,
  SavedGroupMember,
  SavedHandoff,
  SavedLending,
  SavedPool,
  SweepArmSummary,
  SweepClassSummary,
  SweepRecord,
} from "../types/sweep.ts";

/** One request class of a fixture arm: what a sweep reads, with the p99 the presenter also saves. */
type FixtureClass = SweepClassSummary & { latencyMs: { p99: number }; ttftMs: { p99: number } };

/** A pool with the settings the presenter saves beside its resolved capacity. */
type FixturePool = SavedPool & {
  maxConcurrent: number;
  tokenBudget: number;
  agentCount: number;
  tokenFundedConcurrency?: number;
  strandedConcurrency?: number;
};

/** A fixture arm's capacity block. Its pools are always listed. */
interface FixtureCapacity extends SavedCapacity {
  pools: FixturePool[];
}

/** One arm's summary as these checks build it. */
export interface Arm extends SweepArmSummary {
  seed: number;
  generatorSaturated: number;
  classes: { interactive: FixtureClass; batch: FixtureClass };
  capacity: FixtureCapacity;
}

/** One seed of the fixture sweep: both arms ran. */
export type SeedRecord = SweepRecord & { baseline: Arm; moflux: Arm };

/** The demand policy a capacity group runs under. */
interface DemandPolicy {
  enabled: boolean;
  reportStaleAfterMs: number;
  idleAfterMs: number;
  maxStarvationMs: number;
}

/** An adaptive arm's capacity block: the capacity group that lends, and the demand policy it follows. */
export interface AdaptiveCapacity extends FixtureCapacity {
  capacityGroup: {
    name: string;
    globalMaxConcurrent: number;
    globalTokenBudget: number;
    safetyReservePercent: number;
    demandPolicy: DemandPolicy;
    members: (SavedGroupMember & { priority: number })[];
  };
  demandPolicy: DemandPolicy;
}

/** An adaptive arm's lending evidence, with the handoff's provenance and applied capacity. */
export interface FixtureLending {
  idleWindow: NonNullable<SavedLending["idleWindow"]>;
  floorReassertion: NonNullable<SavedLending["floorReassertion"]>;
  controlPlane: NonNullable<SavedLending["controlPlane"]> & {
    handoff: SavedHandoff & {
      exactAdmissionProvenance: NonNullable<SavedHandoff["exactAdmissionProvenance"]>;
      appliedCapacity: NonNullable<SavedHandoff["appliedCapacity"]>;
    };
  };
}

/** One arm of seed `seed`. Its interactive class varies with the arguments, and its batch class does not. */
export function summary(seed: number, successRate: number, success: number, p50: number, p95: number, upstream429s: number, refunded: number): Arm {
  return {
    seed,
    config: { durationMs: 10000 },
    generatorSaturated: 0,
    classes: {
      interactive: {
        successRate,
        success,
        retryAmplification: 1.2,
        localReject: 2,
        upstreamReject: upstream429s,
        latencyMs: { p50, p95, p99: p95 },
        ttftMs: { p50: 100, p95: 200, p99: 200 },
      },
      batch: {
        successRate: 0.5,
        success: 5,
        retryAmplification: 1.5,
        localReject: 3,
        upstreamReject: 0,
        latencyMs: { p50: 1000, p95: 2000, p99: 2000 },
        ttftMs: { p50: 300, p95: 400, p99: 400 },
      },
    },
    simCounters: { peakActive: 32 },
    scenario: {
      id: `scenario-${seed}`,
      workload: { durationMs: 10000, seed, interactiveRps: 6 },
      provider: { api: "anthropic", envelope: 32, seed, sigma: 0.25 },
    },
    capacity: {
      policy: "interactive-first-static",
      batchFloorPercent: null,
      batchConcurrencySlots: 1,
      interactiveConcurrencySlots: 31,
      batchConcurrencyPercent: 3.125,
      batchTokenPercent: 25,
      envelope: 32,
      tokenBudget: 40000,
      pools: [
        { name: "sim-interactive", maxConcurrent: 31, tokenBudget: 30000, agentCount: 4, tokenFundedConcurrency: 31, strandedConcurrency: 0 },
        { name: "sim-batch", maxConcurrent: 1, tokenBudget: 10000, agentCount: 1, tokenFundedConcurrency: 1, strandedConcurrency: 0 },
      ],
    },
    tokenAccounting: {
      totalReserved: 1000,
      totalConsumed: 1000 - refunded,
      totalRefunded: refunded,
      totalOverrun: 0,
      grossRecoveryRate: refunded / 1000,
      netRecovered: refunded,
      netRecoveryRate: refunded / 1000,
      progressiveReports: 8,
      progressiveUpdates: 4,
      progressiveCoalesced: 4,
      progressiveEarlyReleasedTokens: refunded / 2,
      progressiveEarlyReleaseRate: 0.5,
      progressiveConfiguration: {
        enabled: true,
        updateStepTokens: 256,
        outputSafetyMarginTokens: 256,
      },
    },
  };
}
