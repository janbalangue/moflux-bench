// Prospective burst-recovery-v4 timing checks. Wall timestamps remain the
// observations; these checks never fit or subtract an offset from the data.
import { dig } from "../load/json-lib.ts";
import type { ClockSample } from "../types/summary.ts";

export const BURST_CLOCK_LIMITS = Object.freeze({
  uncertaintyBudgetMs: 10,
  maxSlewPpm: 100,
  localJumpAllowanceMs: 2,
  driftWindowMs: 90_000,
  maxReadSpanMs: 1,
  maxGapMs: 1000,
  maxProbeGapMs: 2000,
  sampleIntervalMs: 250,
  timestampResolutionMs: 1,
});

const MAX_REPORTED_VIOLATIONS = 5;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const observed = (value: unknown): number | null => finite(value) ? value : null;

/** Bracket a direct wall read with monotonic reads; do not map either clock. */
export function captureClockSample(): ClockSample {
  const before = Number(process.hrtime.bigint()) / 1e6;
  const epochMs = Date.now();
  const after = Number(process.hrtime.bigint()) / 1e6;
  return { epochMs, monotonicMs: (before + after) / 2, readSpanMs: after - before };
}

/**
 * One end of the interval a capture must cover, as the caller read it.
 * Undefined means that end was not asked for. Anything else that is not a
 * finite number fails the coverage check.
 */
type EpochBound = unknown;

/** Whether the usable readings reach both ends of the interval that was asked for. */
export interface CaptureCoverage {
  startEpochMs: number | null;
  endEpochMs: number | null;
  coverageToleranceMs: number;
  firstEpochMs: number | null;
  lastEpochMs: number | null;
  startGapMs: number | null;
  endGapMs: number | null;
  passed: boolean;
}

function coverage(first: unknown, last: unknown, { startEpochMs, endEpochMs, coverageToleranceMs }: {
  startEpochMs: EpochBound;
  endEpochMs: EpochBound;
  coverageToleranceMs: number;
}): CaptureCoverage {
  const startRequested = startEpochMs !== undefined;
  const endRequested = endEpochMs !== undefined;
  const startValid = !startRequested || finite(startEpochMs);
  const endValid = !endRequested || finite(endEpochMs);
  // Each end is read below only where it was asked for and is valid, so the
  // NaN that stands in for an absent or invalid end is never used.
  const start = finite(startEpochMs) ? startEpochMs : NaN;
  const end = finite(endEpochMs) ? endEpochMs : NaN;
  const intervalValid = !startRequested || !endRequested ||
    (startValid && endValid && end >= start);
  return {
    startEpochMs: observed(startEpochMs), endEpochMs: observed(endEpochMs), coverageToleranceMs,
    firstEpochMs: observed(first), lastEpochMs: observed(last),
    startGapMs: startRequested && startValid && finite(first) ? Math.max(0, first - start) : null,
    endGapMs: endRequested && endValid && finite(last) ? Math.max(0, end - last) : null,
    passed: startValid && endValid && intervalValid && finite(coverageToleranceMs) && coverageToleranceMs >= 0 &&
      (!startRequested || (finite(first) && first <= start + coverageToleranceMs)) &&
      (!endRequested || (finite(last) && last >= end - coverageToleranceMs)),
  };
}

/** A row's three clock fields, whatever they held. */
interface RawReading {
  index: number;
  epochMs: unknown;
  monotonicMs: unknown;
  readSpanMs: unknown;
}

/** A row whose three clock fields are numbers and whose read span is not negative. */
interface Reading {
  index: number;
  epochMs: number;
  monotonicMs: number;
  readSpanMs: number;
}

/** The change between two consecutive usable readings. */
interface ClockIncrement {
  index: number;
  elapsedMonotonicMs: number;
  elapsedWallMs: number;
  residualIncrementMs: number;
  allowedIncrementMs: number;
}

/** An increment that jumped, or that left too long a gap. */
export type ClockViolation = ClockIncrement & { kind: "step" | "gap" };

export interface ClockSeriesOptions {
  /** The row fields that hold the wall reading, the monotonic reading and the read span. */
  epochField?: string;
  monoField?: string;
  spanField?: string;
  /** Null reports gaps without failing on them. */
  maxGapMs?: number | null;
  startEpochMs?: EpochBound;
  endEpochMs?: EpochBound;
  coverageToleranceMs?: number;
  /** Drop rows outside the interval instead of analyzing a long-lived source's whole log. */
  clipToCoverage?: boolean;
}

export interface ClockSeriesAnalysis {
  passed: boolean;
  reasons: string[];
  sampleCount: number;
  usableSampleCount: number;
  invalidSampleCount: number;
  invalidSampleIndices: number[];
  slowReadCount: number;
  clippedSampleCount: number;
  durationMs: number | null;
  fittedSlewPpm: number | null;
  slopeResolutionPpm: number | null;
  rawResidualRangeMs: number | null;
  maxWindowDriftMs: number | null;
  detrendedResidualRangeMs: number | null;
  maxReadSpanMs: number | null;
  gapGated: boolean;
  maxSampleGapMs: number | null;
  maxResidualIncrementMs: number | null;
  coverage: CaptureCoverage;
  stepViolationCount: number;
  gapViolationCount: number;
  violations: ClockViolation[];
}

/**
 * Validate paired readings in capture order. A reading whose monotonic bracket
 * exceeds 1 ms is not clock evidence and counts as missing; malformed rows fail.
 * Gradual drift is allowed prospectively: a fitted slew within 100 ppm, and
 * within any 90 s (the return observation window) a wall-minus-monotonic
 * change no larger than the 10 ms budget that brackets carry. A jump between
 * consecutive readings or a backward clock fails and is not repaired. The
 * least-squares fit describes the drift rate. It is never a timestamp
 * correction and never a synchronization test.
 *
 * maxGapMs=null reports gaps without gating them. Use it only for a source
 * whose every recorded timestamp is itself one of these paired readings.
 *
 * `rows` is taken as it was read: anything that is not a list of readings
 * fails as invalid samples.
 */
export function analyzeClockSeries(rows: unknown = [], {
  epochField = "epochMs", monoField = "monotonicMs", spanField = "readSpanMs",
  maxGapMs = BURST_CLOCK_LIMITS.maxGapMs, startEpochMs, endEpochMs,
  coverageToleranceMs = maxGapMs ?? BURST_CLOCK_LIMITS.maxGapMs, clipToCoverage = false,
}: ClockSeriesOptions = {}): ClockSeriesAnalysis {
  const reasons: string[] = [];
  const gapGated = maxGapMs !== null;
  const list: unknown[] = Array.isArray(rows) ? rows : [];
  const samples = list.map((row, index): RawReading => ({ index,
    epochMs: dig(row, epochField), monotonicMs: dig(row, monoField), readSpanMs: dig(row, spanField) }));
  const wellFormed = (row: RawReading): row is Reading => finite(row.epochMs) && finite(row.monotonicMs) &&
    finite(row.readSpanMs) && row.readSpanMs >= 0;
  const invalid = samples.filter((row) => !wellFormed(row));
  if (!Array.isArray(rows) || invalid.length) reasons.push("invalid_samples");
  if (gapGated && (!finite(maxGapMs) || maxGapMs <= 0)) reasons.push("invalid_gap_limit");
  // A long-lived source also records rows outside this capture. Rows are
  // selected by their own wall reading; a step still shows at the window edge.
  const clip = clipToCoverage && finite(startEpochMs) && finite(endEpochMs) && finite(coverageToleranceMs);
  const inWindow = samples.filter((row): row is Reading => wellFormed(row) && (!clip ||
    (row.epochMs >= startEpochMs - coverageToleranceMs && row.epochMs <= endEpochMs + coverageToleranceMs)));
  const usable = inWindow.filter((row) => row.readSpanMs <= BURST_CLOCK_LIMITS.maxReadSpanMs);
  if (usable.length < 2) reasons.push("insufficient_samples");
  const first = usable[0], last = usable.at(-1);
  const residuals = usable.map((row) => ({ index: row.index,
    elapsedMonotonicMs: row.monotonicMs - first.monotonicMs,
    rawResidualMs: (row.epochMs - first.epochMs) - (row.monotonicMs - first.monotonicMs) }));
  const increments: ClockIncrement[] = [];
  for (let i = 1; i < usable.length; i++) {
    const previous = usable[i - 1], current = usable[i];
    const elapsedMonotonicMs = current.monotonicMs - previous.monotonicMs;
    const elapsedWallMs = current.epochMs - previous.epochMs;
    const residualIncrementMs = elapsedWallMs - elapsedMonotonicMs;
    const allowedIncrementMs = BURST_CLOCK_LIMITS.localJumpAllowanceMs +
      BURST_CLOCK_LIMITS.maxSlewPpm * Math.max(0, elapsedMonotonicMs) / 1e6;
    increments.push({ index: current.index, elapsedMonotonicMs, elapsedWallMs, residualIncrementMs, allowedIncrementMs });
  }
  const steps = increments.filter((row) => Math.abs(row.residualIncrementMs) > row.allowedIncrementMs);
  const gaps = gapGated ? increments.filter((row) => row.elapsedMonotonicMs > maxGapMs) : [];
  if (increments.some((row) => row.elapsedMonotonicMs < 0)) reasons.push("monotonic_clock_backwards");
  if (increments.some((row) => row.elapsedWallMs < 0)) reasons.push("wall_clock_backwards");
  if (steps.length) reasons.push("clock_step_exceeded");
  if (gaps.length) reasons.push("sample_gap_exceeded");
  const durationMs = first && last ? last.monotonicMs - first.monotonicMs : null;
  if (usable.length >= 2 && !(durationMs !== null && durationMs > 0)) reasons.push("nonpositive_duration");
  const xMean = residuals.reduce((sum, row) => sum + row.elapsedMonotonicMs, 0) / residuals.length;
  const yMean = residuals.reduce((sum, row) => sum + row.rawResidualMs, 0) / residuals.length;
  const denominator = residuals.reduce((sum, row) => sum + (row.elapsedMonotonicMs - xMean) ** 2, 0);
  const slope = denominator > 0 ? residuals.reduce((sum, row) => sum +
    (row.elapsedMonotonicMs - xMean) * (row.rawResidualMs - yMean), 0) / denominator : null;
  const fittedSlewPpm = finite(slope) ? slope * 1e6 : null;
  // Date.now has 1 ms resolution. Bound the slope's quantization contribution
  // for short captures instead of misclassifying a single millisecond tick as
  // host drift. Long captures still reject excessive steady slewing.
  const slopeResolutionPpm = durationMs !== null && durationMs > 0
    ? 2 * BURST_CLOCK_LIMITS.timestampResolutionMs / durationMs * 1e6 : null;
  if (finite(fittedSlewPpm) && Math.abs(fittedSlewPpm) > BURST_CLOCK_LIMITS.maxSlewPpm + (slopeResolutionPpm ?? 0))
    reasons.push("clock_slew_exceeded");
  // Increments bound each step; this bounds what the brackets must absorb,
  // including a fast slew spread across readings that no single step shows.
  let maxWindowDriftMs: number | null = residuals.length ? 0 : null;
  for (let i = 0; i < residuals.length; i++) {
    let low = residuals[i].rawResidualMs, high = low;
    for (let j = i + 1; j < residuals.length &&
      residuals[j].elapsedMonotonicMs - residuals[i].elapsedMonotonicMs <= BURST_CLOCK_LIMITS.driftWindowMs; j++) {
      low = Math.min(low, residuals[j].rawResidualMs); high = Math.max(high, residuals[j].rawResidualMs);
    }
    maxWindowDriftMs = Math.max(maxWindowDriftMs ?? 0, high - low);
  }
  if (finite(maxWindowDriftMs) && maxWindowDriftMs > BURST_CLOCK_LIMITS.uncertaintyBudgetMs)
    reasons.push("clock_drift_exceeds_budget");
  // Descriptive: what one constant rate leaves unexplained.
  const detrended = finite(slope) ? residuals.map((row) =>
    row.rawResidualMs - yMean - slope * (row.elapsedMonotonicMs - xMean)) : [];
  const detrendedResidualRangeMs = detrended.length ? Math.max(...detrended) - Math.min(...detrended) : null;
  const captureCoverage = coverage(first?.epochMs, last?.epochMs, { startEpochMs, endEpochMs, coverageToleranceMs });
  if (!captureCoverage.passed) reasons.push("capture_coverage_incomplete");
  const raw = residuals.map((row) => row.rawResidualMs);
  return { passed: reasons.length === 0, reasons, sampleCount: samples.length, usableSampleCount: usable.length,
    invalidSampleCount: invalid.length, invalidSampleIndices: invalid.slice(0, MAX_REPORTED_VIOLATIONS).map((row) => row.index),
    slowReadCount: inWindow.length - usable.length, clippedSampleCount: samples.length - invalid.length - inWindow.length,
    durationMs, fittedSlewPpm, slopeResolutionPpm,
    rawResidualRangeMs: raw.length ? Math.max(...raw) - Math.min(...raw) : null, maxWindowDriftMs, detrendedResidualRangeMs,
    maxReadSpanMs: inWindow.length ? Math.max(...inWindow.map((row) => row.readSpanMs)) : null,
    gapGated, maxSampleGapMs: increments.length ? Math.max(...increments.map((row) => row.elapsedMonotonicMs)) : null,
    maxResidualIncrementMs: increments.length ? Math.max(...increments.map((row) => Math.abs(row.residualIncrementMs))) : null,
    coverage: captureCoverage,
    stepViolationCount: steps.length, gapViolationCount: gaps.length,
    violations: [...steps.map((row): ClockViolation => ({ kind: "step", ...row })),
      ...gaps.map((row): ClockViolation => ({ kind: "gap", ...row }))]
      .sort((a, b) => a.index - b.index).slice(0, MAX_REPORTED_VIOLATIONS) };
}

/** The fields a probe must carry as numbers before it can be measured. */
const PROBE_FIELDS = [
  "hostSentEpochMs", "hostReceivedEpochMs", "remoteEpochMs", "hostSentMonotonicMs",
  "hostReceivedMonotonicMs", "remoteMonotonicMs", "hostSentReadSpanMs", "hostReceivedReadSpanMs", "remoteReadSpanMs",
] as const;

/** A probe with all of its readings: a remote wall read between a local send and receive. */
type TimedProbe = Record<(typeof PROBE_FIELDS)[number], number>;

const isTimedProbe = (row: unknown): row is TimedProbe => PROBE_FIELDS.every((field) => finite(dig(row, field)));

/** A probe that answered, with the offset interval it supports. */
interface MeasuredProbe {
  index: number;
  status: "backwards" | "misaligned" | "aligned" | "uninformative";
  boundMs: number;
  offsetLowerMs: number;
  offsetUpperMs: number;
  roundTripMonotonicMs: number;
  hostSentEpochMs: number;
  hostReceivedEpochMs: number;
  hostSentMonotonicMs: number;
}

/** What one probe row amounts to. A failed or malformed row carries no measurement. */
export type ProbeMeasurement = { index: number; status: "error" | "invalid" } | MeasuredProbe;

export interface ClockAlignmentOptions {
  startEpochMs?: EpochBound;
  endEpochMs?: EpochBound;
  maxGapMs?: number;
  coverageToleranceMs?: number;
}

export interface ClockAlignmentAnalysis {
  passed: boolean;
  reasons: string[];
  sampleCount: number;
  usableSampleCount: number;
  uninformativeSampleCount: number;
  errorSampleCount: number;
  errorCounts: Record<string, number>;
  misalignedSampleCount: number;
  invalidSampleCount: number;
  uncertaintyBudgetMs: number;
  maxUncertaintyMs: number | null;
  offsetIntervalMs: { lower: number; upper: number } | null;
  roundTripMs: { median: number; max: number | undefined } | null;
  maxProbeGapMs: number | null;
  coverage: CaptureCoverage;
  /** The remote clock's own behavior, reported and not gated. */
  remoteClock: {
    gated: boolean;
    fittedSlewPpm: number | null;
    rawResidualRangeMs: number | null;
    maxWindowDriftMs: number | null;
    maxResidualIncrementMs: number | null;
    stepCount: number;
    slowReadCount: number;
    maxReadSpanMs: number | null;
  };
  violations: ProbeMeasurement[];
}

/**
 * Every probe brackets a direct remote wall read by local send/receive wall
 * reads, so the remote-minus-host offset lies between (remote - received) and
 * (remote - sent), each widened by the 1 ms read resolution. There is no
 * symmetric-latency assumption and no remote timestamp normalization.
 *
 * A probe proves alignment when the larger endpoint distance is inside the
 * budget. A probe whose whole interval is outside the budget proves
 * misalignment and fails. A slow, failed or timed-out probe proves neither and
 * counts as missing; usable probes must then stay within the probe gap limit.
 *
 * A container clock is disciplined toward the host and may step to follow it,
 * so its own steps and rate are reported and its measured alignment is gated.
 *
 * `rows` is taken as it was read, like the rows of `analyzeClockSeries`.
 */
export function analyzeClockAlignment(rows: unknown = [], {
  startEpochMs, endEpochMs, maxGapMs = BURST_CLOCK_LIMITS.maxProbeGapMs,
  coverageToleranceMs = maxGapMs,
}: ClockAlignmentOptions = {}): ClockAlignmentAnalysis {
  const reasons: string[] = [];
  const samples: unknown[] = Array.isArray(rows) ? rows : [];
  if (!Array.isArray(rows)) reasons.push("invalid_samples");
  if (!finite(maxGapMs) || maxGapMs <= 0) reasons.push("invalid_gap_limit");
  const budget = BURST_CLOCK_LIMITS.uncertaintyBudgetMs, resolution = BURST_CLOCK_LIMITS.timestampResolutionMs;
  const errorCounts: Record<string, number> = {};
  const measurements = samples.map((row, index): ProbeMeasurement => {
    const error = dig(row, "error");
    if (typeof error === "string") {
      errorCounts[error] = (errorCounts[error] ?? 0) + 1;
      return { index, status: "error" };
    }
    if (!isTimedProbe(row)) return { index, status: "invalid" };
    const spans = [row.hostSentReadSpanMs, row.hostReceivedReadSpanMs, row.remoteReadSpanMs];
    if (spans.some((span) => span < 0)) return { index, status: "invalid" };
    const roundTripWallMs = row.hostReceivedEpochMs - row.hostSentEpochMs;
    const roundTripMonotonicMs = row.hostReceivedMonotonicMs - row.hostSentMonotonicMs;
    const offsetLowerMs = row.remoteEpochMs - row.hostReceivedEpochMs - resolution;
    const offsetUpperMs = row.remoteEpochMs - row.hostSentEpochMs + resolution;
    const boundMs = Math.max(Math.abs(row.remoteEpochMs - row.hostSentEpochMs),
      Math.abs(row.remoteEpochMs - row.hostReceivedEpochMs)) + resolution;
    const status = roundTripWallMs < 0 || roundTripMonotonicMs < 0 ? "backwards"
      : offsetLowerMs > budget || offsetUpperMs < -budget ? "misaligned"
      : boundMs <= budget && spans.every((span) => span <= BURST_CLOCK_LIMITS.maxReadSpanMs) ? "aligned"
      : "uninformative";
    return { index, status, boundMs, offsetLowerMs, offsetUpperMs, roundTripMonotonicMs,
      hostSentEpochMs: row.hostSentEpochMs, hostReceivedEpochMs: row.hostReceivedEpochMs,
      hostSentMonotonicMs: row.hostSentMonotonicMs };
  });
  const count = (status: ProbeMeasurement["status"]) => measurements.filter((row) => row.status === status).length;
  if (count("invalid")) reasons.push("invalid_samples");
  if (count("backwards")) reasons.push("clock_backwards_during_probe");
  if (count("misaligned")) reasons.push("alignment_uncertainty_exceeded");
  const usable = measurements.filter((row): row is MeasuredProbe => row.status === "aligned");
  if (usable.length < 2) reasons.push("insufficient_samples");
  const gapsMs = usable.slice(1).map((row, i) => row.hostSentMonotonicMs - usable[i].hostSentMonotonicMs);
  if (finite(maxGapMs) && gapsMs.some((gap) => gap > maxGapMs)) reasons.push("probe_gap_exceeded");
  const captureCoverage = coverage(usable[0]?.hostSentEpochMs, usable.at(-1)?.hostReceivedEpochMs,
    { startEpochMs, endEpochMs, coverageToleranceMs });
  if (!captureCoverage.passed) reasons.push("capture_coverage_incomplete");
  // Every answered probe is also a paired remote reading, slow transport or not.
  const remote = analyzeClockSeries(samples.filter((_row, index) =>
    !["error", "invalid"].includes(measurements[index].status)),
    { epochField: "remoteEpochMs", monoField: "remoteMonotonicMs", spanField: "remoteReadSpanMs", maxGapMs: null });
  const roundTrips = measurements.map((row) => "roundTripMonotonicMs" in row ? row.roundTripMonotonicMs : undefined)
    .filter(finite).sort((a, b) => a - b);
  const violations = measurements.filter((row) => ["invalid", "backwards", "misaligned"].includes(row.status));
  return { passed: reasons.length === 0, reasons, sampleCount: samples.length, usableSampleCount: usable.length,
    uninformativeSampleCount: count("uninformative"), errorSampleCount: count("error"), errorCounts,
    misalignedSampleCount: count("misaligned"), invalidSampleCount: count("invalid"),
    uncertaintyBudgetMs: budget, maxUncertaintyMs: usable.length ? Math.max(...usable.map((row) => row.boundMs)) : null,
    // Descriptive intersection of the usable offset intervals; never applied.
    offsetIntervalMs: usable.length ? { lower: Math.max(...usable.map((row) => row.offsetLowerMs)),
      upper: Math.min(...usable.map((row) => row.offsetUpperMs)) } : null,
    roundTripMs: roundTrips.length ? { median: roundTrips[Math.floor((roundTrips.length - 1) / 2)],
      max: roundTrips.at(-1) } : null,
    maxProbeGapMs: gapsMs.length ? Math.max(...gapsMs) : null, coverage: captureCoverage,
    remoteClock: { gated: false, fittedSlewPpm: remote.fittedSlewPpm, rawResidualRangeMs: remote.rawResidualRangeMs,
      maxWindowDriftMs: remote.maxWindowDriftMs, maxResidualIncrementMs: remote.maxResidualIncrementMs,
      stepCount: remote.stepViolationCount, slowReadCount: remote.slowReadCount, maxReadSpanMs: remote.maxReadSpanMs },
    violations: violations.slice(0, MAX_REPORTED_VIOLATIONS) };
}
