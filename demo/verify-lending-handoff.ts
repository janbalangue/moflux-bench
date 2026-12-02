/**
 * Part of demo/verify-lending.ts: what Latchflo's events prove of lending, of
 * the floor's restoration and of the handoff that restored it.
 *
 * Each fixture is a controller history whose answer is known in advance. The
 * script passes in its `check`, which prints the verdict and remembers a
 * failure.
 */
import { summarizeControllerLending } from "./lending-evidence-lib.ts";
import type { Check } from "../types/check.ts";

/** Controller events prove lending, the floor's restoration, and the handoff that restored it. */
export function checkControllerHandoff(check: Check): void {
  const events = [
    {
      id: 10,
      type: "capacity_group.lending_observed",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:05.000Z",
      payload: {
        lenders: [{ pool: "sim-batch", released: { maxConcurrent: 4, tokenBudget: 40_000 } }],
        borrowers: [{ pool: "sim-interactive", borrowed: { maxConcurrent: 4, tokenBudget: 40_000 } }],
      },
    },
    {
      id: 11,
      type: "capacity_group.floor_restore_pending",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:27.000Z",
      payload: {
        pools: ["sim-batch"],
        floorRestorationDeadline: "2026-08-01T20:00:32.000Z",
      },
    },
    {
      id: 12,
      type: "capacity_group.rebalanced",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:31.000Z",
      payload: {
        members: [
          { pool: "sim-interactive", allocated: { maxConcurrent: 28, tokenBudget: 24_000 } },
          { pool: "sim-batch", allocated: { maxConcurrent: 4, tokenBudget: 40_000 } },
        ],
      },
    },
  ];
  const proof = summarizeControllerLending({
    events,
    demand: [],
    finalRebalance: {
      demandAware: true,
      members: [
        { pool: "sim-interactive", allocated: { maxConcurrent: 28, tokenBudget: 24_000 } },
        { pool: "sim-batch", allocated: { maxConcurrent: 4, tokenBudget: 40_000 } },
      ],
    },
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40_000,
  });
  check("controller evidence records lending", proof.lendingObserved === true);
  check("controller evidence records a pending floor restore", proof.floorRestorePendingObserved === true);
  check("controller evidence proves the floor was restored", proof.floorRestored === true);
  check("controller evidence measures restoration duration", proof.restorationDurationMs === 4000);

  const handoffEvents = [
    {
      id: 20,
      type: "capacity_group.lending_observed",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:05.000Z",
      payload: {},
    },
    {
      id: 21,
      type: "capacity_group.lending_observed",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:26.900Z",
      payload: {
        lenders: [{ pool: "sim-interactive", released: { maxConcurrent: 4, tokenBudget: 10000 } }],
        borrowers: [{ pool: "sim-batch", borrowed: { maxConcurrent: 1, tokenBudget: 10000 } }],
      },
    },
    {
      id: 30,
      type: "capacity_group.handoff_prepared",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:27.200Z",
      payload: {
        handoffId: "restore-1",
        grants: [
          {
            grantId: "interactive-drain",
            instanceId: "tyr-r4",
            pool: "sim-interactive",
            role: "drain",
            fromGrantId: "interactive-source",
            limits: { maxConcurrent: 7, tokenBudget: { budget: 6000 } },
          },
          {
            grantId: "batch-expand",
            instanceId: "tyr-r4",
            pool: "sim-batch",
            role: "staged",
            fromGrantId: "batch-source",
            limits: { maxConcurrent: 4, tokenBudget: { budget: 40000 } },
          },
        ],
      },
    },
    {
      id: 31,
      type: "capacity_group.floor_restore_pending",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:27.201Z",
      payload: {
        handoffId: "restore-1",
        pools: ["sim-batch"],
        floorRestorationDeadline: "2026-08-01T20:00:27.700Z",
      },
    },
    {
      id: 32,
      type: "capacity_group.handoff_grant_applied",
      entityType: "grant",
      entityId: "interactive-drain",
      createdAt: "2026-08-01T20:00:27.450Z",
      payload: { handoffId: "restore-1", capacityGroup: "sim-workloads" },
    },
    {
      id: 33,
      type: "capacity_group.handoff_grant_applied",
      entityType: "grant",
      entityId: "interactive-drain",
      createdAt: "2026-08-01T20:00:27.750Z",
      payload: { handoffId: "restore-1", capacityGroup: "sim-workloads" },
    },
    {
      id: 34,
      type: "capacity_group.handoff_committed",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:27.900Z",
      payload: { handoffId: "restore-1", grants: [] },
    },
    {
      id: 35,
      type: "capacity_group.handoff_prepared",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:40.000Z",
      payload: {
        handoffId: "post-workload-restore",
        grants: [
          {
            grantId: "late-interactive-drain",
            instanceId: "tyr-r4",
            pool: "sim-interactive",
            role: "drain",
            fromGrantId: "late-interactive-source",
            limits: { maxConcurrent: 7, tokenBudget: { budget: 6000 } },
          },
          {
            grantId: "late-batch-expand",
            instanceId: "tyr-r4",
            pool: "sim-batch",
            role: "staged",
            fromGrantId: "late-batch-source",
            limits: { maxConcurrent: 4, tokenBudget: { budget: 40000 } },
          },
        ],
      },
    },
    {
      id: 36,
      type: "capacity_group.floor_restore_pending",
      entityType: "capacity_group",
      entityId: "sim-workloads",
      createdAt: "2026-08-01T20:00:40.001Z",
      payload: {
        handoffId: "post-workload-restore",
        pools: ["sim-batch"],
        floorRestorationDeadline: "2026-08-01T20:00:45.000Z",
      },
    },
  ];
  // Named before it is passed: it carries what the sampler saves beside the fields the summary reads.
  const handoffRun = {
    events: handoffEvents,
    grants: [
      { grantId: "interactive-source", expiresAt: "2026-08-01T20:00:27.700Z", lifecycle: "expired" },
      { grantId: "batch-source", expiresAt: "2026-08-01T20:00:27.700Z", lifecycle: "expired" },
      { grantId: "interactive-drain", expiresAt: "2026-08-01T20:01:27.200Z", lifecycle: "active" },
      { grantId: "batch-expand", expiresAt: "2026-08-01T20:01:27.200Z", lifecycle: "active" },
      { grantId: "late-interactive-source", expiresAt: "2026-08-01T20:01:40.000Z", lifecycle: "active" },
      { grantId: "late-batch-source", expiresAt: "2026-08-01T20:01:40.000Z", lifecycle: "active" },
      { grantId: "late-interactive-drain", expiresAt: "2026-08-01T20:02:40.000Z", lifecycle: "active" },
      { grantId: "late-batch-expand", expiresAt: "2026-08-01T20:02:40.000Z", lifecycle: "active" },
    ],
    demand: [{
      pool: "sim-batch",
      instanceId: "tyr-r4",
      receivedAt: "2026-08-01T20:00:28.000Z",
      stateSince: "2026-08-01T20:00:27.000Z",
      hasDemand: true,
      inFlight: 1,
      pending: 2,
    }],
    finalRebalance: {
      demandAware: true,
      members: [
        { pool: "sim-interactive", allocated: { maxConcurrent: 28, tokenBudget: 24000 } },
        { pool: "sim-batch", allocated: { maxConcurrent: 4, tokenBudget: 40000 } },
      ],
    },
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40000,
    loadgenStartedAtEpochMs: Date.parse("2026-08-01T20:00:00.000Z"),
    batchFirstAttemptAtMs: 27920,
    batchFirstResponseHeadersAtMs: 28200,
    providerCounters: {
      firstRequestReceivedAtEpochMsByModel: {
        "sim-model-batch": Date.parse("2026-08-01T20:00:28.010Z"),
      },
    },
    appliedCapacity: {
      noAppliedOverallocation: true,
      observedLentPartition: true,
      observedRestoredPartition: true,
      restorationObservation: {
        source: "tyr.stats.applied_limits",
        sampleIntervalMs: 500,
        firstObservedAt: "2026-08-01T20:00:28.050Z",
      },
      timeline: [
        {
          observedAt: "2026-08-01T20:00:27.460Z",
          replicas: [{
            port: 8104,
            interactive: {
              inFlight: 8,
              inFlightTokens: 6500,
              grants: [{ grantId: "interactive-drain" }],
            },
          }],
        },
        {
          observedAt: "2026-08-01T20:00:27.960Z",
          replicas: [{
            port: 8104,
            interactive: {
              inFlight: 7,
              inFlightTokens: 5900,
              grants: [{ grantId: "interactive-drain" }],
            },
          }],
        },
      ],
      admissionProvenance: {
        batch: {
          source: "tyr.stats.tyr.admissionProvenance",
          schema: "tyr.admission-provenance.v1",
          pool: "batch",
          complete: true,
          reason: null,
          droppedDelta: 0,
          captureFailuresDelta: 0,
          firstEventsByReplica: [{
            schema: "tyr.admission-provenance.v1",
            sequence: 1,
            admittedAt: "2026-08-01T20:00:27.930Z",
            admissionId: "batch-admission-1",
            pool: "sim-batch",
            priority: "normal",
            limitRevision: 7,
            reservedTokens: 9942,
            limits: {
              revision: 7,
              maxConcurrent: 4,
              maxQueue: 0,
              tokenBudget: { budget: 40000, highPriorityReserve: 0 },
            },
            grant: {
              source: "latchflo",
              grantId: "batch-expand",
              controllerEpoch: 4,
              revision: 7,
              expiresAt: "2026-08-01T20:01:27.200Z",
            },
            port: 8104,
          }],
          events: [],
          replicas: [],
        },
      },
      admissionObservation: {
        source: "tyr.stats.llm.admitted",
        sampleIntervalMs: 500,
        previousPollStartedAt: "2026-08-01T20:00:27.950Z",
        previousObservedAt: "2026-08-01T20:00:27.960Z",
        firstObservedAt: "2026-08-01T20:00:28.050Z",
        admittedCountAtFirstObservation: 1,
      },
    },
  };
  const handoffProof = summarizeControllerLending(handoffRun);
  check("0.12.4 handoff is identified as the floor-restoration handoff", handoffProof.handoff.observed === true);
  check("post-restoration handoff is not retroactively selected for earlier batch admissions", handoffProof.handoff.handoffId === "restore-1");
  check("every drain grant was acknowledged before commit", handoffProof.handoff.safeEventOrder === true);
  check("capacity acknowledgement uses the first unique ACK barrier", handoffProof.handoff.capacityAcknowledgedAt === "2026-08-01T20:00:27.450Z");
  check("duplicate drain ACKs remain diagnostic only", handoffProof.handoff.duplicateDrainAckEvents === 1);
  check("last duplicate drain ACK is preserved separately", handoffProof.handoff.lastDrainAckAt === "2026-08-01T20:00:27.750Z");
  check("data-plane restoration time comes from the first restored Tyr sample", handoffProof.floorRestoredAt === "2026-08-01T20:00:28.050Z");
  check("per-drain readiness records the first locally safe sample", handoffProof.handoff.drainReadiness[0]?.firstObservedOccupancyReadyAt === "2026-08-01T20:00:27.960Z");
  check("handoff commit precedes the bounded first batch admission", handoffProof.handoff.commitBeforeBatchAdmission === true);
  check("admission ordering is explicitly proven from the successor grant", handoffProof.handoff.admissionOrderingStatus === "proven_after_commit_by_successor_grant");
  check("exact Tyr provenance is the ordering proof source", handoffProof.handoff.admissionOrderingProofSource === "tyr.stats.tyr.admissionProvenance");
  check("headroom direction is identified separately from idle batch lending", handoffProof.headroomLendingObserved === true);
  check("first admission window is bounded to 60ms", handoffProof.handoff.firstBatchAdmissionWindow.widthMs === 60);
  check("commit-to-admission upper bound excludes provider prefill", handoffProof.handoff.commitToFirstBatchAdmissionMaxMs === 110);
  check("handoff may commit after predecessor expiry", handoffProof.handoff.committedBeforeLeaseExpiry === false);
  check("successor authority is the post-ACK safety deadline", handoffProof.handoff.safetyDeadlineSource === "prepared_successor_grants");
  check("handoff commits before successor expiry", handoffProof.handoff.committedBeforeSafetyDeadline === true);
  check("legacy lease-time-avoided remains zero after predecessor expiry", handoffProof.handoff.leaseTimeAvoidedMs === 0);
  check("old-lease lead is signed and shows a 200ms post-expiry commit", handoffProof.handoff.predecessorLeaseLeadMs === -200);
  check("successor safety retains 59.3s at commit", handoffProof.handoff.safetyTimeRemainingMs === 59300);
  check("demand-to-admission upper bound excludes provider prefill", handoffProof.handoff.demandToFirstBatchAdmissionMaxMs === 1010);
  check("response-header timing remains separately visible", handoffProof.handoff.demandToFirstBatchResponseHeadersMs === 1200);
  check("data-plane applied-capacity proof is preserved", handoffProof.handoff.appliedCapacity?.noAppliedOverallocation === true);

  const staleDemandTiming = summarizeControllerLending({
    events: handoffEvents.filter((event) => event?.payload?.handoffId !== "post-workload-restore"),
    grants: [
      { grantId: "interactive-source", expiresAt: "2026-08-01T20:00:27.700Z" },
      { grantId: "batch-source", expiresAt: "2026-08-01T20:00:27.700Z" },
      { grantId: "interactive-drain", expiresAt: "2026-08-01T20:01:27.200Z" },
      { grantId: "batch-expand", expiresAt: "2026-08-01T20:01:27.200Z" },
    ],
    demand: [{
      pool: "sim-batch",
      instanceId: "tyr-r4",
      receivedAt: "2026-08-01T20:00:40.000Z",
      stateSince: "2026-08-01T20:00:39.000Z",
      hasDemand: true,
    }],
    finalRebalance: { demandAware: true, members: [] },
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40000,
  });
  check("a later current-state demand snapshot is not treated as historical handoff demand", staleDemandTiming.handoff.demandDetectedAt === null);
  check("impossible demand-to-drain timing is null rather than clamped to zero", staleDemandTiming.handoff.demandToDrainStartMs === null);

  const occupancyOnly = summarizeControllerLending({
    events: [],
    demand: [],
    finalRebalance: null,
    batchGuaranteedMaxConcurrent: 4,
    batchGuaranteedTokenBudget: 40_000,
  });
  check("occupancy without a Latchflo event is not controller proof", occupancyOnly.lendingObserved === false);
  check("null response timing stays null instead of becoming the Unix epoch", occupancyOnly.handoff.firstBatchResponseHeadersAt === null);
}
