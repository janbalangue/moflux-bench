import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { summarizeClassHandoffSafety, summarizeLendingEpisodes } from "../demo/local-contention-lending-lib.ts";
import type { ManagedClassSample } from "../types/arm-telemetry.ts";
import type { ControllerEvent } from "../types/grant-lineage.ts";
import { LENT_FLOOR, RUN_START, at, handoffEvents, leaseGapAt, sampleAt } from "./contention-support.ts";

const BORROWING: ManagedClassSample = { inFlight: 4, borrowedConcurrent: 3 };
const ASKING: ManagedClassSample = { recentRejections: 1, demandState: "demanding" };

/** A lend at 30 s, the owner back at 60 s, the grant back at 60.5 s, and the last borrower gone at 76 s. */
const restoredRun = () => [
  sampleAt(0),
  sampleAt(30_000, { interactive: LENT_FLOOR, batch: { inFlight: 3, borrowedConcurrent: 2 } }),
  sampleAt(60_000, { interactive: { ...LENT_FLOOR, ...ASKING, releasedConcurrent: 3 }, batch: BORROWING }),
  sampleAt(60_250, { interactive: { ...LENT_FLOOR, ...ASKING, releasedConcurrent: 3, restorationPending: true }, batch: BORROWING }),
  sampleAt(60_500, { interactive: ASKING, batch: BORROWING }),
  sampleAt(76_000, { interactive: { inFlight: 2, demandState: "demanding" }, batch: { inFlight: 1 } }),
];

describe("summarizeLendingEpisodes", () => {
  test("a floor that is never lent has no episodes", () => {
    const none = summarizeLendingEpisodes([sampleAt(0), sampleAt(250)]);
    assert.deepEqual(none, {
      samples: 2, lendingEpisodes: 0, restorationRequiredEpisodes: 0, restorationEpisodes: 0, unrestoredEpisodes: 0, passiveReturnEpisodes: 0, openAtEndOfRunEpisodes: 0,
      restorationSloMs: 15_000, restorationLatencyMsMedian: null, restorationLatencyMsMax: null, restorationSloBreaches: 0,
      occupancyRestorationLatencyMsMedian: null, occupancyRestorationLatencyMsMax: null, occupancyRestorationSloBreaches: 0,
      peakLentConcurrent: 0, peakBorrowedConcurrent: 0, minRetainedTokenFloor: null, episodes: [],
    });
    assert.ok(Object.isFrozen(none) && Object.isFrozen(none.episodes));
    assert.equal(summarizeLendingEpisodes([]).samples, 0);
  });

  test("an episode carries both when the grant came back and when the owner could use it", () => {
    const summary = summarizeLendingEpisodes(restoredRun());
    assert.deepEqual(summary.episodes, [{
      lentAtMs: 30_000, lentConcurrent: 3, lentTokens: 1_200, retainedTokenFloor: 1_200,
      demandReturnedAtMs: 60_000, demandReturnEvidence: "rejection", restorationStartedAtMs: 60_250, restoredAtMs: 60_500, occupancyRestoredAtMs: 76_000,
      lentConcurrentAtDemandReturn: 3, borrowedConcurrentAtDemandReturn: 3, encroachmentAtDemandReturn: 3, grandfatheredBorrowersAtDemandReturn: 3,
      restorationRequired: true, restorationLatencyMs: 500, occupancyRestorationLatencyMs: 16_000,
      // The grant was back in half a second. The owner waited sixteen for the borrowers to finish.
      withinRestorationSlo: true, occupancyWithinRestorationSlo: false, outcome: "restored",
    }]);
    assert.deepEqual([summary.lendingEpisodes, summary.restorationRequiredEpisodes, summary.restorationEpisodes, summary.unrestoredEpisodes, summary.passiveReturnEpisodes,
      summary.openAtEndOfRunEpisodes], [1, 1, 1, 0, 0, 0]);
    assert.deepEqual([summary.restorationLatencyMsMedian, summary.restorationLatencyMsMax, summary.restorationSloBreaches], [500, 500, 0]);
    assert.deepEqual([summary.occupancyRestorationLatencyMsMedian, summary.occupancyRestorationLatencyMsMax, summary.occupancyRestorationSloBreaches], [16_000, 16_000, 1]);
    assert.deepEqual([summary.peakLentConcurrent, summary.peakBorrowedConcurrent, summary.minRetainedTokenFloor], [3, 3, 1_200]);
    assert.ok(Object.isFrozen(summary.episodes[0]));
  });

  test("a restoration starts when the controller says so or withdraws part of what it released", () => {
    const withdrawn = restoredRun();
    withdrawn[2] = sampleAt(60_000, { interactive: { ...LENT_FLOOR, ...ASKING, releasedConcurrent: 2 }, batch: BORROWING });
    assert.equal(summarizeLendingEpisodes(withdrawn).episodes[0].restorationStartedAtMs, 60_000);
  });

  test("the objective is the policy's unless the caller gives one", () => {
    const strict = summarizeLendingEpisodes(restoredRun(), { restorationSloMs: 250 });
    assert.deepEqual([strict.restorationSloMs, strict.restorationSloBreaches, strict.episodes[0].withinRestorationSlo], [250, 1, false]);
    const lenient = summarizeLendingEpisodes(restoredRun(), { restorationSloMs: 20_000 });
    assert.deepEqual([lenient.occupancyRestorationSloBreaches, lenient.episodes[0].occupancyWithinRestorationSlo], [0, true]);
    assert.equal(summarizeLendingEpisodes(restoredRun(), { restorationSloMs: Number.NaN }).restorationSloMs, 15_000);
  });

  test("a floor that comes back with no demand behind it is a passive return, never a restoration", () => {
    const summary = summarizeLendingEpisodes([sampleAt(0), sampleAt(30_000, { interactive: LENT_FLOOR }), sampleAt(45_000)]);
    assert.deepEqual([summary.lendingEpisodes, summary.restorationRequiredEpisodes, summary.restorationEpisodes, summary.passiveReturnEpisodes], [1, 0, 0, 1]);
    const [episode] = summary.episodes;
    assert.deepEqual([episode.outcome, episode.restorationRequired, episode.restoredAtMs, episode.occupancyRestoredAtMs, episode.restorationLatencyMs, episode.withinRestorationSlo,
      episode.occupancyWithinRestorationSlo], ["passive-return", false, 45_000, 45_000, null, null, null]);
    assert.equal(summary.restorationLatencyMsMedian, null);
  });

  test("an episode still open when sampling stops is reported open, with or without its owner asking", () => {
    const open = summarizeLendingEpisodes([sampleAt(30_000, { interactive: LENT_FLOOR }), sampleAt(31_000, { interactive: LENT_FLOOR })]);
    assert.deepEqual([open.openAtEndOfRunEpisodes, open.unrestoredEpisodes, open.episodes[0].outcome, open.episodes[0].restoredAtMs], [1, 0, "open-at-end-of-run", null]);
    const unrestored = summarizeLendingEpisodes([sampleAt(30_000, { interactive: LENT_FLOOR }), sampleAt(60_000, { interactive: { ...LENT_FLOOR, ...ASKING }, batch: BORROWING })]);
    assert.deepEqual([unrestored.openAtEndOfRunEpisodes, unrestored.unrestoredEpisodes, unrestored.restorationRequiredEpisodes, unrestored.restorationEpisodes],
      [0, 1, 1, 0]);
    assert.deepEqual([unrestored.episodes[0].outcome, unrestored.episodes[0].demandReturnedAtMs, unrestored.episodes[0].restorationLatencyMs], ["unrestored", 60_000, null]);
  });

  test("a floor can be lent a second time, and each lend is its own episode", () => {
    const summary = summarizeLendingEpisodes([
      sampleAt(10_000, { interactive: LENT_FLOOR }), sampleAt(20_000),
      sampleAt(30_000, { interactive: { limits: { protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 1_800, maxInFlightTokens: 4_000 } } }), sampleAt(40_000),
    ]);
    assert.deepEqual(summary.episodes.map((episode) => [episode.lentAtMs, episode.lentConcurrent, episode.lentTokens, episode.retainedTokenFloor, episode.restoredAtMs]),
      [[10_000, 3, 1_200, 1_200, 20_000], [30_000, 2, 600, 1_800, 40_000]]);
    assert.deepEqual([summary.passiveReturnEpisodes, summary.peakLentConcurrent, summary.minRetainedTokenFloor], [2, 3, 1_200]);
  });

  test("samples are read in time order, and a lease gap or a sample without the interactive class is passed over", () => {
    const shuffled = [...restoredRun()].reverse();
    assert.deepEqual(summarizeLendingEpisodes(shuffled).episodes, summarizeLendingEpisodes(restoredRun()).episodes);
    const gapped = [...restoredRun(), leaseGapAt(45_000), { offsetMs: 46_000, pool: { maxConcurrent: 4 }, classes: { batch: {} } }];
    const summary = summarizeLendingEpisodes(gapped);
    // A gap is the absence of a grant, not a decision to lend, so it neither opens nor closes an episode.
    assert.deepEqual([summary.samples, summary.lendingEpisodes], [8, 1]);
    assert.deepEqual(summary.episodes, summarizeLendingEpisodes(restoredRun()).episodes);
  });

  test("lending is measured against the nominal grant the caller gives", () => {
    const nominalGrant = {
      interactive: { protectedConcurrent: 6, maxConcurrent: 8, protectedInFlightTokens: 49_152, maxInFlightTokens: 65_536 },
      batch: { protectedConcurrent: 2, maxConcurrent: 8, protectedInFlightTokens: 16_384, maxInFlightTokens: 65_536 },
    };
    // Against a floor of six, the benchmark's nominal three is itself a lend of three slots.
    const summary = summarizeLendingEpisodes([sampleAt(0), sampleAt(250)], { nominalGrant });
    assert.deepEqual([summary.lendingEpisodes, summary.openAtEndOfRunEpisodes, summary.peakLentConcurrent], [1, 1, 3]);
    assert.deepEqual([summary.episodes[0].lentConcurrent, summary.episodes[0].lentTokens], [3, 46_752]);
  });
});

const POOL = "local-moflux";
const event = (id: number, type: string, offsetMs: number, more: Partial<ControllerEvent> = {}): ControllerEvent =>
  ({ id, type: `admission_class.${type}`, createdAt: at(offsetMs), entityId: POOL, ...more });

describe("summarizeClassHandoffSafety", () => {
  test("a handoff committed after its drain grant was acknowledged is safe", () => {
    const safety = summarizeClassHandoffSafety(handoffEvents("h1", POOL, 60_000), POOL, { startedAtMs: RUN_START });
    assert.deepEqual(safety, {
      events: 3, eventWindow: null, prepared: 1, committed: 1, grantApplied: 1, aborted: 0, abortReasons: {},
      committedWithoutAck: 0, unsafeHandoffs: 0, indeterminateHandoffs: 0, proofComplete: true,
      timelines: [{
        handoffId: "h1", status: "safe", preparedAt: at(60_000), preparedOffsetMs: 60_000,
        requiredDrainGrantIds: ["h1-drain"], drainGrantAcks: [{ grantId: "h1-drain", firstAckAt: at(60_040), firstAckOffsetMs: 60_040 }],
        allRequiredAcks: true, ackBarrierAt: at(60_040), ackBarrierOffsetMs: 60_040, committedAt: at(60_080), committedOffsetMs: 60_080,
        abortedAt: null, abortedOffsetMs: null, commitAfterAckBarrier: true,
      }],
    });
    assert.ok(Object.isFrozen(safety) && Object.isFrozen(safety.timelines) && Object.isFrozen(safety.timelines[0]) && Object.isFrozen(safety.timelines[0].drainGrantAcks[0]));
  });

  test("a missing arm start is read as the epoch, so an offset is then the instant's wall-clock time", () => {
    // The runners always pass the start. An instant that is missing has no offset either way.
    const [timeline] = summarizeClassHandoffSafety(handoffEvents("h1", POOL, 60_000), POOL).timelines;
    assert.deepEqual([timeline.preparedAt, timeline.preparedOffsetMs, timeline.committedOffsetMs, timeline.drainGrantAcks[0].firstAckOffsetMs, timeline.abortedOffsetMs],
      [at(60_000), RUN_START + 60_000, RUN_START + 60_080, RUN_START + 60_040, null]);
    const unparsed = summarizeClassHandoffSafety([{ id: 1, type: "admission_class.handoff_prepared", createdAt: "not a time", entityId: POOL }], POOL, { startedAtMs: RUN_START });
    assert.deepEqual([unparsed.timelines[0].preparedAt, unparsed.timelines[0].preparedOffsetMs], ["not a time", null]);
    const textStart = summarizeClassHandoffSafety(handoffEvents("h1", POOL, 60_000), POOL, { startedAtMs: Number.NaN });
    assert.equal(textStart.timelines[0].preparedOffsetMs, null);
  });

  test("an aborted handoff is the safe outcome, counted by its reason", () => {
    const safety = summarizeClassHandoffSafety([
      event(1, "handoff_prepared", 0, { payload: { handoffId: "a", grants: [{ grantId: "a-drain", role: "drain" }] } }),
      event(2, "handoff_aborted", 50, { payload: { handoffId: "a", reason: "source_lease_expired" } }),
      event(3, "handoff_prepared", 100, { payload: { handoffId: "b", grants: [] } }),
      event(4, "handoff_aborted", 150, { payload: { handoffId: "b" } }),
      event(5, "handoff_prepared", 200, { payload: { handoffId: "c", grants: [] } }),
    ], POOL);
    assert.deepEqual(safety.timelines.map((timeline) => [timeline.handoffId, timeline.status, timeline.abortedAt]), [["a", "aborted_safe", at(50)], ["b", "aborted_safe", at(150)], ["c", "open", null]]);
    assert.deepEqual([safety.aborted, safety.abortReasons, safety.unsafeHandoffs, safety.proofComplete], [2, { source_lease_expired: 1, unattributed: 1 }, 0, true]);
    assert.ok(Object.isFrozen(safety.abortReasons));
  });

  test("a commit whose drain grant was never acknowledged, or acknowledged only afterward, is unsafe", () => {
    const [prepared, acknowledged, committed] = handoffEvents("h1", POOL, 0);
    const unacknowledged = summarizeClassHandoffSafety([prepared, committed], POOL);
    assert.deepEqual([unacknowledged.timelines[0].status, unacknowledged.unsafeHandoffs, unacknowledged.committedWithoutAck, unacknowledged.timelines[0].allRequiredAcks,
      unacknowledged.timelines[0].commitAfterAckBarrier], ["unsafe_commit_without_ack", 1, 1, false, false]);
    const late = summarizeClassHandoffSafety([prepared, { ...acknowledged, createdAt: at(120) }, committed], POOL);
    assert.deepEqual([late.timelines[0].status, late.unsafeHandoffs, late.timelines[0].allRequiredAcks, late.timelines[0].commitAfterAckBarrier], ["unsafe_commit_before_ack", 1, true, false]);
  });

  test("evidence missing from a truncated event window is inconclusive, never safe and never unsafe", () => {
    const [, , committed] = handoffEvents("h1", POOL, 0);
    const window = { limit: 1_000, returned: 1_000, completeForArm: false };
    const truncated = summarizeClassHandoffSafety([committed], POOL, { eventWindow: window });
    assert.deepEqual([truncated.timelines[0].status, truncated.indeterminateHandoffs, truncated.unsafeHandoffs, truncated.proofComplete], ["indeterminate_event_window", 1, 0, false]);
    assert.deepEqual(truncated.eventWindow, window);
    assert.ok(Object.isFrozen(truncated.eventWindow) && truncated.eventWindow !== window);
    // The same commit in a window known to be complete has no excuse.
    const complete = summarizeClassHandoffSafety([committed], POOL, { eventWindow: { ...window, completeForArm: true } });
    assert.deepEqual([complete.timelines[0].status, complete.unsafeHandoffs, complete.timelines[0].preparedAt], ["unsafe_commit_without_ack", 1, null]);
    // An acknowledgment that came after the commit is not excused by the window either.
    const [prepared, acknowledged] = handoffEvents("h1", POOL, 0);
    const late = summarizeClassHandoffSafety([prepared, { ...acknowledged, createdAt: at(120) }, committed], POOL, { eventWindow: window });
    assert.equal(late.timelines[0].status, "unsafe_commit_before_ack");
  });

  test("a handoff that prepared no drain grant needs no acknowledgment", () => {
    const safety = summarizeClassHandoffSafety([
      event(1, "handoff_prepared", 0, { payload: { handoffId: "h", grants: [{ grantId: "staged", role: "staged" }] } }),
      event(2, "handoff_committed", 10, { payload: { handoffId: "h" } }),
    ], POOL);
    assert.deepEqual([safety.timelines[0].status, safety.timelines[0].requiredDrainGrantIds, safety.timelines[0].allRequiredAcks, safety.timelines[0].commitAfterAckBarrier,
      safety.timelines[0].ackBarrierAt], ["safe", [], true, true, null]);
  });

  test("only the first acknowledgment of a required drain grant counts, wherever the event names the grant", () => {
    const safety = summarizeClassHandoffSafety([
      event(1, "handoff_prepared", 0, { payload: { handoffId: "h", grants: [{ grantId: "d1", role: "drain" }, { grantId: "d2", role: "drain" }, { role: "drain" }] } }),
      event(2, "handoff_grant_applied", 30, { entityId: "d1", payload: { pool: POOL, handoffId: "h" } }),
      event(3, "handoff_grant_applied", 20, { entityId: "d1", payload: { pool: POOL, handoffId: "h" } }),
      event(4, "handoff_grant_applied", 40, { entityId: null, payload: { pool: POOL, handoffId: "h", grantId: "d2" } }),
      event(5, "handoff_grant_applied", 10, { entityId: "other", payload: { pool: POOL, handoffId: "h" } }),
      event(6, "handoff_grant_applied", 15, { entityId: null, payload: { pool: POOL, handoffId: "h" } }),
      event(7, "handoff_committed", 50, { payload: { handoffId: "h" } }),
    ], POOL, { startedAtMs: RUN_START });
    const [timeline] = safety.timelines;
    assert.deepEqual(timeline.drainGrantAcks, [{ grantId: "d1", firstAckAt: at(20), firstAckOffsetMs: 20 }, { grantId: "d2", firstAckAt: at(40), firstAckOffsetMs: 40 }]);
    assert.deepEqual([timeline.status, timeline.ackBarrierAt, safety.grantApplied], ["safe", at(40), 5]);
  });

  test("events of other pools and other kinds are left out, and events at one instant are ordered by id", () => {
    const safety = summarizeClassHandoffSafety([
      event(9, "handoff_committed", 0, { payload: { handoffId: "h" } }),
      event(8, "handoff_grant_applied", 0, { entityId: "h-drain", payload: { pool: POOL, handoffId: "h" } }),
      event(7, "handoff_prepared", 0, { entityId: "group", payload: { pool: POOL, handoffId: "h", grants: [{ grantId: "h-drain", role: "drain" }] } }),
      event(1, "handoff_prepared", 0, { entityId: "local-static", payload: { handoffId: "elsewhere" } }),
      { id: 2, type: "capacity_group.rebalanced", createdAt: at(0), entityId: POOL },
    ], POOL);
    assert.deepEqual([safety.events, safety.prepared, safety.timelines.map((timeline) => [timeline.handoffId, timeline.status])], [3, 1, [["h", "safe"]]]);
  });

  test("an event that names no handoff is a handoff of its own", () => {
    const safety = summarizeClassHandoffSafety([event(4, "handoff_committed", 0), event(5, "handoff_committed", 10, { payload: { pool: POOL } })], POOL);
    assert.deepEqual(safety.timelines.map((timeline) => [timeline.handoffId, timeline.status]), [["missing:4", "unsafe_commit_without_ack"], ["missing:5", "unsafe_commit_without_ack"]]);
    assert.equal(safety.unsafeHandoffs, 2);
  });

  test("no events, or a log that could not be read as a list, is no handoffs", () => {
    for (const events of [[], null, undefined]) {
      const safety = summarizeClassHandoffSafety(events, POOL);
      assert.deepEqual([safety.events, safety.timelines, safety.unsafeHandoffs, safety.proofComplete], [0, [], 0, true]);
    }
  });
});
