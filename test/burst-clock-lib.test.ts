import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BURST_CLOCK_LIMITS, analyzeClockAlignment, analyzeClockSeries, captureClockSample } from "../demo/burst-clock-lib.ts";
import type { ClockSeriesOptions } from "../demo/burst-clock-lib.ts";
import type { ClockSample } from "../types/summary.ts";

const EPOCH = 1_800_000_000_000;

/** A synthetic clock: wall = monotonic + error(t), read through Date.now's 1 ms floor. */
function series({ seconds = 180, stepMs = 250, error = () => 0, span = () => 0.01 }: {
  seconds?: number; stepMs?: number; error?: (t: number) => number; span?: (t: number) => number;
} = {}): ClockSample[] {
  const rows = [];
  for (let t = 0; t <= seconds * 1000; t += stepMs) {
    rows.push({ epochMs: Math.floor(EPOCH + t + error(t)), monotonicMs: 40_000 + t, readSpanMs: span(t) });
  }
  return rows;
}
const bounds = (rows: ClockSample[]) => ({ startEpochMs: rows[0].epochMs, endEpochMs: rows[rows.length - 1].epochMs });
const check = (rows: ClockSample[], options: ClockSeriesOptions = {}) => analyzeClockSeries(rows, { ...bounds(rows), ...options });
const ppm = (rate: number) => (t: number) => t * rate / 1e6;
/** Removes the readings taken from `from` up to `to`, as offsets into the capture. */
const drop = (rows: ClockSample[], from: number, to: number) =>
  rows.filter((row) => row.monotonicMs - 40_000 < from || row.monotonicMs - 40_000 >= to);

interface Probe {
  sampleId: number;
  error?: string;
  hostSentEpochMs?: number | null;
  hostSentMonotonicMs?: number;
  hostSentReadSpanMs?: number;
  hostReceivedEpochMs?: number;
  hostReceivedMonotonicMs?: number;
  hostReceivedReadSpanMs?: number;
  remoteEpochMs?: number | null;
  remoteMonotonicMs?: number;
  remoteReadSpanMs?: number;
}

/** Probes every 250 ms: sent, answered `out` ms later by a remote clock `offset` ms away, received `back` ms after that. */
function probes({ seconds = 180, offset = () => 0, out = () => 1, back = () => 1, error = () => null, remoteSpan = 0.02 }: {
  seconds?: number; offset?: (t: number) => number; out?: (t: number) => number; back?: (t: number) => number;
  error?: (t: number) => string | null; remoteSpan?: number;
} = {}): Probe[] {
  const rows: Probe[] = [];
  for (let t = 0; t <= seconds * 1000; t += 250) {
    const failure = error(t);
    if (failure) { rows.push({ sampleId: rows.length + 1, error: failure }); continue; }
    rows.push({ sampleId: rows.length + 1,
      hostSentEpochMs: EPOCH + t, hostSentMonotonicMs: 40_000 + t, hostSentReadSpanMs: 0.01,
      hostReceivedEpochMs: EPOCH + t + out(t) + back(t), hostReceivedMonotonicMs: 40_000 + t + out(t) + back(t), hostReceivedReadSpanMs: 0.01,
      remoteEpochMs: Math.floor(EPOCH + t + out(t) + offset(t)), remoteMonotonicMs: 900 + t + out(t), remoteReadSpanMs: remoteSpan });
  }
  return rows;
}
const window = { startEpochMs: EPOCH, endEpochMs: EPOCH + 180_000 };
const align = (options: Parameters<typeof probes>[0] = {}) => analyzeClockAlignment(probes(options), window);

describe("captureClockSample", () => {
  test("brackets a wall-clock read with two monotonic reads", () => {
    assert.deepEqual(BURST_CLOCK_LIMITS, {
      uncertaintyBudgetMs: 10, maxSlewPpm: 100, localJumpAllowanceMs: 2, driftWindowMs: 90_000, maxReadSpanMs: 1,
      maxGapMs: 1000, maxProbeGapMs: 2000, sampleIntervalMs: 250, timestampResolutionMs: 1,
    });
    assert.ok(Object.isFrozen(BURST_CLOCK_LIMITS));
    const sample = captureClockSample();
    assert.deepEqual(Object.keys(sample), ["epochMs", "monotonicMs", "readSpanMs"]);
    assert.ok(Math.abs(sample.epochMs - Date.now()) < 5_000);
    assert.ok(sample.readSpanMs >= 0 && sample.readSpanMs < 1_000);
    assert.ok(Number.isFinite(sample.monotonicMs));
  });
});

describe("analyzeClockSeries, drift", () => {
  test("a clock that does not drift passes, and reports what it measured", () => {
    assert.deepEqual(check(series()), {
      passed: true,
      reasons: [],
      sampleCount: 721,
      usableSampleCount: 721,
      invalidSampleCount: 0,
      invalidSampleIndices: [],
      slowReadCount: 0,
      clippedSampleCount: 0,
      durationMs: 180_000,
      fittedSlewPpm: 0,
      slopeResolutionPpm: 11.111111111111112,
      rawResidualRangeMs: 0,
      maxWindowDriftMs: 0,
      detrendedResidualRangeMs: 0,
      maxReadSpanMs: 0.01,
      gapGated: true,
      maxSampleGapMs: 250,
      maxResidualIncrementMs: 0,
      coverage: {
        startEpochMs: EPOCH, endEpochMs: EPOCH + 180_000, coverageToleranceMs: 1000,
        firstEpochMs: EPOCH, lastEpochMs: EPOCH + 180_000, startGapMs: 0, endGapMs: 0, passed: true,
      },
      stepViolationCount: 0,
      gapViolationCount: 0,
      violations: [],
    });
  });

  test("gradual slew within 100 ppm passes, and its rate is fitted", () => {
    const drift = check(series({ error: ppm(30) }));
    assert.equal(drift.passed, true);
    assert.deepEqual(
      [drift.fittedSlewPpm, drift.rawResidualRangeMs, drift.maxWindowDriftMs, drift.detrendedResidualRangeMs],
      [29.721211562375533, 5, 3, 1.0322182564228661],
    );
    for (const rate of [43, -43, 85, 99]) assert.equal(check(series({ error: ppm(rate) })).passed, true, `${rate} ppm`);
  });

  test("faster drift fails as drift, not as a jump", () => {
    for (const rate of [125, -125, 400]) {
      assert.deepEqual(check(series({ error: ppm(rate) })).reasons, ["clock_slew_exceeded", "clock_drift_exceeds_budget"], `${rate} ppm`);
    }
    // A fast slew stays under the step rule per reading and still exceeds the budget.
    assert.deepEqual(check(series({ error: (t) => Math.min(12, Math.max(0, (t - 90_000) / 250 * 1.5)) })).reasons, ["clock_drift_exceeds_budget"]);
  });

  test("one millisecond tick in a short capture is the clock's resolution, not drift", () => {
    assert.equal(check(series({ seconds: 5, error: (t) => t >= 2_000 ? 1 : 0 })).passed, true);
    assert.equal(check(series({ error: (t) => t >= 90_000 ? 1 : 0 })).passed, true);
    assert.equal(check(series({ seconds: 2, stepMs: 1_000, error: (t) => t === 1_000 ? 1 : 0 })).passed, true);
  });
});

describe("analyzeClockSeries, jumps", () => {
  test("a jump between two readings is a step, whichever way it goes", () => {
    const jumped = check(series({ error: (t) => t >= 90_000 ? 3 : 0 }));
    assert.deepEqual(jumped.reasons, ["clock_step_exceeded"]);
    assert.deepEqual(jumped.violations, [
      { kind: "step", index: 360, elapsedMonotonicMs: 250, elapsedWallMs: 253, residualIncrementMs: 3, allowedIncrementMs: 2.025 },
    ]);
    for (const size of [5, -3]) assert.deepEqual(check(series({ error: (t) => t >= 90_000 ? size : 0 })).reasons, ["clock_step_exceeded"]);
    for (const size of [50, -50]) {
      assert.deepEqual(check(series({ error: (t) => t >= 90_000 ? size : 0 })).reasons, ["clock_step_exceeded", "clock_slew_exceeded", "clock_drift_exceeds_budget"]);
    }
  });

  test("a jump on top of permitted drift is still a jump, and a jump and its reversal are two", () => {
    assert.deepEqual(check(series({ error: (t) => t * 30 / 1e6 + (t >= 60_000 ? 4 : 0) })).reasons, ["clock_step_exceeded"]);
    assert.equal(check(series({ error: (t) => t >= 90_000 && t < 95_000 ? 6 : 0 })).stepViolationCount, 2);
  });

  test("a clock that runs backward is reported as such", () => {
    assert.deepEqual(check(series({ error: (t) => t >= 90_000 ? -400 : 0 })).reasons,
      ["wall_clock_backwards", "clock_step_exceeded", "clock_slew_exceeded", "clock_drift_exceeds_budget"]);
    const monotonicBackward = series();
    monotonicBackward[100].monotonicMs -= 1_000;
    assert.deepEqual(check(monotonicBackward).reasons,
      ["monotonic_clock_backwards", "clock_step_exceeded", "sample_gap_exceeded", "clock_drift_exceeds_budget"]);
    const [a, b, c] = series();
    assert.deepEqual(analyzeClockSeries([a, a, a]).reasons, ["nonpositive_duration"]);
    assert.deepEqual(analyzeClockSeries([c, b, a]).reasons, ["monotonic_clock_backwards", "wall_clock_backwards", "nonpositive_duration"]);
  });
});

describe("analyzeClockSeries, missing and unusable readings", () => {
  test("a few lost readings are tolerated; a gap past the limit is not", () => {
    assert.equal(check(drop(series(), 90_000, 90_750)).passed, true);
    const gap = analyzeClockSeries(drop(series(), 90_000, 91_250), bounds(series()));
    assert.deepEqual(gap.reasons, ["sample_gap_exceeded"]);
    assert.equal(gap.maxSampleGapMs, 1_500);
    assert.deepEqual(gap.violations, [
      { kind: "gap", index: 360, elapsedMonotonicMs: 1500, elapsedWallMs: 1500, residualIncrementMs: 0, allowedIncrementMs: 2.15 },
    ]);
    // A jump hidden inside a gap still shows between the readings on either side.
    const hidden = analyzeClockSeries(drop(series({ error: (t) => t >= 90_500 ? 6 : 0 }), 90_000, 91_250), bounds(series()));
    assert.deepEqual(hidden.reasons, ["clock_step_exceeded", "sample_gap_exceeded"]);
  });

  test("a null gap limit reports gaps without failing on them", () => {
    const ungated = check(drop(series(), 90_000, 96_000), { maxGapMs: null });
    assert.deepEqual([ungated.passed, ungated.gapGated, ungated.maxSampleGapMs, ungated.gapViolationCount], [true, false, 6250, 0]);
    assert.deepEqual(check(drop(series({ error: (t) => t >= 93_000 ? 6 : 0 }), 90_000, 96_000), { maxGapMs: null }).reasons, ["clock_step_exceeded"]);
  });

  test("a gap limit that is not a positive number is invalid", () => {
    const full = series();
    assert.deepEqual(analyzeClockSeries(full, { ...bounds(full), maxGapMs: 0 }).reasons, ["invalid_gap_limit", "sample_gap_exceeded"]);
    assert.equal(analyzeClockSeries(full, { ...bounds(full), maxGapMs: 100 }).gapViolationCount, 720);
  });

  test("a slow read counts as missing, never as a jump", () => {
    const oneSlow = check(series({ span: (t) => t === 90_000 ? 4 : 0.01 }));
    assert.deepEqual([oneSlow.passed, oneSlow.slowReadCount, oneSlow.usableSampleCount, oneSlow.maxReadSpanMs], [true, 1, 720, 4]);
    const slowRun = check(series({ span: (t) => t >= 90_000 && t < 91_250 ? 4 : 0.01 }));
    assert.deepEqual([slowRun.reasons, slowRun.slowReadCount], [["sample_gap_exceeded"], 5]);
  });

  test("a malformed row fails closed and cannot be clipped away", () => {
    const corruptions: ((row: Partial<Record<keyof ClockSample, number | null>>) => void)[] = [
      (row) => { row.epochMs = null; }, (row) => { row.monotonicMs = NaN; }, (row) => { delete row.readSpanMs; }, (row) => { row.readSpanMs = -1; },
    ];
    for (const corrupt of corruptions) {
      const rows: Partial<Record<keyof ClockSample, number | null>>[] = series();
      corrupt(rows[300]);
      const result = analyzeClockSeries(rows, { ...bounds(series()), clipToCoverage: true });
      assert.deepEqual(result.reasons, ["invalid_samples"]);
      assert.deepEqual([result.invalidSampleCount, result.invalidSampleIndices], [1, [300]]);
    }
  });

  test("anything that is not a list of readings is invalid", () => {
    for (const rows of ["rows", null, 5, {}]) assert.deepEqual(analyzeClockSeries(rows).reasons, ["invalid_samples", "insufficient_samples"]);
    for (const rows of [undefined, []]) assert.deepEqual(analyzeClockSeries(rows).reasons, ["insufficient_samples"]);
    assert.deepEqual(analyzeClockSeries().reasons, ["insufficient_samples"]);
    assert.deepEqual(analyzeClockSeries([series()[0]]).reasons, ["insufficient_samples"]);
    assert.deepEqual(analyzeClockSeries([null, "text", 7, [], {}]), {
      passed: false, reasons: ["invalid_samples", "insufficient_samples"], sampleCount: 5, usableSampleCount: 0,
      invalidSampleCount: 5, invalidSampleIndices: [0, 1, 2, 3, 4], slowReadCount: 0, clippedSampleCount: 0,
      durationMs: null, fittedSlewPpm: null, slopeResolutionPpm: null, rawResidualRangeMs: null, maxWindowDriftMs: null,
      detrendedResidualRangeMs: null, maxReadSpanMs: null, gapGated: true, maxSampleGapMs: null, maxResidualIncrementMs: null,
      coverage: {
        startEpochMs: null, endEpochMs: null, coverageToleranceMs: 1000, firstEpochMs: null, lastEpochMs: null,
        startGapMs: null, endGapMs: null, passed: true,
      },
      stepViolationCount: 0, gapViolationCount: 0, violations: [],
    });
  });

  test("reads the three clock fields under the names it is given", () => {
    const renamed = series({ seconds: 30 }).map((row) => ({ atEpochMs: row.epochMs, mono: row.monotonicMs, clockReadSpanMs: row.readSpanMs }));
    const read = analyzeClockSeries(renamed, { epochField: "atEpochMs", monoField: "mono", spanField: "clockReadSpanMs" });
    assert.deepEqual([read.passed, read.usableSampleCount, read.durationMs], [true, 121, 30_000]);
    assert.deepEqual(analyzeClockSeries(renamed).invalidSampleCount, 121);
  });
});

describe("analyzeClockSeries, coverage", () => {
  const full = series();

  test("the capture must reach both ends of the interval it vouches for", () => {
    const lateStart = analyzeClockSeries(full.slice(8), bounds(full));
    assert.deepEqual(lateStart.reasons, ["capture_coverage_incomplete"]);
    assert.deepEqual(lateStart.coverage, {
      startEpochMs: EPOCH, endEpochMs: EPOCH + 180_000, coverageToleranceMs: 1000,
      firstEpochMs: EPOCH + 2_000, lastEpochMs: EPOCH + 180_000, startGapMs: 2000, endGapMs: 0, passed: false,
    });
    assert.deepEqual(analyzeClockSeries(full.slice(0, -8), bounds(full)).reasons, ["capture_coverage_incomplete"]);
    assert.equal(analyzeClockSeries(full.slice(2, -2), bounds(full)).passed, true);
  });

  test("an end that was asked for but is not a time, or an interval that runs backward, fails", () => {
    const end = full[full.length - 1].epochMs;
    assert.deepEqual(analyzeClockSeries(full, { startEpochMs: NaN, endEpochMs: end }).reasons, ["capture_coverage_incomplete"]);
    assert.deepEqual(analyzeClockSeries(full, { startEpochMs: null }).reasons, ["capture_coverage_incomplete"]);
    assert.deepEqual(analyzeClockSeries(full, { startEpochMs: end, endEpochMs: full[0].epochMs }).reasons, ["capture_coverage_incomplete"]);
    assert.deepEqual(analyzeClockSeries(full, { ...bounds(full), coverageToleranceMs: -1 }).reasons, ["capture_coverage_incomplete"]);
  });

  test("rows outside the capture can be set aside, and the capture is then judged alone", () => {
    const longLived = series({ seconds: 600, error: (t) => t < 100_000 ? 40 : 0 });
    const capture = { startEpochMs: EPOCH + 200_000, endEpochMs: EPOCH + 380_000 };
    assert.deepEqual(analyzeClockSeries(longLived, capture).reasons, ["clock_step_exceeded", "clock_drift_exceeds_budget"]);
    const clipped = analyzeClockSeries(longLived, { ...capture, clipToCoverage: true });
    assert.deepEqual([clipped.passed, clipped.usableSampleCount, clipped.clippedSampleCount, clipped.durationMs], [true, 729, 1672, 182_000]);
    const exact = analyzeClockSeries(longLived, { ...capture, clipToCoverage: true, coverageToleranceMs: 0 });
    assert.deepEqual([exact.passed, exact.usableSampleCount, exact.clippedSampleCount], [true, 721, 1680]);
    // A tolerance that is not a number clips nothing and cannot be covered.
    assert.deepEqual(analyzeClockSeries(longLived, { ...capture, clipToCoverage: true, coverageToleranceMs: NaN }).reasons,
      ["clock_step_exceeded", "clock_drift_exceeds_budget", "capture_coverage_incomplete"]);
  });
});

describe("analyzeClockAlignment", () => {
  test("a remote clock inside the budget is aligned, and the bound is the larger endpoint distance", () => {
    assert.deepEqual(align({ offset: () => -1.5 }), {
      passed: true,
      reasons: [],
      sampleCount: 721,
      usableSampleCount: 721,
      uninformativeSampleCount: 0,
      errorSampleCount: 0,
      errorCounts: {},
      misalignedSampleCount: 0,
      invalidSampleCount: 0,
      uncertaintyBudgetMs: 10,
      maxUncertaintyMs: 4,
      offsetIntervalMs: { lower: -4, upper: 0 },
      roundTripMs: { median: 2, max: 2 },
      maxProbeGapMs: 250,
      coverage: {
        startEpochMs: EPOCH, endEpochMs: EPOCH + 180_000, coverageToleranceMs: 2000,
        firstEpochMs: EPOCH, lastEpochMs: EPOCH + 180_002, startGapMs: 0, endGapMs: 0, passed: true,
      },
      remoteClock: {
        gated: false, fittedSlewPpm: 0, rawResidualRangeMs: 0, maxWindowDriftMs: 0, maxResidualIncrementMs: 0,
        stepCount: 0, slowReadCount: 0, maxReadSpanMs: 0.02,
      },
      violations: [],
    });
    const sixAway = align({ offset: () => 6 });
    assert.deepEqual([sixAway.passed, sixAway.maxUncertaintyMs, sixAway.offsetIntervalMs], [true, 8, { lower: 4, upper: 8 }]);
  });

  test("proven misalignment fails, from the first probe that proves it", () => {
    for (const size of [15, -15, 400, -400]) {
      const off = align({ offset: () => size });
      assert.deepEqual(off.reasons, ["alignment_uncertainty_exceeded", "insufficient_samples", "capture_coverage_incomplete"]);
      assert.deepEqual([off.usableSampleCount, off.misalignedSampleCount], [0, 721]);
    }
    const drifting = align({ offset: (t) => t >= 120_000 ? -14 : -1 });
    assert.deepEqual(drifting.reasons, ["alignment_uncertainty_exceeded", "capture_coverage_incomplete"]);
    assert.deepEqual(drifting.violations[0], {
      index: 480, status: "misaligned", boundMs: 16, offsetLowerMs: -16, offsetUpperMs: -12, roundTripMonotonicMs: 2,
      hostSentEpochMs: EPOCH + 120_000, hostReceivedEpochMs: EPOCH + 120_002, hostSentMonotonicMs: 160_000,
    });
  });

  test("a slow probe proves neither alignment nor misalignment", () => {
    const slowOnce = align({ back: (t) => t === 90_000 ? 150 : 1 });
    assert.deepEqual([slowOnce.passed, slowOnce.uninformativeSampleCount, slowOnce.roundTripMs, slowOnce.maxProbeGapMs], [true, 1, { median: 2, max: 151 }, 500]);
    const slowTransport = align({ back: () => 30 });
    assert.deepEqual(slowTransport.reasons, ["insufficient_samples", "capture_coverage_incomplete"]);
    assert.deepEqual([slowTransport.misalignedSampleCount, slowTransport.uninformativeSampleCount], [0, 721]);
    assert.deepEqual(align({ remoteSpan: 3 }).reasons, ["insufficient_samples", "capture_coverage_incomplete"]);
  });

  test("one lost probe is tolerated; a run of them past the gap limit is not", () => {
    const lost = align({ error: (t) => t === 90_000 ? "timeout" : null });
    assert.deepEqual([lost.passed, lost.errorCounts, lost.maxProbeGapMs], [true, { timeout: 1 }, 500]);
    const outage = align({ error: (t) => t >= 90_000 && t < 93_000 ? "timeout" : null });
    assert.deepEqual([outage.reasons, outage.errorSampleCount, outage.maxProbeGapMs], [["probe_gap_exceeded"], 12, 3250]);
    const dead = align({ error: (t) => t >= 90_000 ? "process_exited" : null });
    assert.deepEqual([dead.reasons, dead.errorCounts], [["capture_coverage_incomplete"], { process_exited: 361 }]);
    const refused = align({ error: () => "refused" });
    assert.deepEqual([refused.reasons, refused.roundTripMs, refused.offsetIntervalMs], [["insufficient_samples", "capture_coverage_incomplete"], null, null]);
  });

  test("a remote clock that steps to follow the host is reported, and judged by its alignment", () => {
    const followed = align({ offset: (t) => t < 90_000 ? -1 - t * 50 / 1e6 : -1 });
    assert.deepEqual([followed.passed, followed.remoteClock.gated, followed.remoteClock.stepCount], [true, false, 1]);
  });

  test("malformed and backward probes fail closed", () => {
    const malformed: (Probe | null | string)[] = probes();
    const [a, b] = [probes()[40], probes()[43]];
    malformed[40] = { ...a, remoteEpochMs: null };
    malformed[41] = null;
    malformed[42] = "text";
    malformed[43] = { ...b, hostSentReadSpanMs: -1 };
    const broken = analyzeClockAlignment(malformed, window);
    assert.deepEqual(broken.reasons, ["invalid_samples"]);
    assert.deepEqual(broken.violations, [40, 41, 42, 43].map((index) => ({ index, status: "invalid" })));
    assert.deepEqual([broken.invalidSampleCount, broken.usableSampleCount, broken.maxProbeGapMs], [4, 717, 1250]);

    const reversed = probes();
    reversed[40] = { ...reversed[40], hostReceivedEpochMs: EPOCH + 10_000 - 5 };
    const backward = analyzeClockAlignment(reversed, window);
    assert.deepEqual(backward.reasons, ["clock_backwards_during_probe"]);
    assert.deepEqual(backward.violations, [{
      index: 40, status: "backwards", boundMs: 7, offsetLowerMs: 5, offsetUpperMs: 2, roundTripMonotonicMs: 2,
      hostSentEpochMs: EPOCH + 10_000, hostReceivedEpochMs: EPOCH + 9_995, hostSentMonotonicMs: 50_000,
    }]);
  });

  test("anything that is not a list of probes is invalid, and a gap limit must be a positive number", () => {
    for (const rows of ["rows", null, 5]) assert.deepEqual(analyzeClockAlignment(rows).reasons, ["invalid_samples", "insufficient_samples"]);
    for (const rows of [undefined, []]) assert.deepEqual(analyzeClockAlignment(rows).reasons, ["insufficient_samples"]);
    assert.deepEqual(analyzeClockAlignment().reasons, ["insufficient_samples"]);
    assert.deepEqual(analyzeClockAlignment([null]).reasons, ["invalid_samples", "insufficient_samples"]);
    assert.deepEqual(analyzeClockAlignment(probes(), { ...window, maxGapMs: 0 }).reasons, ["invalid_gap_limit", "probe_gap_exceeded"]);
    assert.deepEqual(analyzeClockAlignment(probes(), { ...window, maxGapMs: 100 }).reasons, ["probe_gap_exceeded"]);
  });

  test("without an interval to cover, usable probes are enough", () => {
    const short = analyzeClockAlignment(probes({ seconds: 10 }));
    assert.deepEqual([short.passed, short.usableSampleCount, short.coverage.passed], [true, 41, true]);
    assert.deepEqual(analyzeClockAlignment(probes({ seconds: 10 }), { startEpochMs: NaN }).reasons, ["capture_coverage_incomplete"]);
    assert.equal(analyzeClockAlignment(probes(), { ...window, coverageToleranceMs: 0 }).passed, true);
  });
});
