import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  admissionOrdering,
  correlateAppliedCapacity,
  demandingHeadroomLending,
  drainAcknowledgments,
  drainGrantReadiness,
  eventTime,
  finiteNumber,
  firstBatchAdmissionWindow,
  handoffDeadlines,
  iso,
  parsedTime,
} from "../demo/handoff-evidence-lib.ts";
import type { AppliedCapacity } from "../demo/handoff-evidence-lib.ts";
import type { ControllerEvent, HandoffGrant } from "../types/grant-lineage.ts";
import { START, T, ack, grant, groupEvent, loan, occupancy } from "./lending-support.ts";

const at = (ms: number) => START + ms;
const inRun = (time: number | null) => time !== null && time >= START && time <= at(45_000);

describe("the small readers", () => {
  test("an event's time is when the controller created it, in epoch milliseconds", () => {
    assert.equal(eventTime(groupEvent(1, "rebalanced", 1_500)), at(1_500));
    for (const event of [null, undefined, { type: "x" }, { type: "x", createdAt: null }, { type: "x", createdAt: "soon" }]) assert.equal(eventTime(event), null);
  });

  test("a number is read from a number or from text, and nothing is read from an empty value", () => {
    assert.deepEqual([5, "7", 0, "0", -2.5, " 12 ", true].map(finiteNumber), [5, 7, 0, 0, -2.5, 12, 1]);
    assert.deepEqual([null, undefined, "", "x", Number.NaN, Infinity, {}].map(finiteNumber), [null, null, null, null, null, null, null]);
  });

  test("a time is read from text only, and written back as ISO text", () => {
    assert.deepEqual([T(250), "2026-08-01"].map(parsedTime), [at(250), Date.parse("2026-08-01")]);
    assert.deepEqual(["", "soon", at(250), null, undefined].map(parsedTime), [null, null, null, null, null]);
    assert.deepEqual([at(250), null, Number.NaN, Infinity].map(iso), [T(250), null, null, null]);
  });
});

describe("drainAcknowledgments", () => {
  const drains = [grant("d1", "sim-interactive", "drain", "s1", 7, 6_000), grant("d2", "sim-interactive", "drain", "s2", 7, 6_000)];
  const byPayload: ControllerEvent = { id: 5, type: "capacity_group.handoff_grant_applied", createdAt: T(1_200), payload: { grantId: "d2" } };

  test("every drain is acknowledged once the last of them has its first acknowledgment", () => {
    const events = [ack(1, "d1", 400), ack(2, "d2", 300), ack(3, "d1", 900), ack(4, "another-grant", 100), byPayload];
    const acks = drainAcknowledgments(drains, events);
    assert.deepEqual(acks.drainAppliedEvents.map((event) => event.id), [1, 2, 3, 5]);
    assert.deepEqual([...acks.firstAckByGrantId], [["d1", at(400)], ["d2", at(300)]]);
    assert.deepEqual([...acks.lastAckByGrantId], [["d1", at(900)], ["d2", at(1_200)]]);
    assert.deepEqual([...acks.ackCountByGrantId], [["d1", 2], ["d2", 2]]);
    assert.deepEqual([acks.everyDrainApplied, acks.allDrainsAcknowledgedAt, acks.lastDrainAckAt], [true, at(400), at(1_200)]);
    // An acknowledgment that arrives first in the list but later in time does not move the first one.
    const unordered = drainAcknowledgments(drains.slice(0, 1), [ack(1, "d1", 900), ack(2, "d1", 400), ack(3, "d1", 600)]);
    assert.deepEqual([unordered.firstAckByGrantId.get("d1"), unordered.lastAckByGrantId.get("d1"), unordered.ackCountByGrantId.get("d1")], [at(400), at(900), 3]);
  });

  test("a drain that was not acknowledged, or whose acknowledgment has no time, leaves the handoff unacknowledged", () => {
    const partial = drainAcknowledgments(drains, [ack(1, "d1", 400)]);
    assert.deepEqual([partial.everyDrainApplied, partial.allDrainsAcknowledgedAt, partial.lastDrainAckAt, partial.firstAckByGrantId.size], [false, null, at(400), 1]);
    const untimed = drainAcknowledgments(drains.slice(0, 1), [{ ...ack(1, "d1", 400), createdAt: null }]);
    assert.deepEqual([untimed.drainAppliedEvents.length, untimed.everyDrainApplied, untimed.lastDrainAckAt, untimed.firstAckByGrantId.size], [1, false, null, 0]);
  });

  test("with no drain grant there is nothing to acknowledge", () => {
    const none = drainAcknowledgments([], [ack(1, "d1", 400)]);
    assert.deepEqual([none.drainAppliedEvents, none.everyDrainApplied, none.allDrainsAcknowledgedAt, none.lastDrainAckAt], [[], false, null, null]);
    const unnamed = drainAcknowledgments([{ pool: "sim-interactive", role: "drain" }], [ack(1, "d1", 400), { type: "capacity_group.handoff_grant_applied", createdAt: T(500) }]);
    assert.deepEqual([unnamed.drainAppliedEvents, unnamed.everyDrainApplied], [[], false]);
  });
});

describe("handoffDeadlines", () => {
  const prepared = [grant("drain", "sim-interactive", "drain", "source-a", 7, 6_000), grant("staged", "sim-batch", "staged", "source-b", 4, 40_000)];
  const sources: HandoffGrant[] = [{ grantId: "source-a", expiresAt: T(500) }, { grantId: "source-b", expiresAt: T(700) }];
  const successors: HandoffGrant[] = [{ grantId: "drain", expiresAt: T(60_000) }, { grantId: "staged", expiresAt: T(61_000) }];
  const deadlines = (grants: HandoffGrant[], everyDrainApplied: boolean, reportedFallbackDeadline = at(900), preparedEntries = prepared) =>
    handoffDeadlines({ grants, preparedEntries, reportedFallbackDeadline, everyDrainApplied });

  test("after the acknowledgments, the first successor grant to expire carries safety authority", () => {
    assert.deepEqual(deadlines([...sources, ...successors], true), {
      predecessorLeaseDeadline: at(700), successorGrantDeadline: at(60_000), safetyDeadline: at(60_000), safetyDeadlineSource: "prepared_successor_grants" });
    // A successor that is not listed leaves no successor deadline, and nothing else stands in for it.
    assert.deepEqual(deadlines([...sources, successors[0]], true), {
      predecessorLeaseDeadline: at(700), successorGrantDeadline: null, safetyDeadline: null, safetyDeadlineSource: null });
  });

  test("before them, the last replaced lease to expire does, and then what the controller reported", () => {
    assert.deepEqual(deadlines([...sources, ...successors], false), {
      predecessorLeaseDeadline: at(700), successorGrantDeadline: at(60_000), safetyDeadline: at(700), safetyDeadlineSource: "predecessor_leases" });
    assert.deepEqual(deadlines([{ grantId: "source-a", expiresAt: "soon" }, sources[1]], false).predecessorLeaseDeadline, at(700));
    assert.deepEqual(deadlines(successors, false), {
      predecessorLeaseDeadline: null, successorGrantDeadline: at(60_000), safetyDeadline: at(900), safetyDeadlineSource: "controller_fallback" });
    assert.deepEqual(deadlines([], false, Number.NaN), { predecessorLeaseDeadline: null, successorGrantDeadline: null, safetyDeadline: null, safetyDeadlineSource: null });
  });

  test("a handoff that prepared no grants has no deadline of its own", () => {
    assert.deepEqual(deadlines([...sources, ...successors], true, at(900), []), {
      predecessorLeaseDeadline: null, successorGrantDeadline: null, safetyDeadline: null, safetyDeadlineSource: null });
    assert.equal(deadlines([...sources, ...successors], false, at(900), []).safetyDeadlineSource, "controller_fallback");
  });
});

describe("firstBatchAdmissionWindow", () => {
  const observation = { sampleIntervalMs: 500, previousPollStartedAt: T(950), firstObservedAt: T(1_050), admittedCountAtFirstObservation: 1 };
  const window = (appliedCapacity: AppliedCapacity | null, dispatchedAt?: unknown) => firstBatchAdmissionWindow({
    appliedCapacity, batchModel: "batch", providerCounters: dispatchedAt === undefined ? null : { firstRequestReceivedAtEpochMsByModel: { batch: dispatchedAt, other: at(10) } } });

  test("the admission fell between the poll before it and the provider's first request", () => {
    assert.deepEqual(window({ admissionObservation: observation }, at(1_010)), {
      admissionObservation: observation, firstBatchAdmissionNotBeforeAt: at(950), firstBatchAdmissionNotAfterAt: at(1_010), admissionWindowMs: 60,
      firstAdmissionCounterObservedAt: at(1_050), providerDispatchAt: at(1_010) });
    assert.deepEqual(window({ admissionObservation: observation }, String(at(1_020))).firstBatchAdmissionNotAfterAt, at(1_020));
  });

  test("without the provider's time, or when it is later, the first counter reading bounds it", () => {
    for (const dispatchedAt of [undefined, null, at(1_200)]) {
      const result = window({ admissionObservation: observation }, dispatchedAt);
      assert.deepEqual([result.firstBatchAdmissionNotAfterAt, result.admissionWindowMs], [at(1_050), 100]);
    }
    // A provider that received the request before the poll began leaves an interval of no width.
    assert.deepEqual([window({ admissionObservation: observation }, at(900)).firstBatchAdmissionNotAfterAt, window({ admissionObservation: observation }, at(900)).admissionWindowMs], [at(900), 0]);
  });

  test("an interval needs both ends", () => {
    const empty = { admissionObservation: null, firstBatchAdmissionNotBeforeAt: null, firstBatchAdmissionNotAfterAt: null, admissionWindowMs: null,
      firstAdmissionCounterObservedAt: null, providerDispatchAt: null };
    assert.deepEqual(window(null), empty);
    assert.deepEqual(window({}), empty);
    const upperOnly = window({ admissionObservation: { firstObservedAt: T(1_050), previousPollStartedAt: at(950) } });
    assert.deepEqual([upperOnly.firstBatchAdmissionNotBeforeAt, upperOnly.firstBatchAdmissionNotAfterAt, upperOnly.admissionWindowMs], [null, at(1_050), null]);
    const lowerOnly = window({ admissionObservation: { previousPollStartedAt: T(950) } });
    assert.deepEqual([lowerOnly.firstBatchAdmissionNotBeforeAt, lowerOnly.firstBatchAdmissionNotAfterAt, lowerOnly.admissionWindowMs], [at(950), null, null]);
  });
});

describe("admissionOrdering", () => {
  const preparedEntries = [grant("interactive-drain", "sim-interactive", "drain", "interactive-source", 7, 6_000), grant("batch-expand", "sim-batch", "staged", "batch-source", 4, 40_000)];
  const committed = groupEvent(34, "handoff_committed", 27_900, { handoffId: "restore-1" });
  const admitted = (grantId: string, atMs: number) => ({ source: "tyr.stats.tyr.admissionProvenance", complete: true, firstEventsByReplica: [{ admittedAt: T(atMs), grant: { grantId }, port: 8104 }] });
  type Arguments = Parameters<typeof admissionOrdering>[0];
  const ordering = (change: Partial<Arguments> = {}) => admissionOrdering({
    preparedAt: at(27_200), commitAt: at(27_900), firstBatchAdmissionNotBeforeAt: at(27_950), firstBatchAdmissionNotAfterAt: at(28_010),
    preparedEntries, batchPool: "sim-batch", appliedCapacity: null, events: [], committed, ...change });
  const verdict = (change?: Partial<Arguments>) => { const result = ordering(change); return [result.commitBeforeBatchAdmission, result.admissionOrderingStatus]; };

  test("without Tyr's provenance the order is read from where the commit falls against the admission interval", () => {
    assert.deepEqual(ordering(), {
      exactAdmissionProof: { proven: false, violated: false, status: "inconclusive_provenance_unavailable", source: "tyr.stats.tyr.admissionProvenance", firstEvents: [] },
      commitBeforeBatchAdmission: true, admissionOrderingStatus: "proven_after_commit", admissionOrderingProofSource: "tyr.stats.llm.admitted+provider.request_received",
      intervalCommitBeforeBatchAdmission: true, intervalAdmissionOrderingStatus: "proven_after_commit",
    });
    assert.deepEqual(verdict({ commitAt: at(27_950) }), [true, "proven_after_commit"]);
    assert.deepEqual(verdict({ commitAt: at(27_951) }), [null, "inconclusive"]);
    assert.deepEqual(verdict({ commitAt: at(28_010) }), [null, "inconclusive"]);
    assert.deepEqual(verdict({ commitAt: at(28_011) }), [false, "proven_before_commit"]);
    assert.deepEqual(verdict({ commitAt: null }), [null, "inconclusive"]);
    assert.deepEqual(verdict({ firstBatchAdmissionNotBeforeAt: null }), [null, "inconclusive"]);
    assert.deepEqual(verdict({ firstBatchAdmissionNotAfterAt: null, commitAt: at(27_960) }), [null, "unobserved"]);
    assert.deepEqual(verdict({ firstBatchAdmissionNotBeforeAt: null, firstBatchAdmissionNotAfterAt: null, commitAt: null }), [null, "unobserved"]);
  });

  test("Tyr's provenance decides when it is there, and the interval is still reported beside it", () => {
    const proven = ordering({ appliedCapacity: { admissionProvenance: { batch: admitted("batch-expand", 27_930) } }, commitAt: at(28_011) });
    assert.deepEqual([proven.commitBeforeBatchAdmission, proven.admissionOrderingStatus, proven.admissionOrderingProofSource, proven.intervalCommitBeforeBatchAdmission, proven.intervalAdmissionOrderingStatus],
      [true, "proven_after_commit_by_successor_grant", "tyr.stats.tyr.admissionProvenance", false, "proven_before_commit"]);
    assert.deepEqual([proven.exactAdmissionProof.proven, proven.exactAdmissionProof.successorGrantIds], [true, ["batch-expand"]]);
    assert.deepEqual(verdict({ appliedCapacity: { admissionProvenance: { batch: admitted("batch-source", 27_850) } } }), [false, "proven_before_commit_by_predecessor_grant"]);
    assert.deepEqual(verdict({ appliedCapacity: { admissionProvenance: { batch: admitted("some-other-grant", 27_930) } } }), [null, "unobserved"]);
    // An admission before the handoff was prepared is out of scope, and a record that is there but empty proves nothing.
    assert.deepEqual(verdict({ appliedCapacity: { admissionProvenance: { batch: admitted("batch-expand", 27_100) } } }), [null, "unobserved"]);
    assert.deepEqual(verdict({ appliedCapacity: { admissionProvenance: { batch: null } } }), [null, "inconclusive_provenance_unavailable"]);
    assert.deepEqual(verdict({ appliedCapacity: { admissionProvenance: {} } }), [true, "proven_after_commit"]);
    // Only the batch pool's staged grants are successors: with another batch pool named, this handoff staged none.
    assert.deepEqual(verdict({ batchPool: "another-pool", appliedCapacity: { admissionProvenance: { batch: admitted("batch-expand", 27_930) } } }), [null, "unobserved"]);
  });

  test("an admission under a restrictive successor of the staged grant counts for it, from when that successor was prepared", () => {
    const drained = groupEvent(40, "handoff_prepared", 28_500, { handoffId: "shrink", grants: [grant("batch-expand-drain", "sim-batch", "drain", "batch-expand", 3, 30_000)] });
    const underSuccessor = { admissionProvenance: { batch: admitted("batch-expand-drain", 28_600) } };
    const proven = ordering({ appliedCapacity: underSuccessor, events: [drained] });
    assert.deepEqual([proven.commitBeforeBatchAdmission, proven.admissionOrderingStatus], [true, "proven_after_commit_by_successor_grant"]);
    assert.deepEqual(proven.exactAdmissionProof.successorGrantLineage, [{ grantId: "batch-expand-drain", rootGrantId: "batch-expand", notBeforeAt: T(28_500) }]);
    assert.deepEqual(verdict({ appliedCapacity: { admissionProvenance: { batch: admitted("batch-expand-drain", 28_400) } }, events: [drained] }), [null, "inconclusive_successor_lineage_timing"]);
    // Without the commit there is no lineage, so the admission belongs to no grant of this handoff.
    assert.deepEqual(verdict({ appliedCapacity: underSuccessor, events: [drained], committed: null }), [null, "unobserved"]);
  });
});

describe("headroom lent while both pools demand", () => {
  const caps = { maxDemandingConcurrentLend: 2, maxDemandingTokenLend: 10_000 };
  const lent = groupEvent(11, "lending_observed", 10_000, loan([2, 10_000], [2, 10_000], { demandState: "demanding", reason: "headroom" }));
  const idle = groupEvent(12, "lending_observed", 11_000, loan([4, 40_000], [4, 40_000], { demandState: "idle", reason: "idle" }));
  const late = { ...lent, id: 13, createdAt: T(45_001) };

  test("only a capped loan from a demanding lender inside the run counts, and without caps every candidate does", () => {
    assert.deepEqual(demandingHeadroomLending([lent, idle, late], { caps, withinMeasuredRun: inRun, batchPool: "sim-batch" }), [lent]);
    assert.deepEqual(demandingHeadroomLending([lent, idle, late], { caps: null, withinMeasuredRun: () => false, batchPool: "sim-batch" }), [lent, idle, late]);
    assert.deepEqual(demandingHeadroomLending([lent], { caps: { ...caps, maxDemandingConcurrentLend: 1 }, withinMeasuredRun: inRun, batchPool: "sim-batch" }), []);
    assert.deepEqual(demandingHeadroomLending([lent], { caps, withinMeasuredRun: inRun, batchPool: "another-pool" }), []);
    // Slots alone, or tokens alone, are a loan. Amounts that arrive as text are read as numbers.
    const slotsOnly = groupEvent(14, "lending_observed", 10_000, { lenders: [{ pool: "sim-interactive", demandState: "demanding", reason: "headroom", released: { maxConcurrent: 1 } }],
      borrowers: [{ pool: "sim-batch", borrowed: { tokenBudget: 500 } }] });
    assert.deepEqual(demandingHeadroomLending([slotsOnly], { caps, withinMeasuredRun: inRun, batchPool: "sim-batch" }), [slotsOnly]);
    assert.deepEqual(demandingHeadroomLending([{ type: "capacity_group.lending_observed", createdAt: T(10_000), payload: null }], { caps, withinMeasuredRun: inRun, batchPool: "sim-batch" }), []);
  });

  const committed = groupEvent(10, "handoff_committed", 10_000, { handoffId: "lend-1", grants: [
    grant("i-lent", "sim-interactive", "staged", "i-full", 26, 14_000), grant("b-borrowed", "sim-batch", "staged", "b-floor", 6, 50_000)] });
  const sample = { observedAt: T(10_500), interactive: { grants: [{ grantId: "i-lent" }], maxConcurrent: 26, tokenBudget: 14_000 },
    batch: { grants: [{ grantId: "b-borrowed" }], maxConcurrent: 6, tokenBudget: 50_000 } };
  const guarantees = { interactiveConcurrent: 28, interactiveTokens: 24_000, batchConcurrent: 4, batchTokens: 40_000 };
  const correlate = (appliedCapacity: AppliedCapacity | null | undefined, headroomLending: ControllerEvent[] = [lent]) => correlateAppliedCapacity({
    appliedCapacity, headroomLending, events: [committed, lent], appliedTimeline: appliedCapacity?.timeline ?? [], batchPool: "sim-batch", guarantees, withinMeasuredRun: inRun });

  test("the applied-capacity evidence gets a headroom verdict from the grants, and keeps the sampler's own as raw", () => {
    const observation = { controllerEventId: 11, controllerObservedAt: T(10_000), authorityEventId: 10, handoffId: "lend-1",
      source: "latchflo.grant_lineage+tyr.stats.applied_limits", firstObservedAt: T(10_500), interactive: sample.interactive, batch: sample.batch };
    assert.deepEqual(correlate({ timeline: [sample], noAppliedOverallocation: true }), {
      timeline: [sample], noAppliedOverallocation: true, rawHeadroomTransferCandidateObserved: false, rawHeadroomTransferObservation: null,
      observedHeadroomTransfer: true, headroomTransferObservation: observation, headroomTransferCorrelations: [observation] });
    // The sampler saw a transfer in the limits, but no lending event's grants are behind it.
    assert.deepEqual(correlate({ timeline: [sample], observedHeadroomTransfer: true, headroomTransferObservation: "limits" }, []), {
      timeline: [sample], rawHeadroomTransferCandidateObserved: true, rawHeadroomTransferObservation: "limits",
      observedHeadroomTransfer: false, headroomTransferObservation: null, headroomTransferCorrelations: [] });
    assert.equal(correlate({ timeline: [{ ...sample, observedAt: T(9_999) }] })?.observedHeadroomTransfer, false);
    assert.equal(correlate({})?.observedHeadroomTransfer, false);
  });

  test("a run that was not sampled has no applied-capacity evidence to correlate", () => {
    assert.equal(correlate(null), null);
    assert.equal(correlate(undefined), undefined);
  });
});

describe("drainGrantReadiness", () => {
  const drain = grant("interactive-drain", "sim-interactive", "drain", "interactive-source", 7, 6_000);
  const acks = drainAcknowledgments([drain], [ack(1, "interactive-drain", 27_450), ack(2, "interactive-drain", 27_750)]);
  const noAcks = drainAcknowledgments([drain], []);

  test("a drain is ready at the first sample that shows its grant applied and the pool inside the new limits", () => {
    const timeline = [occupancy(27_300, 9, 7_000, "interactive-source"), occupancy(27_460, 8, 6_500), occupancy(27_960, 7, 6_000), occupancy(28_460, 2, 900)];
    assert.deepEqual(drainGrantReadiness([drain], timeline, acks), [{
      grantId: "interactive-drain", instanceId: "tyr-r4", target: { maxConcurrent: 7, tokenBudget: 6_000 }, firstAckAt: T(27_450), lastAckAt: T(27_750), ackEvents: 2,
      firstObservedAppliedAt: T(27_460), firstObservedOccupancyReadyAt: T(27_960), firstObservedOccupancy: { port: 8104, inFlight: 7, inFlightTokens: 6_000 },
    }]);
    // Slots inside the limit are not enough while the tokens in flight are still above theirs.
    assert.equal(drainGrantReadiness([drain], [occupancy(27_460, 7, 6_001)], acks)[0].firstObservedOccupancyReadyAt, null);
  });

  test("a grant that no sample shows, and one that Tyr never acknowledged, are reported as such", () => {
    const [unseen] = drainGrantReadiness([drain], [occupancy(27_460, 1, 1, "another-grant"), { observedAt: T(27_500) }, { observedAt: T(27_600), replicas: [null, { port: 8101 }] }], noAcks);
    assert.deepEqual(unseen, { grantId: "interactive-drain", instanceId: "tyr-r4", target: { maxConcurrent: 7, tokenBudget: 6_000 }, firstAckAt: null, lastAckAt: null, ackEvents: 0,
      firstObservedAppliedAt: null, firstObservedOccupancyReadyAt: null, firstObservedOccupancy: null });
    // A grant without limits is ready only in an empty pool, and a pool that reports no occupancy is read as empty.
    const [bare] = drainGrantReadiness([{ grantId: "bare" }], [{ observedAt: T(1), replicas: [{ interactive: { grants: [{ grantId: "bare" }] } }] }], noAcks);
    assert.deepEqual([bare.instanceId, bare.target, bare.firstObservedOccupancyReadyAt, bare.firstObservedOccupancy],
      [null, { maxConcurrent: 0, tokenBudget: 0 }, T(1), { port: null, inFlight: null, inFlightTokens: null }]);
    assert.deepEqual(drainGrantReadiness([], [occupancy(27_460, 1, 1)], acks), []);
  });
});
