import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { summarizeControllerLending } from "../demo/lending-evidence-lib.ts";
import type { ControllerEvent } from "../types/grant-lineage.ts";
import { START, T, ack, allocated, grant, groupEvent, loan, occupancy, restorationRun } from "./lending-support.ts";
import type { RestorationRun } from "./lending-support.ts";

/** The restoration run with one change made to it. */
const run = (change: (input: RestorationRun) => void = () => {}): RestorationRun => { const input = restorationRun(); change(input); return input; };
const handoffOf = (change?: (input: RestorationRun) => void) => summarizeControllerLending(run(change)).handoff;
const without = (events: ControllerEvent[], ...ids: number[]) => events.filter((event) => !ids.includes(Number(event.id)));
/** The event with this id, which the run has to contain. */
function eventOf(input: RestorationRun, id: number): ControllerEvent {
  const event = input.events.find((entry) => entry.id === id);
  assert.ok(event);
  return event;
}

/**
 * Interactive lends two slots and 10,000 tokens of headroom to batch while both
 * are demanding: the controller commits the grants at 10.0s, reports the loan,
 * and a sample at 10.5s shows both pools' applied limits under those grants.
 */
const headroomRun = (): RestorationRun => ({
  events: [
    groupEvent(10, "handoff_committed", 10_000, { handoffId: "lend-1", grants: [
      grant("i-lent", "sim-interactive", "staged", "i-full", 26, 14_000), grant("b-borrowed", "sim-batch", "staged", "b-floor", 6, 50_000)] }),
    groupEvent(11, "lending_observed", 10_000, loan([2, 10_000], [2, 10_000], { demandState: "demanding", reason: "headroom" })),
  ],
  grants: [],
  demand: [],
  batchGuaranteedMaxConcurrent: 4, batchGuaranteedTokenBudget: 40_000, interactiveGuaranteedMaxConcurrent: 28, interactiveGuaranteedTokenBudget: 24_000,
  interactiveHeadroomLending: { maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000 },
  loadgenStartedAtEpochMs: START, measuredRunDurationMs: 45_000,
  appliedCapacity: { observedHeadroomTransfer: true, headroomTransferObservation: { source: "tyr.stats.applied_limits" }, timeline: [{
    observedAt: T(10_500),
    interactive: { grants: [{ grantId: "i-lent" }], maxConcurrent: 26, tokenBudget: 14_000 },
    batch: { grants: [{ grantId: "b-borrowed" }], maxConcurrent: 6, tokenBudget: 50_000 },
  }] },
});
const headroomOf = (change: (input: RestorationRun) => void = () => {}) => { const input = headroomRun(); change(input); return summarizeControllerLending(input); };

describe("summarizeControllerLending on a restoration handoff", () => {
  const record = summarizeControllerLending(restorationRun());

  test("the record's fields come in the order they are published in", () => {
    assert.deepEqual(Object.keys(record), ["group", "demandAware", "lendingObserved", "controllerEvidence", "lendingEvents", "headroomCandidateLendingObserved",
      "headroomCandidateLendingEvents", "headroomEvidenceWindow", "headroomLendingObserved", "headroomLendingEvents", "floorRestorePendingObserved",
      "floorRestorationDeadline", "floorRestored", "controllerFloorRestored", "dataPlaneFloorRestored", "floorRestoredAt", "restorationDurationMs", "handoff",
      "finalMembers", "latestDemandByPool"]);
    assert.deepEqual(Object.keys(record.handoff), ["observed", "handoffId", "selection", "drainGrants", "appliedDrainGrants", "everyDrainApplied", "drainGrantAcks",
      "duplicateDrainAckEvents", "aborted", "abortReason", "demandDetectedAt", "demandDetectionSource", "restorePendingObservedAt", "drainStartedAt",
      "capacityAcknowledgedAt", "lastDrainAckAt", "committedAt", "exactAdmissionProvenance", "exactAdmissionProof", "admissionOrderingProofSource",
      "firstBatchAdmissionWindow", "firstBatchAttemptAt", "firstBatchResponseHeadersAt", "fallbackDeadline", "safetyDeadline", "safetyDeadlineSource",
      "predecessorLeaseDeadline", "successorGrantDeadline", "demandToDrainStartMs", "drainStartToAcknowledgedMs", "acknowledgedToCommitMs",
      "commitToFirstBatchAdmissionMinMs", "commitToFirstBatchAdmissionMaxMs", "demandToFirstBatchAdmissionMinMs", "demandToFirstBatchAdmissionMaxMs",
      "attemptToFirstBatchAdmissionMinMs", "attemptToFirstBatchAdmissionMaxMs", "commitToFirstBatchResponseHeadersMs", "demandToFirstBatchResponseHeadersMs",
      "attemptToFirstBatchResponseHeadersMs", "handoffDurationMs", "leaseTimeAvoidedMs", "predecessorLeaseLeadMs", "safetyTimeRemainingMs", "safeEventOrder",
      "drainReadiness", "commitBeforeBatchAdmission", "admissionOrderingStatus", "intervalCommitBeforeBatchAdmission", "intervalAdmissionOrderingStatus",
      "committedBeforeSafetyDeadline", "committedBeforeLeaseExpiry", "appliedCapacity"]);
  });

  test("lending, the pending restore and the restored floor are read from the events and from Tyr's samples", () => {
    const { controllerEvidence, handoff, lendingEvents, headroomCandidateLendingEvents, headroomLendingEvents, finalMembers, latestDemandByPool, ...top } = record;
    assert.deepEqual(top, {
      group: "sim-workloads", demandAware: true, lendingObserved: true, headroomCandidateLendingObserved: true,
      headroomEvidenceWindow: { measuredRunStartedAt: T(0), measuredRunEndedAt: null, demandingOnly: false, maxDemandingConcurrentLend: null, maxDemandingTokenLend: null },
      headroomLendingObserved: true, floorRestorePendingObserved: true, floorRestorationDeadline: T(27_700),
      floorRestored: true, controllerFloorRestored: true, dataPlaneFloorRestored: true, floorRestoredAt: T(28_050), restorationDurationMs: 849,
    });
    assert.equal(handoff.handoffId, "restore-1");
    const lent = { id: 21, createdAt: T(26_900), ...loan([4, 10_000], [1, 10_000]) };
    assert.deepEqual(lendingEvents, [{ id: 20, createdAt: T(5_000), lenders: [], borrowers: [] }, lent]);
    // Only an event that names interactive as the lender and batch as the borrower is a headroom candidate.
    assert.deepEqual([headroomCandidateLendingEvents, headroomLendingEvents], [[lent], [lent]]);
    assert.deepEqual(finalMembers, allocated([28, 24_000], [4, 40_000]));
    assert.deepEqual(latestDemandByPool, {
      "sim-batch": { instanceId: "tyr-r4", receivedAt: T(28_000), stateSince: T(27_000), hasDemand: true, inFlight: 1, inFlightTokens: undefined, pending: 2,
        recentAdmissions: undefined, recentRejections: undefined, recentBudgetRejections: undefined, recentConcurrencyRejections: undefined },
      "sim-interactive": { instanceId: "tyr-r1", receivedAt: T(28_000), stateSince: T(500), hasDemand: true, inFlight: 7, inFlightTokens: undefined, pending: undefined,
        recentAdmissions: 40, recentRejections: undefined, recentBudgetRejections: undefined, recentConcurrencyRejections: undefined },
    });
    assert.deepEqual({ ...controllerEvidence, events: controllerEvidence.events.map((event) => event.id), grants: controllerEvidence.grants.map((entry) => entry.grantId) }, {
      schema: "moflux.controller-lending-evidence.v1", eventLimitReached: false, grantLimitReached: false,
      events: [20, 21, 30, 31, 32, 33, 34, 35, 36],
      grants: ["interactive-source", "batch-source", "interactive-drain", "batch-expand", "late-interactive-source", "late-batch-source"],
    });
    assert.deepEqual(controllerEvidence.grants[3], {
      grantId: "batch-expand", instanceId: "tyr-r4", pool: "sim-batch", controllerEpoch: 4, revision: 7, issuedAt: T(27_200), expiresAt: T(87_200),
      limits: { maxConcurrent: 4, tokenBudget: { budget: 40_000 } }, lifecycle: "active",
    });
  });

  test("the handoff that restored the floor is timed from demand to the first batch admission", () => {
    const { appliedCapacity, exactAdmissionProof, exactAdmissionProvenance, drainReadiness, drainGrantAcks, ...handoff } = record.handoff;
    assert.deepEqual(handoff, {
      observed: true, handoffId: "restore-1", selection: { source: "legacy_restoration_time", status: "grant_lineage_unavailable", grantIds: [] },
      drainGrants: 1, appliedDrainGrants: 1, everyDrainApplied: true, duplicateDrainAckEvents: 1, aborted: false, abortReason: null,
      demandDetectedAt: T(27_000), demandDetectionSource: "demand.stateSince", restorePendingObservedAt: T(27_201), drainStartedAt: T(27_200),
      capacityAcknowledgedAt: T(27_450), lastDrainAckAt: T(27_750), committedAt: T(27_900),
      admissionOrderingProofSource: "tyr.stats.tyr.admissionProvenance",
      firstBatchAdmissionWindow: {
        source: "tyr.stats.llm.admitted+provider.request_received", sampleIntervalMs: 500, notBeforeAt: T(27_950), notAfterAt: T(28_010), widthMs: 60,
        firstCounterObservedAt: T(28_050), firstProviderDispatchAt: T(28_010), admittedCountAtFirstObservation: 1,
      },
      firstBatchAttemptAt: T(27_920), firstBatchResponseHeadersAt: T(28_200),
      fallbackDeadline: T(87_200), safetyDeadline: T(87_200), safetyDeadlineSource: "prepared_successor_grants",
      predecessorLeaseDeadline: T(27_700), successorGrantDeadline: T(87_200),
      demandToDrainStartMs: 200, drainStartToAcknowledgedMs: 250, acknowledgedToCommitMs: 450,
      commitToFirstBatchAdmissionMinMs: 50, commitToFirstBatchAdmissionMaxMs: 110, demandToFirstBatchAdmissionMinMs: 950, demandToFirstBatchAdmissionMaxMs: 1010,
      attemptToFirstBatchAdmissionMinMs: 30, attemptToFirstBatchAdmissionMaxMs: 90,
      commitToFirstBatchResponseHeadersMs: 300, demandToFirstBatchResponseHeadersMs: 1200, attemptToFirstBatchResponseHeadersMs: 280,
      handoffDurationMs: 700, leaseTimeAvoidedMs: 0, predecessorLeaseLeadMs: -200, safetyTimeRemainingMs: 59_300, safeEventOrder: true,
      commitBeforeBatchAdmission: true, admissionOrderingStatus: "proven_after_commit_by_successor_grant",
      intervalCommitBeforeBatchAdmission: true, intervalAdmissionOrderingStatus: "proven_after_commit",
      committedBeforeSafetyDeadline: true, committedBeforeLeaseExpiry: false,
    });
    assert.deepEqual(drainGrantAcks, [{ grantId: "interactive-drain", instanceId: "tyr-r4", firstAckAt: T(27_450), lastAckAt: T(27_750), ackEvents: 2 }]);
    assert.deepEqual(drainReadiness, [{
      grantId: "interactive-drain", instanceId: "tyr-r4", target: { maxConcurrent: 7, tokenBudget: 6_000 }, firstAckAt: T(27_450), lastAckAt: T(27_750), ackEvents: 2,
      firstObservedAppliedAt: T(27_460), firstObservedOccupancyReadyAt: T(27_960), firstObservedOccupancy: { port: 8104, inFlight: 7, inFlightTokens: 5_900 },
    }]);
    const provenance = restorationRun().appliedCapacity.admissionProvenance?.batch;
    assert.deepEqual(exactAdmissionProvenance, provenance);
    assert.deepEqual(exactAdmissionProof, {
      proven: true, violated: false, status: "proven_after_commit_by_successor_grant", source: "tyr.stats.tyr.admissionProvenance",
      firstEvents: provenance?.firstEventsByReplica, successorGrantIds: ["batch-expand"], successorGrantLineage: [],
    });
    // The applied-capacity evidence is passed on, with its headroom verdict replaced by the correlated one.
    assert.deepEqual(appliedCapacity, { ...restorationRun().appliedCapacity, rawHeadroomTransferCandidateObserved: false, rawHeadroomTransferObservation: null,
      observedHeadroomTransfer: false, headroomTransferObservation: null, headroomTransferCorrelations: [] });
  });

  test("events are read in the order of their ids, whatever order they arrive in", () => {
    const reversed = summarizeControllerLending(run((input) => { input.events.reverse(); input.events[0].id = "36"; }));
    assert.deepEqual(reversed.controllerEvidence.events.map((event) => Number(event.id)), [20, 21, 30, 31, 32, 33, 34, 35, 36]);
    assert.deepEqual({ ...reversed.handoff, appliedCapacity: null }, { ...record.handoff, appliedCapacity: null });
  });
});

describe("summarizeControllerLending on other runs", () => {
  test("with nothing to read, nothing is claimed", () => {
    const { handoff, ...top } = summarizeControllerLending({});
    assert.deepEqual(top, {
      group: "sim-workloads", demandAware: false, lendingObserved: false,
      controllerEvidence: { schema: "moflux.controller-lending-evidence.v1", eventLimitReached: false, grantLimitReached: false, events: [], grants: [] },
      lendingEvents: [], headroomCandidateLendingObserved: false, headroomCandidateLendingEvents: [],
      headroomEvidenceWindow: { measuredRunStartedAt: null, measuredRunEndedAt: null, demandingOnly: false, maxDemandingConcurrentLend: null, maxDemandingTokenLend: null },
      headroomLendingObserved: false, headroomLendingEvents: [], floorRestorePendingObserved: false, floorRestorationDeadline: null,
      floorRestored: false, controllerFloorRestored: false, dataPlaneFloorRestored: false, floorRestoredAt: null, restorationDurationMs: null,
      finalMembers: [], latestDemandByPool: {},
    });
    const { selection, drainGrantAcks, exactAdmissionProof, firstBatchAdmissionWindow, drainReadiness, ...rest } = handoff;
    assert.deepEqual(selection, { source: "legacy_restoration_time", status: "grant_lineage_unavailable", grantIds: [] });
    assert.deepEqual([drainGrantAcks, drainReadiness], [[], []]);
    assert.deepEqual(exactAdmissionProof, { proven: false, violated: false, status: "inconclusive_provenance_unavailable", source: "tyr.stats.tyr.admissionProvenance", firstEvents: [] });
    assert.deepEqual(firstBatchAdmissionWindow, { source: "tyr.stats.llm.admitted+provider.request_received", sampleIntervalMs: null, notBeforeAt: null, notAfterAt: null,
      widthMs: null, firstCounterObservedAt: null, firstProviderDispatchAt: null, admittedCountAtFirstObservation: null });
    assert.deepEqual(Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null)), {
      observed: false, drainGrants: 0, appliedDrainGrants: 0, everyDrainApplied: false, duplicateDrainAckEvents: 0, aborted: false,
      admissionOrderingProofSource: "tyr.stats.llm.admitted+provider.request_received", safeEventOrder: false,
      admissionOrderingStatus: "unobserved", intervalAdmissionOrderingStatus: "unobserved",
    });
  });

  test("only the named group's events count, whether an event is about the group or names it in its payload", () => {
    const other = (event: ControllerEvent): ControllerEvent => ({
      ...event, entityId: event.entityType === "capacity_group" ? "other-group" : event.entityId, payload: { ...event.payload, capacityGroup: "other-group" } });
    const elsewhere = summarizeControllerLending(run((input) => { input.events = input.events.map(other); }));
    assert.deepEqual([elsewhere.lendingObserved, elsewhere.handoff.observed, elsewhere.controllerEvidence.events.length], [false, false, 0]);
    const renamed = summarizeControllerLending({ ...run((input) => { input.events = input.events.map(other); }), groupName: "other-group" });
    assert.deepEqual([renamed.group, renamed.lendingObserved, renamed.handoff.handoffId, renamed.handoff.everyDrainApplied], ["other-group", true, "restore-1", true]);
    // An event about something else that does not name the group is not this group's, even with a group event's type.
    const stray: ControllerEvent = { id: 22, type: "capacity_group.lending_observed", entityType: "grant", entityId: "sim-workloads", createdAt: T(26_950) };
    assert.equal(summarizeControllerLending(run((input) => { input.events.push(stray); })).lendingEvents.length, 2);
  });

  test("without a handoff, the floor is restored by the first rebalance after the pending restore that allocates it", () => {
    const events = [
      groupEvent(10, "lending_observed", 20_000),
      groupEvent(11, "rebalanced", 26_000, { members: allocated([28, 24_000], [4, 40_000]) }),
      groupEvent(12, "floor_restore_pending", 27_000, { floorRestorationDeadline: T(57_000) }),
      groupEvent(13, "rebalanced", 28_000, { members: allocated([29, 34_000], [3, 30_000]) }),
      groupEvent(14, "rebalanced", 29_000, { members: [{ pool: "sim-interactive", allocated: { maxConcurrent: 32, tokenBudget: 64_000 } }] }),
      groupEvent(15, "rebalanced", 31_000, { members: allocated([28, 24_000], [4, 40_000]) }),
    ];
    const floor = { batchGuaranteedMaxConcurrent: 4, batchGuaranteedTokenBudget: 40_000 };
    const restored = summarizeControllerLending({ events, ...floor });
    assert.deepEqual([restored.floorRestorePendingObserved, restored.floorRestored, restored.controllerFloorRestored, restored.dataPlaneFloorRestored],
      [true, true, true, false]);
    assert.deepEqual([restored.floorRestoredAt, restored.restorationDurationMs, restored.floorRestorationDeadline, restored.handoff.observed], [T(31_000), 4000, T(57_000), false]);
    // The final rebalance shows the floor back without saying when.
    const finalOnly = summarizeControllerLending({ events: events.slice(0, 5), ...floor, finalRebalance: { members: allocated([28, 24_000], [4, 40_000]), floorRestorationDeadline: T(60_000) } });
    assert.deepEqual([finalOnly.floorRestored, finalOnly.floorRestoredAt, finalOnly.restorationDurationMs, finalOnly.demandAware], [true, null, null, false]);
    const never = summarizeControllerLending({ events: events.slice(0, 5), ...floor, finalRebalance: { demandAware: true, members: allocated([29, 34_000], [3, 30_000]) } });
    assert.deepEqual([never.floorRestored, never.controllerFloorRestored, never.demandAware], [false, false, true]);
    assert.equal(summarizeControllerLending({ events: [], finalRebalance: { floorRestorationDeadline: T(60_000) } }).floorRestorationDeadline, T(60_000));
  });

  test("once Tyr was sampled, the floor counts as restored only when the samples show it", () => {
    const controllerOnly = summarizeControllerLending(run((input) => { input.appliedCapacity.observedRestoredPartition = false; }));
    assert.deepEqual([controllerOnly.floorRestored, controllerOnly.controllerFloorRestored, controllerOnly.dataPlaneFloorRestored], [false, true, false]);
    const unseen = summarizeControllerLending(run((input) => { input.appliedCapacity.restorationObservation = null; }));
    assert.deepEqual([unseen.floorRestored, unseen.floorRestoredAt, unseen.restorationDurationMs], [true, null, null]);
    const early = summarizeControllerLending(run((input) => { input.appliedCapacity.restorationObservation = { firstObservedAt: T(27_000) }; }));
    assert.deepEqual([early.floorRestoredAt, early.restorationDurationMs], [T(27_000), null]);
    // Without samples, the controller's own commit is the time.
    const { appliedCapacity: _samples, ...unsampled } = run((input) => { input.events = without(input.events, 35, 36); });
    const fromController = summarizeControllerLending(unsampled);
    assert.deepEqual([fromController.floorRestored, fromController.floorRestoredAt, fromController.restorationDurationMs, fromController.handoff.appliedCapacity],
      [true, T(27_900), 699, null]);
    // And with nothing to say which handoff restored the floor, the last one prepared is taken.
    const { appliedCapacity: _unused, ...twoHandoffs } = restorationRun();
    const latest = summarizeControllerLending(twoHandoffs);
    assert.deepEqual([latest.handoff.handoffId, latest.handoff.committedAt, latest.floorRestoredAt, latest.floorRestorationDeadline], ["post-workload-restore", null, null, T(45_000)]);
  });

  test("demand is timed only from a state that began before the handoff was prepared", () => {
    const late = handoffOf((input) => { input.demand[1].stateSince = T(27_500); });
    assert.deepEqual([late.demandDetectedAt, late.demandDetectionSource, late.demandToDrainStartMs, late.demandToFirstBatchAdmissionMaxMs, late.demandToFirstBatchResponseHeadersMs],
      [null, null, null, null, null]);
    assert.equal(handoffOf((input) => { input.demand[1].hasDemand = false; }).demandDetectedAt, null);
    assert.equal(handoffOf((input) => { input.demand = []; }).demandDetectedAt, null);
    assert.equal(handoffOf((input) => { input.demand[1].stateSince = T(27_200); }).demandToDrainStartMs, 0);
  });

  test("an aborted handoff, or one whose drains were not all acknowledged, is not a safe order", () => {
    const aborted = handoffOf((input) => { input.events.push(groupEvent(37, "handoff_aborted", 27_800, { handoffId: "restore-1", reason: "drain_timeout" })); });
    assert.deepEqual([aborted.aborted, aborted.abortReason, aborted.safeEventOrder], [true, "drain_timeout", false]);
    const unacked = handoffOf((input) => { input.events = without(input.events, 32, 33); });
    assert.deepEqual([unacked.everyDrainApplied, unacked.appliedDrainGrants, unacked.capacityAcknowledgedAt, unacked.lastDrainAckAt, unacked.safeEventOrder, unacked.duplicateDrainAckEvents],
      [false, 0, null, null, false, 0]);
    // Before the acknowledgments the predecessor leases still carry safety authority, and this commit came after they expired.
    assert.deepEqual([unacked.safetyDeadlineSource, unacked.safetyDeadline, unacked.fallbackDeadline, unacked.committedBeforeSafetyDeadline, unacked.safetyTimeRemainingMs],
      ["predecessor_leases", T(27_700), T(27_700), false, -200]);
    const lateAck = handoffOf((input) => { input.events = without(input.events, 32); eventOf(input, 33).createdAt = T(27_950); });
    assert.deepEqual([lateAck.everyDrainApplied, lateAck.capacityAcknowledgedAt, lateAck.safeEventOrder, lateAck.acknowledgedToCommitMs], [true, T(27_950), false, null]);
    const uncommitted = handoffOf((input) => { input.events = without(input.events, 34); });
    assert.deepEqual([uncommitted.committedAt, uncommitted.safeEventOrder, uncommitted.commitBeforeBatchAdmission, uncommitted.handoffDurationMs, uncommitted.committedBeforeSafetyDeadline],
      [null, false, true, null, null]);
  });

  test("the deadline falls back to what the controller reported when no lease is listed", () => {
    const fallback = handoffOf((input) => { input.events = without(input.events, 32, 33); input.grants = []; });
    assert.deepEqual([fallback.safetyDeadlineSource, fallback.safetyDeadline, fallback.predecessorLeaseDeadline, fallback.successorGrantDeadline, fallback.leaseTimeAvoidedMs],
      ["controller_fallback", T(27_700), null, null, null]);
    const reported = handoffOf((input) => { input.events = without(input.events, 32, 33); input.grants = []; input.finalRebalance = { handoff: { fallbackDeadline: T(30_000) } }; });
    assert.deepEqual([reported.safetyDeadline, reported.committedBeforeSafetyDeadline, reported.safetyTimeRemainingMs], [T(30_000), true, 2100]);
    const none = handoffOf((input) => { input.events = without(input.events, 31, 32, 33, 36); input.grants = []; });
    assert.deepEqual([none.safetyDeadlineSource, none.safetyDeadline, none.restorePendingObservedAt], [null, null, null]);
    // With every drain acknowledged, a successor grant that is not listed leaves no deadline to compare against.
    const unlisted = handoffOf((input) => { input.grants = input.grants.filter((entry) => entry.grantId !== "batch-expand"); });
    assert.deepEqual([unlisted.safetyDeadlineSource, unlisted.successorGrantDeadline, unlisted.committedBeforeSafetyDeadline, unlisted.committedBeforeLeaseExpiry], [null, null, null, false]);
  });

  test("without Tyr's provenance the admission order is read from the interval, and may stay unproven", () => {
    const interval = (commitMs: number, change: (input: RestorationRun) => void = () => {}) => {
      const handoff = handoffOf((input) => {
        delete input.appliedCapacity.admissionProvenance;
        eventOf(input, 34).createdAt = T(commitMs);
        change(input);
      });
      return [handoff.commitBeforeBatchAdmission, handoff.admissionOrderingStatus, handoff.admissionOrderingProofSource, handoff.exactAdmissionProvenance];
    };
    const source = "tyr.stats.llm.admitted+provider.request_received";
    assert.deepEqual(interval(27_950), [true, "proven_after_commit", source, null]);
    assert.deepEqual(interval(28_011), [false, "proven_before_commit", source, null]);
    assert.deepEqual(interval(27_980), [null, "inconclusive", source, null]);
    assert.deepEqual(interval(27_900, (input) => { input.appliedCapacity.admissionObservation = null; input.providerCounters = null; }), [null, "unobserved", source, null]);
    // Provenance that is present decides, even when the interval disagrees or cannot say.
    const predecessor = handoffOf((input) => { input.appliedCapacity.admissionProvenance = { batch: {
      source: "tyr.stats.tyr.admissionProvenance", complete: true, firstEventsByReplica: [{ admittedAt: T(27_850), grant: { grantId: "batch-source" }, port: 8104 }] } }; });
    assert.deepEqual([predecessor.commitBeforeBatchAdmission, predecessor.admissionOrderingStatus, predecessor.intervalAdmissionOrderingStatus, predecessor.exactAdmissionProof.violated],
      [false, "proven_before_commit_by_predecessor_grant", "proven_after_commit", true]);
    const lost = handoffOf((input) => { input.appliedCapacity.admissionProvenance = { batch: { complete: false, reason: "retention_loss" } }; });
    assert.deepEqual([lost.commitBeforeBatchAdmission, lost.admissionOrderingStatus, lost.admissionOrderingProofSource],
      [null, "inconclusive_provenance_loss", "tyr.stats.tyr.admissionProvenance"]);
  });

  test("the first admission is bounded by the poll before it, and by the provider's first request or the first counter reading", () => {
    const window = (change: (input: RestorationRun) => void) => handoffOf(change).firstBatchAdmissionWindow;
    const counterOnly = window((input) => { input.providerCounters = { firstRequestReceivedAtEpochMsByModel: {} }; });
    assert.deepEqual([counterOnly.notBeforeAt, counterOnly.notAfterAt, counterOnly.widthMs, counterOnly.firstProviderDispatchAt], [T(27_950), T(28_050), 100, null]);
    const otherModel = handoffOf((input) => { input.batchModel = "sim-model-interactive"; });
    assert.deepEqual([otherModel.firstBatchAdmissionWindow.notAfterAt, otherModel.firstBatchAdmissionWindow.widthMs, otherModel.commitToFirstBatchAdmissionMaxMs], [T(40), 0, 0]);
    const textTime = window((input) => { input.providerCounters = { firstRequestReceivedAtEpochMsByModel: { "sim-model-batch": String(START + 28_020) } }; });
    assert.equal(textTime.notAfterAt, T(28_020));
    // A response-header offset under its name from before 0.21 is still read.
    const legacy = handoffOf((input) => { input.batchFirstResponseHeadersAtMs = null; input.batchFirstAdmissionAtMs = 28_300; });
    assert.deepEqual([legacy.firstBatchResponseHeadersAt, legacy.commitToFirstBatchResponseHeadersMs], [T(28_300), 400]);
    const noStart = handoffOf((input) => { input.loadgenStartedAtEpochMs = null; });
    assert.deepEqual([noStart.firstBatchAttemptAt, noStart.firstBatchResponseHeadersAt, noStart.attemptToFirstBatchAdmissionMinMs], [null, null, null]);
  });

  test("a drain grant is ready at the first sample that shows it applied with its pool inside the new limits", () => {
    const readiness = (change: (input: RestorationRun) => void) => handoffOf(change).drainReadiness[0];
    const never = readiness((input) => { input.appliedCapacity.timeline = [occupancy(27_460, 8, 6_500), occupancy(27_960, 7, 6_001)]; });
    assert.deepEqual([never.firstObservedAppliedAt, never.firstObservedOccupancyReadyAt, never.firstObservedOccupancy], [T(27_460), null, null]);
    const unsampled = readiness((input) => { input.appliedCapacity.timeline = [occupancy(27_460, 1, 1, "another-grant"), { observedAt: T(27_500) }]; });
    assert.deepEqual([unsampled.firstObservedAppliedAt, unsampled.firstObservedOccupancyReadyAt, unsampled.ackEvents], [null, null, 2]);
    assert.equal(readiness((input) => { input.appliedCapacity.timeline = null; }).firstObservedAppliedAt, null);
  });

  test("the summary says when the controller's listings were cut off", () => {
    const filler = Array.from({ length: 1000 }, (_unused, index): ControllerEvent => ({ id: 1000 + index, type: "pool.updated" }));
    const full = summarizeControllerLending(run((input) => {
      input.events.push(...filler.slice(0, 991));
      input.grants.push(...Array.from({ length: 993 }, (_unused, index) => ({ grantId: `g-${index}`, pool: "another-pool" })));
    }));
    assert.deepEqual([full.controllerEvidence.eventLimitReached, full.controllerEvidence.grantLimitReached, full.controllerEvidence.events.length, full.controllerEvidence.grants.length],
      [true, true, 9, 6]);
  });
});

describe("summarizeControllerLending on headroom lent while both pools demand", () => {
  test("a loan inside the caps counts once a sample shows its own grants applied", () => {
    const record = headroomOf();
    assert.deepEqual([record.headroomCandidateLendingObserved, record.headroomLendingObserved, record.headroomLendingEvents.map((event) => event.id)], [true, true, [11]]);
    assert.deepEqual(record.headroomEvidenceWindow, {
      measuredRunStartedAt: T(0), measuredRunEndedAt: T(45_000), demandingOnly: true, maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000 });
    const observation = {
      controllerEventId: 11, controllerObservedAt: T(10_000), authorityEventId: 10, handoffId: "lend-1", source: "latchflo.grant_lineage+tyr.stats.applied_limits",
      firstObservedAt: T(10_500), interactive: { grants: [{ grantId: "i-lent" }], maxConcurrent: 26, tokenBudget: 14_000 },
      batch: { grants: [{ grantId: "b-borrowed" }], maxConcurrent: 6, tokenBudget: 50_000 },
    };
    assert.deepEqual(record.handoff.appliedCapacity, {
      ...headroomRun().appliedCapacity, rawHeadroomTransferCandidateObserved: true, rawHeadroomTransferObservation: { source: "tyr.stats.applied_limits" },
      observedHeadroomTransfer: true, headroomTransferObservation: observation, headroomTransferCorrelations: [observation],
    });
  });

  test("the sampler's own verdict is kept as raw, and does not count without a matching grant", () => {
    const unmatched = headroomOf((input) => { input.appliedCapacity.timeline = [{ observedAt: T(10_500),
      interactive: { grants: [{ grantId: "unrelated" }], maxConcurrent: 26, tokenBudget: 14_000 }, batch: { grants: [{ grantId: "b-borrowed" }], maxConcurrent: 6, tokenBudget: 50_000 } }]; });
    const applied = unmatched.handoff.appliedCapacity;
    assert.deepEqual([unmatched.headroomLendingObserved, applied?.rawHeadroomTransferCandidateObserved, applied?.observedHeadroomTransfer, applied?.headroomTransferObservation, applied?.headroomTransferCorrelations],
      [true, true, false, null, []]);
    // A guarantee that is not known correlates nothing.
    assert.equal(headroomOf((input) => { input.interactiveGuaranteedTokenBudget = null; }).handoff.appliedCapacity?.observedHeadroomTransfer, false);
    assert.equal(headroomOf((input) => { input.appliedCapacity.timeline = [{ ...input.appliedCapacity.timeline?.[0], observedAt: T(45_001) }]; }).handoff.appliedCapacity?.observedHeadroomTransfer, false);
  });

  test("a loan outside the run, from an idle lender, or beyond the caps is a candidate only", () => {
    const member = (input: RestorationRun, side: "lenders" | "borrowers") => { const entry = eventOf(input, 11).payload?.[side]?.[0]; assert.ok(entry); return entry; };
    const lender = (input: RestorationRun) => member(input, "lenders");
    const borrower = (input: RestorationRun) => member(input, "borrowers");
    const borrowers = (input: RestorationRun, list: { pool: string }[]) => { const event = eventOf(input, 11); event.payload = { ...event.payload, borrowers: list }; };
    const rejected: [string, (input: RestorationRun) => void][] = [
      ["after the measured run", (input) => { input.measuredRunDurationMs = 9_999; }],
      ["before the measured run", (input) => { input.loadgenStartedAtEpochMs = START + 10_001; }],
      ["without a readable time", (input) => { input.events[1].createdAt = null; }],
      ["lender idle", (input) => { lender(input).demandState = "idle"; }],
      ["lent for another reason", (input) => { lender(input).reason = "idle"; }],
      ["batch borrowed nothing", (input) => borrowers(input, [{ pool: "sim-batch" }])],
      ["nothing released", (input) => { lender(input).released = { maxConcurrent: 0, tokenBudget: 0 }; }],
      ["more slots released than the cap", (input) => { lender(input).released = { maxConcurrent: 3, tokenBudget: 10_000 }; }],
      ["more tokens released than the cap", (input) => { lender(input).released = { maxConcurrent: 2, tokenBudget: 10_001 }; }],
      ["more slots borrowed than the cap", (input) => { borrower(input).borrowed = { maxConcurrent: 3, tokenBudget: 10_000 }; }],
      ["more tokens borrowed than the cap", (input) => { borrower(input).borrowed = { maxConcurrent: 2, tokenBudget: 10_001 }; }],
    ];
    for (const [label, change] of rejected) {
      const record = headroomOf(change);
      assert.deepEqual([record.headroomCandidateLendingObserved, record.headroomLendingObserved, record.handoff.appliedCapacity?.observedHeadroomTransfer], [true, false, false], label);
    }
    // A policy without both caps does not restrict what counts, so the candidate counts wherever it falls.
    const uncapped = headroomOf((input) => { input.interactiveHeadroomLending = { maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 0 }; input.measuredRunDurationMs = 9_999; lender(input).demandState = "idle"; });
    assert.deepEqual([uncapped.headroomLendingObserved, uncapped.headroomEvidenceWindow.demandingOnly, uncapped.headroomEvidenceWindow.maxDemandingTokenLend], [true, false, 0]);
    // An event with no batch borrower at all is not even a candidate.
    assert.equal(headroomOf((input) => borrowers(input, [])).headroomCandidateLendingObserved, false);
  });
});
