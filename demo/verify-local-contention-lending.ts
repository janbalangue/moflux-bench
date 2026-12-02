/**
 * Part of demo/verify-local-contention.ts: lending episodes, when a lent floor has to be
 * restored, the demand-activity and encroachment primitives, and the demand-return timeline.
 */
import assert from "node:assert/strict";

import { CONTENTION_POLICY } from "./local-contention-lib.ts";
import { classDemandActivity, classEncroachment } from "./local-contention-demand-lib.ts";
import { summarizeLendingEpisodes } from "./local-contention-lending-lib.ts";
import {
  criticalWindowDigest,
  summarizeDemandTransitions,
} from "./local-contention-timeline-lib.ts";
import type { CapacityChecks } from "./verify-local-contention-capacity.ts";
import type { ContentionPhaseSample, ContentionRejectSnapshot } from "../types/local-contention.ts";

/** What the proofs are handed: one series of samples and two lending summaries. */
export type LendingChecks = ReturnType<typeof checkLendingAndRestoration>;

export function checkLendingAndRestoration({ nominal, sampleAt }: Pick<CapacityChecks, "nominal" | "sampleAt">) {
  // ---------------------------------------------------------------------------
  // Lending episodes
  // ---------------------------------------------------------------------------

  const lentFloor = {
    ...nominal.interactive,
    protectedConcurrent: 0,
    protectedInFlightTokens: CONTENTION_POLICY.unlentProtectedTokens.interactive,
  };
  const episodeSeries = [
    sampleAt(0),
    sampleAt(500, { classes: { interactive: { limits: lentFloor } } }),
    sampleAt(1_000, { classes: { interactive: { limits: lentFloor } } }),
    // Demand returns while the floor is still lent.
    sampleAt(1_500, { classes: { interactive: { limits: lentFloor, recentAdmissions: 2 } } }),
    sampleAt(2_000, { classes: { interactive: { limits: lentFloor, inFlight: 1 } } }),
    // Restored.
    sampleAt(3_000, { classes: { interactive: { inFlight: 1 } } }),
  ];
  const episodes = summarizeLendingEpisodes(episodeSeries);
  assert.equal(episodes.lendingEpisodes, 1);
  assert.equal(episodes.restorationEpisodes, 1);
  assert.equal(episodes.unrestoredEpisodes, 0);
  assert.equal(episodes.peakLentConcurrent, 3);
  // Measured from the caller's return, not from the controller's notice.
  assert.equal(episodes.restorationLatencyMsMedian, 1_500);
  assert.equal(episodes.minRetainedTokenFloor, CONTENTION_POLICY.unlentProtectedTokens.interactive);

  const unrestored = summarizeLendingEpisodes(episodeSeries.slice(0, 5));
  assert.equal(unrestored.lendingEpisodes, 1);
  assert.equal(unrestored.unrestoredEpisodes, 1);
  assert.equal(summarizeLendingEpisodes([]).lendingEpisodes, 0);

  // ---------------------------------------------------------------------------
  // Restoration-required semantics
  //
  // The 0.33.2 accounting could report a lending episode with `restoredAtMs` set
  // and `demandReturnedAtMs` null and count it as neither restored nor
  // unrestored. These fixtures pin down each of the four outcomes.
  // ---------------------------------------------------------------------------

  // (a) Lending with no subsequent demand return is NOT restoration-required.
  // The floor came back because the lease rolled over, not because anyone asked.
  const passiveReturn = summarizeLendingEpisodes([
    sampleAt(0),
    sampleAt(500, { classes: { interactive: { limits: lentFloor, demandState: "idle" } } }),
    sampleAt(1_000, { classes: { interactive: { limits: lentFloor, demandState: "idle" } } }),
    sampleAt(1_500, { classes: { interactive: { demandState: "idle" } } }),
  ]);
  assert.equal(passiveReturn.lendingEpisodes, 1);
  assert.equal(
    passiveReturn.restorationRequiredEpisodes,
    0,
    "a lease returning a floor nobody asked for is not a restoration",
  );
  assert.equal(passiveReturn.restorationEpisodes, 0);
  assert.equal(passiveReturn.passiveReturnEpisodes, 1);
  assert.equal(passiveReturn.episodes[0].outcome, "passive-return");
  assert.equal(passiveReturn.restorationLatencyMsMedian, null);

  // (b) Demand returning while capacity is still borrowed IS restoration-required,
  // even when the returning class is refused on every attempt and is therefore
  // never admitted and never in flight. This is the case 0.33.2 could not see:
  // four real seeds, eight lending episodes, zero restoration-required episodes.
  const rejectedOwnerSeries = [
    sampleAt(0),
    sampleAt(500, {
      classes: {
        interactive: { limits: lentFloor, demandState: "idle" },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
    sampleAt(1_000, {
      classes: {
        interactive: {
          limits: lentFloor,
          demandState: "demanding",
          recentRejections: 1,
          inFlight: 0,
          recentAdmissions: 0,
          restorationPending: true,
        },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
    sampleAt(1_500, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1, inFlight: 0, restorationPending: true },
        batch: { inFlight: 4, borrowedConcurrent: 3 },
      },
    }),
    sampleAt(20_000, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1, inFlight: 0 },
        batch: { inFlight: 1, borrowedConcurrent: 0 },
      },
    }),
  ];
  const rejectedOwner = summarizeLendingEpisodes(rejectedOwnerSeries);
  assert.equal(rejectedOwner.restorationRequiredEpisodes, 1);
  assert.equal(rejectedOwner.restorationEpisodes, 1);
  assert.equal(rejectedOwner.unrestoredEpisodes, 0);
  assert.equal(rejectedOwner.passiveReturnEpisodes, 0);
  const rejectedEpisode = rejectedOwner.episodes[0];
  assert.equal(rejectedEpisode.demandReturnedAtMs, 1_000);
  assert.equal(
    rejectedEpisode.demandReturnEvidence,
    "rejection",
    "a refusal is demand; measuring demand by admissions cannot see a class that is never admitted",
  );
  assert.equal(rejectedEpisode.restorationStartedAtMs, 1_000);
  assert.equal(rejectedEpisode.restoredAtMs, 1_500);
  assert.equal(rejectedEpisode.restorationLatencyMs, 500);
  assert.equal(rejectedEpisode.withinRestorationSlo, true);
  assert.equal(rejectedEpisode.lentConcurrentAtDemandReturn, 3);
  assert.equal(rejectedEpisode.borrowedConcurrentAtDemandReturn, 3);
  assert.equal(rejectedEpisode.grandfatheredBorrowersAtDemandReturn, 3);
  assert.equal(rejectedEpisode.outcome, "restored");

  // (c) The grant coming back is not the owner getting its capacity back. The
  // borrowers admitted before the lend hold the pool until they finish, and the
  // occupancy clock is the one a caller feels.
  assert.equal(rejectedEpisode.occupancyRestoredAtMs, 20_000);
  assert.equal(rejectedEpisode.occupancyRestorationLatencyMs, 19_000);
  assert.equal(
    rejectedEpisode.occupancyWithinRestorationSlo,
    false,
    "a 19 s wait against a 15 s objective is a breach even when the grant returned in 500 ms",
  );
  assert.equal(rejectedOwner.occupancyRestorationSloBreaches, 1);
  assert.equal(rejectedOwner.restorationSloBreaches, 0);

  // (d) Demand returned and the floor never came back: unrestored, and the
  // distinction from (a) is exactly whether anyone was asking.
  const neverRestored = summarizeLendingEpisodes(rejectedOwnerSeries.slice(0, 3));
  assert.equal(neverRestored.restorationRequiredEpisodes, 1);
  assert.equal(neverRestored.unrestoredEpisodes, 1);
  assert.equal(neverRestored.episodes[0].outcome, "unrestored");

  // The four outcomes partition the episodes, always.
  for (const summary of [passiveReturn, rejectedOwner, neverRestored, episodes]) {
    assert.equal(
      summary.restorationEpisodes +
        summary.unrestoredEpisodes +
        summary.passiveReturnEpisodes +
        summary.openAtEndOfRunEpisodes,
      summary.lendingEpisodes,
      "every lending episode must land in exactly one outcome",
    );
  }

  // A lend that is still open when sampling stops is reported as open, not
  // inferred to have been restored and not counted as a failure.
  const openAtEnd = summarizeLendingEpisodes([
    sampleAt(0),
    sampleAt(500, { classes: { interactive: { limits: lentFloor, demandState: "idle" } } }),
  ]);
  assert.equal(openAtEnd.openAtEndOfRunEpisodes, 1);
  assert.equal(openAtEnd.restorationRequiredEpisodes, 0);
  assert.equal(openAtEnd.unrestoredEpisodes, 0);

  // ---------------------------------------------------------------------------
  // Demand activity and encroachment primitives
  // ---------------------------------------------------------------------------

  assert.equal(classDemandActivity(null).active, false);
  assert.equal(classDemandActivity({ demandState: "idle" }).active, false);
  assert.equal(classDemandActivity({ demandState: "demanding" }).active, true);
  // `protected` is a class still holding its floor. Folding it into `idle` would
  // let a demand episode re-baseline its grandfathered borrowers at every lull.
  assert.equal(classDemandActivity({ demandState: "protected" }).active, true);
  assert.equal(classDemandActivity({ recentRejections: 1 }).reason, "rejection");
  assert.equal(classDemandActivity({ inFlight: 2 }).reason, "in-flight");
  assert.equal(classDemandActivity({ restorationPending: true }).reason, "restoration-pending");
  assert.equal(classDemandActivity({}).active, false);

  // Encroachment is occupancy above a class's own NOMINAL floor. Batch running
  // one request is inside its own floor no matter what its applied floor says.
  assert.equal(
    classEncroachment(
      sampleAt(0, {
        classes: { batch: { limits: { ...nominal.batch, protectedConcurrent: 0 }, inFlight: 1 } },
      }),
      "batch",
    ),
    0,
  );
  assert.equal(
    classEncroachment(sampleAt(0, { classes: { batch: { inFlight: 4 } } }), "batch"),
    3,
  );

  // ---------------------------------------------------------------------------
  // Demand-return timeline: the seven questions, answerable from the summary
  // ---------------------------------------------------------------------------

  const timelineSamples = [
    ...[50_000, 55_000, 59_750].map((offsetMs) =>
      sampleAt(offsetMs, {
        classes: {
          interactive: { limits: lentFloor, demandState: "idle", releasedConcurrent: 3 },
          batch: { inFlight: 4, borrowedConcurrent: 3, admitted: 41 },
        },
      }),
    ),
    sampleAt(60_750, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1, restorationPending: true },
        batch: { inFlight: 4, borrowedConcurrent: 3, admitted: 41 },
      },
    }),
    sampleAt(70_000, {
      classes: {
        interactive: { demandState: "demanding", recentRejections: 1 },
        batch: { inFlight: 4, borrowedConcurrent: 3, admitted: 41 },
      },
    }),
    sampleAt(91_000, {
      classes: {
        interactive: { demandState: "idle" },
        batch: { inFlight: 1, borrowedConcurrent: 0, admitted: 41 },
      },
    }),
  ];
  const timelineTrace = { entries: [{ class: "interactive", arrivalMs: 60_528.8 }] };
  const timeline = summarizeDemandTransitions({
    samples: timelineSamples,
    trace: timelineTrace,
    loadgenSummary: {
      startedAtEpochMs: 1_000,
      config: { interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000 },
      classes: {
        interactive: {
          localRejectSnapshots: [{ rejectedAtMs: 60_548.6 }],
          phaseSamples: [],
        },
      },
    },
    startedAtEpochMs: 1_000,
  });
  assert.equal(timeline.loadgenSkewMs, 0);
  assert.equal(timeline.generatorResumedAtMs, 60_528.8, "Q1: the trace says when the workload asked");
  assert.equal(timeline.tyrFirstDecisionAtMs, 60_548.6, "Q2: Tyr's first decision, refusal included");
  assert.equal(timeline.tyrFirstDecisionWasRejection, true);
  assert.equal(timeline.benchmarkMarkedActiveAtMs, 60_750, "Q3: the sampled grid");
  assert.equal(timeline.benchmarkMarkedActiveEvidence, "rejection");
  assert.equal(timeline.capacityLentAtMark, false, "Q4: the grant had already returned");
  assert.equal(timeline.borrowerEncroachmentAtMark, 3, "Q5: batch still held three of its slots");
  assert.equal(timeline.borrowerAdmissionsDuringResumeWindow, 0, "Q6: no new borrowing");
  assert.equal(timeline.newBorrowingDuringResumeWindow, false);
  assert.equal(
    timeline.restorationWasNeeded,
    true,
    "the grant was whole at the mark, but batch was still holding three of interactive's slots",
  );
  assert.equal(timeline.restorationStartedAtMs, 60_750, "Q7: when restoration began");

  // An admission is observed at its response headers, not its completion. The
  // fixed-burst-v2 seed-3 pilot reported 62_340.7 (completion) for a request
  // Tyr had admitted before its 60_158 stats sample.
  const decisionAt = (phaseSamples: ContentionPhaseSample[], localRejectSnapshots: ContentionRejectSnapshot[] = []) => summarizeDemandTransitions({
    samples: timelineSamples,
    trace: timelineTrace,
    loadgenSummary: {
      config: { interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000 },
      classes: { interactive: { localRejectSnapshots, phaseSamples } },
    },
  });
  const admitted = { arrivalMs: 60_000, responseHeadersAtMs: 60_110.4, completedAtMs: 62_340.7 };
  assert.equal(decisionAt([admitted]).tyrFirstDecisionAtMs, 60_110.4, "Q2: an admission is seen at its headers");
  assert.equal(decisionAt([admitted]).tyrFirstDecisionWasRejection, false);
  assert.equal(
    decisionAt([admitted], [{ rejectedAtMs: 61_000 }]).tyrFirstDecisionAtMs,
    60_110.4,
    "an admission that completes after a later refusal still came first",
  );
  assert.equal(decisionAt([admitted], [{ rejectedAtMs: 61_000 }]).tyrFirstDecisionWasRejection, false);
  // Summaries without header offsets must not fall back to completion.
  const headerless = { arrivalMs: 60_000, completedAtMs: 62_340.7 };
  assert.equal(decisionAt([headerless]).tyrFirstDecisionAtMs, null, "an unobserved admission is unknown");
  assert.equal(
    decisionAt([headerless], [{ rejectedAtMs: 61_000 }]).tyrFirstDecisionAtMs,
    null,
    "a refusal is not first when an earlier arrival's admission time is unknown",
  );
  assert.equal(
    decisionAt([{ ...headerless, arrivalMs: 61_500 }], [{ rejectedAtMs: 61_000 }]).tyrFirstDecisionAtMs,
    61_000,
    "an admission arriving after the refusal cannot precede it",
  );

  // A class whose floor is whole and unencroached at the mark never had to wait,
  // and no restoration event may be manufactured for it.
  const nothingToRestore = summarizeDemandTransitions({
    samples: [
      sampleAt(59_750, { classes: { interactive: { demandState: "idle" }, batch: { inFlight: 1 } } }),
      sampleAt(60_750, {
        classes: {
          interactive: { demandState: "demanding", inFlight: 1 },
          batch: { inFlight: 1 },
        },
      }),
    ],
    trace: timelineTrace,
  });
  assert.equal(nothingToRestore.benchmarkMarkedActiveAtMs, 60_750);
  assert.equal(nothingToRestore.capacityLentAtMark, false);
  assert.equal(nothingToRestore.borrowerEncroachmentAtMark, 0);
  assert.equal(nothingToRestore.restorationWasNeeded, false);
  assert.equal(
    nothingToRestore.restorationStartedAtMs,
    null,
    "a grant sitting at its nominal allocation is not a restoration event",
  );
  assert.equal(timeline.floorRestoredAtMs, 60_750);
  assert.equal(timeline.occupancyRestoredAtMs, 91_000);
  assert.equal(timeline.floorRestorationLatencyMs, 0);
  assert.equal(timeline.occupancyRestorationLatencyMs, 30_250);
  assert.deepEqual(timeline.resumeWindow, { admitted: 0, rejected: 0, maxInFlight: 0 });

  // An unknown epoch must not be aligned by assumption.
  assert.equal(
    summarizeDemandTransitions({ samples: timelineSamples, trace: timelineTrace }).loadgenSkewMs,
    null,
  );
  assert.equal(
    summarizeDemandTransitions({ samples: timelineSamples, trace: timelineTrace })
      .generatorResumedAtSamplerMs,
    null,
  );

  // The 50-70 s interval is retained as a deduplicated digest with both borders.
  const digest = criticalWindowDigest(timelineSamples, { fromMs: 50_000, toMs: 70_000 });
  assert.equal(digest.fromMs, 50_000);
  assert.equal(digest.toMs, 70_000);
  assert.equal(digest.samples, 4);
  assert.ok(digest.retained >= 2 && digest.retained <= digest.samples);
  assert.equal(digest.series[0].atMs, 50_000);
  assert.equal(digest.series[digest.series.length - 1].atMs, 60_750);
  assert.equal(digest.series[0].poolTokenBudget, 4_000);
  assert.equal(
    digest.series[0].classes.interactive.protectedInFlightTokens,
    lentFloor.protectedInFlightTokens,
  );
  assert.equal(digest.series[0].classes.interactive.inFlightTokens, 0);
  assert.equal(digest.series[0].classes.interactive.demandActive, false);
  assert.equal(digest.series[digest.series.length - 1].classes.interactive.demandActive, true);
  assert.equal(digest.series[digest.series.length - 1].classes.batch.encroachment, 3);
  return { episodeSeries, passiveReturn, neverRestored };
}
