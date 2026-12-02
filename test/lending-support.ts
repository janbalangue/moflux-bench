/** Shared builders for the lending unit tests: a capacity group's events around one restoration handoff, and Tyr's samples of it. */
import type { AppliedCapacity } from "../demo/handoff-evidence-lib.ts";
import type { ControllerLendingInput } from "../demo/lending-evidence-lib.ts";
import type { ControllerEvent, DemandRecord, HandoffGrant } from "../types/grant-lineage.ts";

/** When the load generator started. */
export const START = Date.parse("2026-08-01T20:00:00.000Z");
/** The ISO time `ms` into the run. */
export const T = (ms: number): string => new Date(START + ms).toISOString();

/** An event of the `sim-workloads` capacity group itself. */
export function groupEvent(id: number, type: string, atMs: number, payload: NonNullable<ControllerEvent["payload"]> = {}): ControllerEvent {
  return { id, type: `capacity_group.${type}`, entityType: "capacity_group", entityId: "sim-workloads", createdAt: T(atMs), payload };
}

/** Tyr's acknowledgment that it applied a handoff's grant. The event is about the grant, and names its group in the payload. */
export function ack(id: number, grantId: string, atMs: number, handoffId = "restore-1"): ControllerEvent {
  return { id, type: "capacity_group.handoff_grant_applied", entityType: "grant", entityId: grantId, createdAt: T(atMs), payload: { handoffId, capacityGroup: "sim-workloads" } };
}

export function grant(grantId: string, pool: string, role: string, fromGrantId: string, maxConcurrent: number, budget: number): HandoffGrant {
  return { grantId, instanceId: "tyr-r4", pool, role, fromGrantId, limits: { maxConcurrent, tokenBudget: { budget } } };
}

/** A rebalance's members: the two pools with what each was allocated. */
export const allocated = (interactive: [number, number], batch: [number, number]) => [
  { pool: "sim-interactive", allocated: { maxConcurrent: interactive[0], tokenBudget: interactive[1] } },
  { pool: "sim-batch", allocated: { maxConcurrent: batch[0], tokenBudget: batch[1] } },
];

/** A lending event's payload: interactive lends, batch borrows. */
export const loan = (released: [number, number], borrowed: [number, number], lender: { demandState?: string; reason?: string } = {}) => ({
  lenders: [{ pool: "sim-interactive", ...lender, released: { maxConcurrent: released[0], tokenBudget: released[1] } }],
  borrowers: [{ pool: "sim-batch", borrowed: { maxConcurrent: borrowed[0], tokenBudget: borrowed[1] } }],
});

/** A sample of one replica's interactive pool. */
export const occupancy = (atMs: number, inFlight: number, inFlightTokens: number, grantId = "interactive-drain") => ({
  observedAt: T(atMs), replicas: [{ port: 8104, interactive: { inFlight, inFlightTokens, grants: [{ grantId }] } }],
});

export interface RestorationRun extends ControllerLendingInput {
  events: ControllerEvent[];
  grants: HandoffGrant[];
  demand: DemandRecord[];
  appliedCapacity: AppliedCapacity;
}

/**
 * A run in which batch demand returns at 27.0s: the controller prepares handoff
 * `restore-1` at 27.2s, Tyr acknowledges the interactive drain at 27.45s (and
 * again at 27.75s), the handoff commits at 27.9s, and the first batch request
 * is admitted under the successor grant at 27.93s. A second handoff is prepared
 * after the workload, and must not be taken for the restoration.
 */
export function restorationRun(): RestorationRun {
  return {
    events: [
      groupEvent(20, "lending_observed", 5_000),
      groupEvent(21, "lending_observed", 26_900, loan([4, 10_000], [1, 10_000])),
      groupEvent(30, "handoff_prepared", 27_200, { handoffId: "restore-1", grants: [
        grant("interactive-drain", "sim-interactive", "drain", "interactive-source", 7, 6_000),
        grant("batch-expand", "sim-batch", "staged", "batch-source", 4, 40_000),
      ] }),
      groupEvent(31, "floor_restore_pending", 27_201, { handoffId: "restore-1", floorRestorationDeadline: T(27_700) }),
      ack(32, "interactive-drain", 27_450),
      ack(33, "interactive-drain", 27_750),
      groupEvent(34, "handoff_committed", 27_900, { handoffId: "restore-1", grants: [] }),
      groupEvent(35, "handoff_prepared", 40_000, { handoffId: "post-workload-restore", grants: [
        grant("late-interactive-drain", "sim-interactive", "drain", "late-interactive-source", 7, 6_000),
        grant("late-batch-expand", "sim-batch", "staged", "late-batch-source", 4, 40_000),
      ] }),
      groupEvent(36, "floor_restore_pending", 40_001, { handoffId: "post-workload-restore", floorRestorationDeadline: T(45_000) }),
    ],
    grants: [
      { grantId: "interactive-source", pool: "sim-interactive", expiresAt: T(27_700), lifecycle: "expired" },
      { grantId: "batch-source", pool: "sim-batch", expiresAt: T(27_700), lifecycle: "expired" },
      { grantId: "interactive-drain", pool: "sim-interactive", expiresAt: T(87_200), lifecycle: "active" },
      { grantId: "batch-expand", pool: "sim-batch", expiresAt: T(87_200), lifecycle: "active", instanceId: "tyr-r4", controllerEpoch: 4, revision: 7, issuedAt: T(27_200),
        limits: { maxConcurrent: 4, tokenBudget: { budget: 40_000 } } },
      { grantId: "late-interactive-source", pool: "sim-interactive", expiresAt: T(100_000), lifecycle: "active" },
      { grantId: "late-batch-source", pool: "sim-batch", expiresAt: T(100_000), lifecycle: "active" },
      { grantId: "elsewhere", pool: "another-pool", expiresAt: T(100_000), lifecycle: "active" },
    ],
    demand: [
      { pool: "sim-batch", instanceId: "tyr-r4", receivedAt: T(20_000), stateSince: T(1_000), hasDemand: false, inFlight: 0, pending: 0 },
      { pool: "sim-batch", instanceId: "tyr-r4", receivedAt: T(28_000), stateSince: T(27_000), hasDemand: true, inFlight: 1, pending: 2 },
      { pool: "sim-interactive", instanceId: "tyr-r1", receivedAt: T(28_000), stateSince: T(500), hasDemand: true, inFlight: 7, recentAdmissions: 40 },
    ],
    finalRebalance: { demandAware: true, members: allocated([28, 24_000], [4, 40_000]) },
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40_000,
    loadgenStartedAtEpochMs: START,
    batchFirstAttemptAtMs: 27_920,
    batchFirstResponseHeadersAtMs: 28_200,
    providerCounters: { firstRequestReceivedAtEpochMsByModel: { "sim-model-batch": START + 28_010, "sim-model-interactive": START + 40 } },
    appliedCapacity: {
      noAppliedOverallocation: true,
      observedRestoredPartition: true,
      restorationObservation: { firstObservedAt: T(28_050) },
      timeline: [occupancy(27_460, 8, 6_500), occupancy(27_960, 7, 5_900)],
      admissionProvenance: { batch: {
        source: "tyr.stats.tyr.admissionProvenance", complete: true, reason: null, events: [],
        firstEventsByReplica: [{ admittedAt: T(27_930), admissionId: "batch-admission-1", pool: "sim-batch", grant: { grantId: "batch-expand" }, port: 8104 }],
      } },
      admissionObservation: { sampleIntervalMs: 500, previousPollStartedAt: T(27_950), firstObservedAt: T(28_050), admittedCountAtFirstObservation: 1 },
    },
  };
}
