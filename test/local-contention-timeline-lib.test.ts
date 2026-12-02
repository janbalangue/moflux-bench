import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { criticalWindowDigest, summarizeDemandTransitions } from "../demo/local-contention-timeline-lib.ts";
import type { ManagedClassSample, DemandReturn } from "../types/arm-telemetry.ts";
import type { ContentionLoadClass } from "../types/local-contention.ts";
import { LENT_FLOOR, RUN_START, leaseGapAt, sampleAt } from "./contention-support.ts";

const TRACE = { entries: [
  { class: "interactive", arrivalMs: 1_000 }, { class: "batch", arrivalMs: 30_000 }, { class: "interactive", arrivalMs: 61_500 },
  { class: "interactive", arrivalMs: 60_200 }, { class: "interactive", arrivalMs: "x" }, { class: "batch", arrivalMs: 60_100 },
] };

/** A load summary whose generator started 120 ms after the sampler. */
const loadgen = (interactive: ContentionLoadClass = {}) => ({
  startedAtEpochMs: RUN_START + 120,
  config: { interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000 },
  classes: { interactive: {
    localRejectSnapshots: [{ rejectedAtMs: 60_260 }, { rejectedAtMs: 59_000 }, null],
    phaseSamples: [{ arrivalMs: 1_000, responseHeadersAtMs: 1_100 }, { arrivalMs: 61_500, responseHeadersAtMs: 61_700 }],
    ...interactive,
  } },
});

const asking: ManagedClassSample = { demandState: "demanding", recentRejections: 1 };
/** Interactive goes quiet, its floor is lent, and it returns at 60.25 s to find batch holding all four slots. */
const samples = () => [
  sampleAt(0, { batch: { admitted: 0 } }),
  sampleAt(30_000, { interactive: LENT_FLOOR, batch: { inFlight: 3, admitted: 3, borrowedConcurrent: 2 } }),
  sampleAt(59_750, { interactive: LENT_FLOOR, batch: { inFlight: 4, admitted: 4, borrowedConcurrent: 3 } }),
  sampleAt(60_250, { interactive: { ...LENT_FLOOR, ...asking, restorationPending: true, admitted: 5, rejected: 1 }, batch: { inFlight: 4, admitted: 4, borrowedConcurrent: 3 } }),
  sampleAt(60_500, { interactive: { ...asking, admitted: 5, rejected: 2 }, batch: { inFlight: 4, admitted: 4, borrowedConcurrent: 3 } }),
  sampleAt(70_000, { interactive: { inFlight: 3, admitted: 9, rejected: 6, demandState: "demanding" }, batch: { inFlight: 1, admitted: 4 } }),
  sampleAt(86_000, { interactive: { demandState: "idle", admitted: 9, rejected: 6 }, batch: { inFlight: 2, admitted: 6, borrowedConcurrent: 1 } }),
];
const timeline = (change: Parameters<typeof summarizeDemandTransitions>[0] = {}) =>
  summarizeDemandTransitions({ samples: samples(), trace: TRACE, loadgenSummary: loadgen(), startedAtEpochMs: RUN_START, ...change });

describe("summarizeDemandTransitions", () => {
  test("puts the generator's, Tyr's and the sampler's view of the demand return on one clock", () => {
    const result = timeline();
    assert.deepEqual(result, {
      admissionClass: "interactive",
      resumeWindowMs: { fromMs: 60_000, toMs: 85_000 },
      loadgenSkewMs: 120,
      timebase: "Sampler offsets are milliseconds from the arm's measured start. Generator-side instants are shifted by loadgenSkewMs onto the same origin; " +
        "when that skew is unknown they are reported as null rather than aligned by assumption.",
      generatorResumedAtMs: 60_200,
      generatorResumedAtSamplerMs: 60_320,
      tyrFirstDecisionAtMs: 60_260,
      tyrFirstDecisionAtSamplerMs: 60_380,
      tyrFirstDecisionWasRejection: true,
      benchmarkMarkedActiveAtMs: 60_250,
      benchmarkMarkedActiveEvidence: "rejection",
      capacityLentAtMark: true,
      lentConcurrentAtMark: 3,
      appliedProtectedConcurrentAtMark: 0,
      borrowerAtMark: "batch",
      borrowedConcurrentAtMark: 3,
      borrowerEncroachmentAtMark: 3,
      lastBorrowerAdmissionBeforeMarkAtMs: 59_750,
      borrowerAdmissionsDuringResumeWindow: 0,
      newBorrowingDuringResumeWindow: false,
      lastBorrowerAdmissionAtMs: 86_000,
      restorationWasNeeded: true,
      restorationStartedAtMs: 60_250,
      floorRestoredAtMs: 60_500,
      occupancyRestoredAtMs: 70_000,
      floorRestorationLatencyMs: 250,
      occupancyRestorationLatencyMs: 9_750,
      resumeWindow: { admitted: 4, rejected: 5, maxInFlight: 3 },
    });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.resumeWindowMs));
    // The vLLM recovery summary and the availability analysis read it through this view.
    const view: DemandReturn = result;
    assert.equal(view.floorRestoredAtMs, 60_500);
  });

  test("with nothing to read, every instant is unknown and nothing is claimed", () => {
    const empty = summarizeDemandTransitions();
    assert.deepEqual([empty.admissionClass, empty.resumeWindowMs, empty.loadgenSkewMs, empty.borrowerAtMark], ["interactive", { fromMs: 60_000, toMs: 85_000 }, null, "batch"]);
    assert.deepEqual([empty.generatorResumedAtMs, empty.generatorResumedAtSamplerMs, empty.tyrFirstDecisionAtMs, empty.tyrFirstDecisionAtSamplerMs, empty.tyrFirstDecisionWasRejection,
      empty.benchmarkMarkedActiveAtMs, empty.benchmarkMarkedActiveEvidence, empty.capacityLentAtMark, empty.lentConcurrentAtMark, empty.appliedProtectedConcurrentAtMark,
      empty.borrowedConcurrentAtMark, empty.borrowerEncroachmentAtMark, empty.lastBorrowerAdmissionBeforeMarkAtMs, empty.lastBorrowerAdmissionAtMs, empty.restorationStartedAtMs,
      empty.floorRestoredAtMs, empty.occupancyRestoredAtMs, empty.floorRestorationLatencyMs, empty.occupancyRestorationLatencyMs, empty.resumeWindow],
      new Array(20).fill(null));
    assert.deepEqual([empty.borrowerAdmissionsDuringResumeWindow, empty.newBorrowingDuringResumeWindow, empty.restorationWasNeeded], [0, false, false]);
  });

  test("Tyr's first decision is the earlier of a refusal and an admission's response headers", () => {
    const admittedFirst = timeline({ loadgenSummary: loadgen({ phaseSamples: [{ arrivalMs: 60_200, responseHeadersAtMs: 60_230 }] }) });
    assert.deepEqual([admittedFirst.tyrFirstDecisionAtMs, admittedFirst.tyrFirstDecisionAtSamplerMs, admittedFirst.tyrFirstDecisionWasRejection], [60_230, 60_350, false]);
    const refusedOnly = timeline({ loadgenSummary: loadgen({ phaseSamples: [] }) });
    assert.deepEqual([refusedOnly.tyrFirstDecisionAtMs, refusedOnly.tyrFirstDecisionWasRejection], [60_260, true]);
  });

  test("an admission recorded without its header time leaves the first decision unknown if it could have come first", () => {
    // It arrived before the first observed decision, so it may have been admitted before it.
    const unknown = timeline({ loadgenSummary: loadgen({ phaseSamples: [{ arrivalMs: 60_200 }] }) });
    assert.deepEqual([unknown.tyrFirstDecisionAtMs, unknown.tyrFirstDecisionWasRejection], [null, null]);
    // One that arrived after the first observed decision cannot have preceded it.
    const settled = timeline({ loadgenSummary: loadgen({ phaseSamples: [{ arrivalMs: 60_300 }] }) });
    assert.equal(settled.tyrFirstDecisionAtMs, 60_260);
    // With no observed decision at all, an unobserved admission is the only candidate, and its time is not known.
    const none = timeline({ loadgenSummary: loadgen({ localRejectSnapshots: [], phaseSamples: [{ arrivalMs: 60_300 }] }) });
    assert.equal(none.tyrFirstDecisionAtMs, null);
  });

  test("when the generator's start is unknown, its instants are not moved onto the sampler's clock", () => {
    const result = timeline({ loadgenSummary: { ...loadgen(), startedAtEpochMs: undefined } });
    assert.deepEqual([result.loadgenSkewMs, result.generatorResumedAtMs, result.generatorResumedAtSamplerMs, result.tyrFirstDecisionAtMs, result.tyrFirstDecisionAtSamplerMs],
      [null, 60_200, null, 60_260, null]);
  });

  test("a missing sampler start is read as the epoch, so the skew is then the generator's wall-clock start", () => {
    // The runners always pass the sampler's start.
    const result = timeline({ startedAtEpochMs: null });
    assert.deepEqual([result.loadgenSkewMs, result.generatorResumedAtSamplerMs], [RUN_START + 120, RUN_START + 60_320]);
    assert.equal(summarizeDemandTransitions({ loadgenSummary: loadgen() }).loadgenSkewMs, RUN_START + 120);
  });

  test("an instant that did not happen is read as offset zero when it is moved onto the sampler's clock", () => {
    // No interactive arrival after the resume, and no decision. With a known skew the two sampler-side fields report the skew itself.
    const result = timeline({ trace: { entries: [] }, loadgenSummary: loadgen({ localRejectSnapshots: [], phaseSamples: [] }) });
    assert.deepEqual([result.generatorResumedAtMs, result.generatorResumedAtSamplerMs, result.tyrFirstDecisionAtMs, result.tyrFirstDecisionAtSamplerMs], [null, 120, null, 120]);
  });

  test("borrowing that begins after the owner is back, inside the resume window, is counted", () => {
    const run = samples();
    run[5] = sampleAt(70_000, { interactive: { inFlight: 3, admitted: 9, rejected: 6, demandState: "demanding" }, batch: { inFlight: 3, admitted: 6 } });
    const result = timeline({ samples: run });
    assert.deepEqual([result.borrowerAdmissionsDuringResumeWindow, result.newBorrowingDuringResumeWindow, result.lastBorrowerAdmissionAtMs, result.lastBorrowerAdmissionBeforeMarkAtMs],
      [2, true, 70_000, 59_750]);
    // Batch is still two slots into the interactive floor at the last sample, so occupancy never came back.
    assert.deepEqual([result.occupancyRestoredAtMs, result.occupancyRestorationLatencyMs], [null, null]);
  });

  test("a class that returns to a whole grant with nobody on its floor needed no restoration", () => {
    const result = timeline({ samples: [
      sampleAt(59_750, { batch: { inFlight: 1, admitted: 1 } }),
      sampleAt(60_250, { interactive: { inFlight: 1, admitted: 1 }, batch: { inFlight: 1, admitted: 1 } }),
    ] });
    assert.deepEqual([result.benchmarkMarkedActiveAtMs, result.benchmarkMarkedActiveEvidence, result.capacityLentAtMark, result.lentConcurrentAtMark, result.borrowerEncroachmentAtMark],
      [60_250, "in-flight", false, 0, 0]);
    assert.deepEqual([result.restorationWasNeeded, result.restorationStartedAtMs, result.floorRestoredAtMs, result.occupancyRestoredAtMs, result.floorRestorationLatencyMs,
      result.occupancyRestorationLatencyMs], [false, null, 60_250, 60_250, 0, 0]);
    assert.deepEqual(result.resumeWindow, { admitted: 0, rejected: 0, maxInFlight: 1 });
  });

  test("a grant that is whole at the mark still needs restoring while a borrower is on the floor", () => {
    const result = timeline({ samples: [sampleAt(60_250, { interactive: asking, batch: { inFlight: 4 } }), sampleAt(61_000, { interactive: asking, batch: { inFlight: 1 } })] });
    assert.deepEqual([result.capacityLentAtMark, result.restorationWasNeeded, result.restorationStartedAtMs, result.occupancyRestoredAtMs], [false, true, 60_250, 61_000]);
  });

  test("samples are read in time order, and samples taken with no grant are left out", () => {
    const shuffled = [...samples(), leaseGapAt(60_100), leaseGapAt(60_300)].reverse();
    assert.deepEqual(timeline({ samples: shuffled }), timeline());
  });

  test("the question can be asked of the other class, against another nominal grant", () => {
    const result = timeline({ admissionClass: "batch", samples: [
      sampleAt(59_000, { interactive: { inFlight: 4, admitted: 4 } }),
      sampleAt(60_500, { interactive: { inFlight: 4, admitted: 4 }, batch: { recentRejections: 1 } }),
    ] });
    assert.deepEqual([result.admissionClass, result.borrowerAtMark, result.benchmarkMarkedActiveAtMs, result.borrowerEncroachmentAtMark, result.restorationWasNeeded],
      ["batch", "interactive", 60_500, 1, true]);
    // The trace's batch arrival after the resume, and no batch class in the load summary.
    assert.deepEqual([result.generatorResumedAtMs, result.tyrFirstDecisionAtMs], [60_100, null]);
    const wider = { interactive: { protectedConcurrent: 4, maxConcurrent: 4, protectedInFlightTokens: 0, maxInFlightTokens: 0 } };
    const other = timeline({ admissionClass: "batch", nominalGrant: wider, samples: [sampleAt(60_500, { interactive: { inFlight: 4 }, batch: { recentRejections: 1 } })] });
    // The class has no entry in that grant, so it is measured against the interactive one.
    assert.deepEqual([other.borrowerEncroachmentAtMark, other.capacityLentAtMark, other.lentConcurrentAtMark], [0, true, 3]);
  });

  test("the resume window comes from the workload when the summary does not echo its configuration", () => {
    const workload = { interactiveResumeStartMs: 10_000, interactiveResumeDurationMs: 5_000 };
    const result = summarizeDemandTransitions({ samples: [sampleAt(10_250, { interactive: asking })], trace: TRACE, workload });
    assert.deepEqual([result.resumeWindowMs, result.benchmarkMarkedActiveAtMs, result.generatorResumedAtMs], [{ fromMs: 10_000, toMs: 15_000 }, 10_250, 60_200]);
  });
});

describe("criticalWindowDigest", () => {
  const lent = { interactive: LENT_FLOOR, batch: { inFlight: 3, inFlightTokens: 1_300, borrowedConcurrent: 2, borrowedInFlightTokens: 500, admitted: 7, rejected: 2 } };
  const run = () => [sampleAt(49_750), sampleAt(50_000, lent), sampleAt(50_250, lent), sampleAt(50_500, { ...lent, interactive: { ...LENT_FLOOR, ...asking, releasedConcurrent: 3, releasedTokens: 1_200 } }),
    sampleAt(69_750, { ...lent, interactive: { ...LENT_FLOOR, ...asking, releasedConcurrent: 3, releasedTokens: 1_200 } }), sampleAt(70_000)];

  test("keeps the samples at which something changed, and always the first and the last of the interval", () => {
    const digest = criticalWindowDigest(run());
    assert.deepEqual([digest.fromMs, digest.toMs, digest.samples, digest.retained], [50_000, 70_000, 4, 3]);
    assert.deepEqual(digest.series.map((row) => row.atMs), [50_000, 50_500, 69_750]);
    assert.match(digest.note, /^Samples identical to their predecessor are omitted/);
    assert.deepEqual(digest.series[1], {
      atMs: 50_500, poolMaxConcurrent: 4, poolTokenBudget: 4_000, poolInFlight: 0,
      classes: {
        interactive: {
          protectedConcurrent: 0, maxConcurrent: 4, protectedInFlightTokens: 1_200, maxInFlightTokens: 4_000, inFlight: 0, inFlightTokens: 0,
          borrowedConcurrent: 0, borrowedInFlightTokens: 0, encroachment: 0, admitted: 0, rejected: 0, demandState: "demanding", demandActive: true, demandEvidence: "rejection",
          releasedConcurrent: 3, releasedTokens: 1_200, restorationPending: false,
        },
        batch: {
          protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 1_600, maxInFlightTokens: 4_000, inFlight: 3, inFlightTokens: 1_300,
          borrowedConcurrent: 2, borrowedInFlightTokens: 500, encroachment: 2, admitted: 7, rejected: 2, demandState: null, demandActive: true, demandEvidence: "in-flight",
          releasedConcurrent: 0, releasedTokens: 0, restorationPending: false,
        },
      },
    });
    assert.ok(Object.isFrozen(digest) && Object.isFrozen(digest.series) && Object.isFrozen(digest.series[0]) && Object.isFrozen(digest.series[0].classes.batch));
  });

  test("the interval is the caller's, and anything that is not a number leaves the default in place", () => {
    const whole = criticalWindowDigest(run(), { fromMs: 0, toMs: 100_000 });
    assert.deepEqual([whole.samples, whole.series.map((row) => row.atMs)], [6, [49_750, 50_000, 50_500, 70_000]]);
    const defaults = criticalWindowDigest(run(), { fromMs: Number.NaN, toMs: Number.POSITIVE_INFINITY });
    assert.deepEqual([defaults.fromMs, defaults.toMs], [50_000, 70_000]);
    assert.deepEqual(criticalWindowDigest([...run()].reverse()).series, criticalWindowDigest(run()).series);
  });

  test("an interval with no samples, or with one, is reported as it is", () => {
    const empty = criticalWindowDigest([]);
    assert.deepEqual([empty.samples, empty.retained, empty.series], [0, 0, []]);
    assert.equal(criticalWindowDigest([sampleAt(55_000)]).retained, 1);
  });

  test("the classes listed are the nominal grant's, each measured against its own floor", () => {
    const nominalGrant = { batch: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 0, maxInFlightTokens: 0 }, other: { protectedConcurrent: 0, maxConcurrent: 0, protectedInFlightTokens: 0, maxInFlightTokens: 0 } };
    const [row] = criticalWindowDigest([sampleAt(55_000, lent), leaseGapAt(56_000)], { nominalGrant }).series;
    assert.deepEqual(Object.keys(row.classes), ["batch", "other"]);
    assert.deepEqual([row.classes.batch.encroachment, row.classes.other.demandActive, row.classes.other.demandEvidence, row.classes.other.inFlight], [0, false, "no-sample", 0]);
  });
});
