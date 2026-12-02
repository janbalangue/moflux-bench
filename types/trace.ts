/**
 * The request trace: the immutable list of arrivals that every admission arm
 * replays.
 *
 * `load/trace-lib.ts` builds and validates it, the load generator replays it,
 * and `results/` keeps one per seed as `trace-seed-<n>.json`. This file is the
 * only place these shapes are declared. Modules import them from here instead
 * of describing the trace again, so a misspelled field fails `npm run check`
 * instead of reading as `undefined` at run time.
 *
 * Everything here is a type, so nothing in this file exists at run time.
 */

/** The two traffic classes of the benchmark workload. */
export type RequestClass = "interactive" | "batch";

/** How per-request sizes are drawn. */
export type SizeDistribution = "uniform" | "lognormal";

/**
 * Trace format version.
 *
 * 1: uniform sizes, one interactive window.
 * 2: per-request lognormal sizes.
 * 3: a second interactive arrival window. A version-3 trace may also carry
 *    lognormal sizes.
 */
export type TraceVersion = 1 | 2 | 3;

/**
 * The part of a load-generator configuration that decides the trace.
 *
 * A configuration usually carries more than this (targets, drain bounds and so
 * on). Only these fields reach the trace, so only these can change its hash.
 */
export interface TraceConfig {
  durationMs: number;
  seed: number;
  interactiveRps: number;
  interactiveInputChars: number;
  interactiveMaxTokens: number;
  batchStartMs: number;
  batchDurationMs: number;
  batchRps: number;
  batchInputChars: number;
  batchMaxTokens: number;
  /** Each entry carries this many retry, target and provider draws. */
  maxAttempts: number;
  backoffBaseMs: number;
  /**
   * A command-line string. "lognormal" selects per-request sizes; any other
   * value, or none, means uniform.
   */
  sizeDistribution?: string;
  interactiveSizeSigma?: number;
  batchSizeSigma?: number;
  interactiveStartMs?: number;
  interactiveDurationMs?: number;
  interactiveResumeStartMs?: number;
  interactiveResumeDurationMs?: number;
  /** Greater than zero selects the two-window interactive schedule. */
  interactiveResumeRps?: number;
}

/**
 * The workload a trace records about itself.
 *
 * Its JSON is part of the trace hash, so the optional groups are left out
 * entirely, not written as defaults, when a configuration does not use them.
 * That is what keeps a version-1 trace hashing as it always has.
 */
export interface TraceWorkload {
  durationMs: number;
  seed: number;
  interactiveRps: number;
  interactiveInputChars: number;
  interactiveMaxTokens: number;
  batchStartMs: number;
  batchDurationMs: number;
  batchRps: number;
  batchInputChars: number;
  batchMaxTokens: number;
  maxAttempts: number;
  backoffBaseMs: number;
  /** Present only for lognormal sizes. */
  sizeDistribution?: "lognormal";
  interactiveSizeSigma?: number;
  batchSizeSigma?: number;
  /** Present only for the two-window interactive schedule. */
  interactiveStartMs?: number;
  interactiveDurationMs?: number;
  interactiveResumeStartMs?: number;
  interactiveResumeDurationMs?: number;
  interactiveResumeRps?: number;
}

/** One arrival window of the interactive class. */
export interface InteractiveWindow {
  /** Names the window's random stream and prefixes its request ids. */
  label: "interactive" | "interactive-resume";
  startMs: number;
  durationMs: number;
  rps: number;
}

/** Median and clamp for one size dimension of one class. */
export interface SizeRange {
  median: number;
  min: number;
  max: number;
}

/** Per-class size bounds for lognormal draws. */
export interface SizeBounds {
  /** Unset when the configuration names no spread for the class. */
  sigma: number | undefined;
  inputChars: SizeRange;
  maxTokens: SizeRange;
}

/** One planned request. */
export interface TraceEntry {
  id: string;
  class: RequestClass;
  /** Offset from the start of the run, in milliseconds. */
  arrivalMs: number;
  /** One backoff multiplier per attempt. */
  retryJitter: number[];
  /** One target draw per attempt; the load generator maps it to a replica. */
  targetSlots: number[];
  /** One provider-simulator seed per attempt. */
  providerSeeds: number[];
  /** Per-request sizes. Absent when the request uses its class constant. */
  inputChars?: number;
  maxTokens?: number;
}

/** Planned logical request counts. */
export interface TracePlanned {
  interactive: number;
  batch: number;
  total: number;
}

/** The four fields the trace hash covers, in the order they are hashed. */
export interface TraceBody {
  version: TraceVersion;
  workload: TraceWorkload;
  planned: TracePlanned;
  entries: TraceEntry[];
}

/** A complete request trace, as replayed and as stored under `results/`. */
export interface RequestTrace extends TraceBody {
  /** SHA-256 of the JSON of version, workload, planned and entries. */
  hash: string;
  /**
   * Set only on backend-availability traces, which rearrange a built trace
   * under a named protocol. Not covered by the hash.
   */
  availabilityProtocol?: string;
}
