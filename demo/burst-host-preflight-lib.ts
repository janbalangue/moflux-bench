import { performance } from "node:perf_hooks";
import { setTimeout as sleepFor } from "node:timers/promises";
import { keysOf } from "../load/json-lib.ts";

/** How long the preflight may wait, and how it samples the host. */
export interface PreflightPolicy {
  timeoutMs: number;
  /** How long the host must stay quiet before the preflight passes. */
  quietWindowMs: number;
  intervalMs: number;
  /** The longest a read may take, and the longest gap between two samples. */
  maxSampleGapMs: number;
}

export const BURST_HOST_PREFLIGHT_POLICY: Readonly<PreflightPolicy> = Object.freeze({
  timeoutMs: 60_000, quietWindowMs: 10_000, intervalMs: 1_000, maxSampleGapMs: 1_500,
});

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const counter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const PRESSURE_LEVELS: readonly unknown[] = ["normal", "warn", "critical"];
const DEADLINE = Symbol("preflight deadline");

function checkedPolicy(policy: Partial<PreflightPolicy> | undefined): PreflightPolicy {
  const result = { ...BURST_HOST_PREFLIGHT_POLICY, ...policy };
  if (!Object.values(result).every((value) => finite(value) && value > 0) ||
      result.quietWindowMs > result.timeoutMs || result.intervalMs > result.maxSampleGapMs) {
    throw new TypeError("invalid burst host preflight policy");
  }
  return result;
}

/** What one read of the host reports. A reading may carry more, and all of it stays on the sample. */
export interface HostPressure {
  memory?: { pressure?: string | null } | null;
  vm?: { swapouts?: number | null; pageSizeBytes?: number | null } | null;
}

/** One preflight sample: a reading, when it was taken, and what counts against it. */
export interface HostPreflightSample extends HostPressure {
  /** Offsets from the start of the preflight. `atMs` is when the read completed. */
  startedAtMs?: number;
  completedAtMs?: number;
  atMs?: number;
  /** Set when the read failed or ran past the deadline. */
  error?: string;
  /** Why this sample cannot extend a quiet window. Empty for a clean sample. */
  reasons?: string[];
  quietForMs?: number;
}

/** A sample with nothing against it: every value the quiet window reads is a real number. */
interface QuietSample extends HostPreflightSample {
  startedAtMs: number;
  completedAtMs: number;
  atMs: number;
  vm: { swapouts: number; pageSizeBytes: number };
}

/**
 * True for a sample with no reasons against it. The value checks restate what
 * an empty reasons list already established, in a form the compiler can follow.
 */
const isQuiet = (sample: HostPreflightSample | null | undefined, reasons: readonly string[]): sample is QuietSample =>
  reasons.length === 0 && finite(sample?.startedAtMs) && finite(sample?.completedAtMs) && finite(sample?.atMs) &&
  counter(sample?.vm?.swapouts) && positiveInteger(sample?.vm?.pageSizeBytes);

function reasonsForSample(
  sample: HostPreflightSample | null | undefined,
  previous: HostPreflightSample | null | undefined,
  policy: PreflightPolicy,
): string[] {
  const reasons: string[] = [];
  if (!sample || typeof sample !== "object") return ["missing_sample"];
  if (typeof sample.error === "string") reasons.push("read_error");
  if (!finite(sample.startedAtMs) || !finite(sample.completedAtMs) || !finite(sample.atMs) ||
      sample.startedAtMs < 0 || sample.completedAtMs < sample.startedAtMs ||
      sample.atMs !== sample.completedAtMs) reasons.push("invalid_sample_timing");
  else {
    if (sample.completedAtMs - sample.startedAtMs > policy.maxSampleGapMs) reasons.push("slow_sample");
    if (previous && (!finite(previous.atMs) || sample.startedAtMs < previous.atMs ||
        sample.atMs <= previous.atMs || sample.atMs - previous.atMs > policy.maxSampleGapMs)) {
      reasons.push("sample_gap_or_clock_regression");
    }
  }
  if (!PRESSURE_LEVELS.includes(sample.memory?.pressure)) reasons.push("missing_memory_pressure");
  else if (sample.memory?.pressure !== "normal") reasons.push(`memory_pressure_${sample.memory?.pressure}`);
  if (!counter(sample.vm?.swapouts)) reasons.push("invalid_swapout_counter");
  if (!positiveInteger(sample.vm?.pageSizeBytes)) reasons.push("invalid_page_size");
  if (previous && counter(sample.vm?.swapouts) && counter(previous.vm?.swapouts)) {
    if (sample.vm.swapouts < previous.vm.swapouts) reasons.push("swapout_counter_regression");
    else if (sample.vm.swapouts > previous.vm.swapouts) reasons.push("swapouts_increased");
  }
  if (previous?.vm?.pageSizeBytes && sample.vm?.pageSizeBytes !== previous.vm.pageSizeBytes) {
    reasons.push("page_size_changed");
  }
  return reasons;
}

/** A preflight result as it was saved. Its readiness is recomputed, so nothing in it is assumed. */
export interface HostPreflightResult extends Partial<PreflightPolicy> {
  schemaVersion?: number;
  durationMs?: number;
  samples?: HostPreflightSample[];
  status?: string;
  passed?: boolean;
}

/** The run of clean samples that ends at the latest sample. */
export interface QuietWindow {
  startMs: number;
  endMs: number;
  durationMs: number;
  sampleCount: number;
  startIndex: number;
  endIndex: number;
  swapouts: number;
  pageSizeBytes: number;
}

export interface PreflightObservation {
  index: number;
  atMs: number | null;
  reasons: string[];
  quietForMs: number;
}

/** Readiness as recomputed from the raw samples. */
export interface PreflightAnalysis {
  passed: boolean;
  status: "ready" | "not_ready";
  reason: string;
  sampleCount: number;
  quietWindow: QuietWindow | null;
  errors: string[];
  observations: PreflightObservation[];
}

function analyzeSamples(
  result: HostPreflightResult | null | undefined,
  expectedPolicy: Partial<PreflightPolicy> | undefined,
): PreflightAnalysis {
  const policy = checkedPolicy(expectedPolicy);
  const errors: string[] = [];
  if (result?.schemaVersion !== 1) errors.push("invalid_schema_version");
  for (const key of keysOf(BURST_HOST_PREFLIGHT_POLICY)) {
    if (result?.[key] !== policy[key]) errors.push(`policy_mismatch_${key}`);
  }
  if (!finite(result?.durationMs) || result.durationMs < 0 || result.durationMs > policy.timeoutMs) {
    errors.push("invalid_duration");
  }
  const samples = Array.isArray(result?.samples) ? result.samples : [];
  if (samples.length === 0) errors.push("missing_samples");
  let previous: HostPreflightSample | undefined;
  let quietStart: { sample: QuietSample; index: number } | undefined;
  let quietCount = 0;
  let quietWindow: QuietWindow | null = null;
  const observations: PreflightObservation[] = [];
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index];
    const reasons = reasonsForSample(sample, previous, policy);
    if (finite(sample?.atMs) && (sample.atMs > policy.timeoutMs || sample.atMs > Number(result?.durationMs))) {
      reasons.push("sample_after_deadline_or_result");
    }
    // A broken interval can start a new candidate only on the following clean sample.
    if (!isQuiet(sample, reasons)) { quietStart = undefined; quietCount = 0; quietWindow = null; }
    else {
      if (!quietStart) { quietStart = { sample, index }; quietCount = 0; }
      quietCount++;
      const durationMs = sample.startedAtMs - quietStart.sample.completedAtMs;
      quietWindow = { startMs: quietStart.sample.completedAtMs, endMs: sample.startedAtMs,
        durationMs: Math.max(0, durationMs), sampleCount: quietCount,
        startIndex: quietStart.index, endIndex: index, swapouts: sample.vm.swapouts,
        pageSizeBytes: sample.vm.pageSizeBytes };
    }
    observations.push({ index, atMs: sample?.atMs ?? null, reasons,
      quietForMs: quietWindow?.durationMs ?? 0 });
    previous = sample;
  }
  // Require the final evidence to be fresh; an old quiet window cannot justify a later start.
  const lastAtMs = samples.at(-1)?.atMs;
  if (samples.length && finite(result?.durationMs) && finite(lastAtMs) &&
      result.durationMs - lastAtMs > policy.maxSampleGapMs) errors.push("stale_final_sample");
  const passed = errors.length === 0 && quietWindow !== null && quietWindow.durationMs >= policy.quietWindowMs;
  return { passed, status: passed ? "ready" : "not_ready",
    reason: passed ? "normal_pressure_and_no_swapout_growth" : errors[0] ??
      observations.at(-1)?.reasons[0] ?? "quiet_window_incomplete",
    sampleCount: samples.length, quietWindow, errors, observations };
}

/** Recompute readiness from raw samples; never accept a stored `passed` flag as evidence. */
export function summarizeBurstHostPreflight(
  result: HostPreflightResult | null | undefined,
  expectedPolicy: Partial<PreflightPolicy> = BURST_HOST_PREFLIGHT_POLICY,
): PreflightAnalysis {
  const analysis = analyzeSamples(result, expectedPolicy);
  if (result?.status === "ready" && result?.passed === true) return analysis;
  return { ...analysis, passed: false, status: "not_ready", reason: "preflight_did_not_finish_ready",
    errors: [...analysis.errors, "preflight_did_not_finish_ready"] };
}

function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? new DOMException("Burst host preflight canceled", "AbortError");
}

/** Bound even an unresponsive read/sleeper, and detach every abort listener/timer. */
async function bounded<Result>(
  operation: () => Result | PromiseLike<Result>,
  signal: AbortSignal | null | undefined,
  remainingMs: number,
): Promise<Result | typeof DEADLINE> {
  throwIfAborted(signal);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const limit = new Promise<typeof DEADLINE>((resolve, reject) => {
    timer = setTimeout(() => resolve(DEADLINE), Math.max(0, remainingMs));
    if (signal) {
      onAbort = () => reject(signal.reason ?? new DOMException("Burst host preflight canceled", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try { return await Promise.race([Promise.resolve().then(operation), limit]); }
  finally { clearTimeout(timer); if (onAbort) signal?.removeEventListener("abort", onAbort); }
}

/** The samples and timing of one preflight, before its verdict. */
type PreflightEvidence = PreflightPolicy & {
  schemaVersion: number;
  samples: HostPreflightSample[];
  durationMs: number;
};

/** A finished preflight: its evidence, how it ended, and the verdict recomputed from the samples. */
export type HostPreflightRun = PreflightEvidence & {
  status: "ready" | "timeout";
  passed: boolean;
  validation: PreflightAnalysis;
};

export interface HostPreflightOptions {
  /** Reads the host's memory pressure and swap counters. */
  readPressure?: (options: { signal: AbortSignal | null | undefined }) => unknown;
  sleep?: (ms: number, options: { signal: AbortSignal | null | undefined }) => unknown;
  /** A monotonic clock, in milliseconds. */
  now?: () => number;
  signal?: AbortSignal | null;
  /** Called with every sample, and awaited. */
  onSample?: (sample: HostPreflightSample) => unknown;
  timeoutMs?: number;
  quietWindowMs?: number;
  intervalMs?: number;
}

/** Wait after engine warm-up, before trace collection. Performs no host mutations. */
export async function waitForBurstHostReady({ readPressure, sleep = (ms) => sleepFor(ms),
  now = () => performance.now(), signal, onSample = () => {},
  timeoutMs = BURST_HOST_PREFLIGHT_POLICY.timeoutMs,
  quietWindowMs = BURST_HOST_PREFLIGHT_POLICY.quietWindowMs,
  intervalMs = BURST_HOST_PREFLIGHT_POLICY.intervalMs }: HostPreflightOptions = {}): Promise<HostPreflightRun> {
  if (typeof readPressure !== "function" || typeof sleep !== "function" ||
      typeof now !== "function" || typeof onSample !== "function") throw new TypeError("invalid preflight callback");
  const policy = checkedPolicy({ timeoutMs, quietWindowMs, intervalMs });
  throwIfAborted(signal);
  const origin = now();
  if (!finite(origin)) throw new TypeError("preflight clock must be finite");
  let lastNow = origin;
  const elapsed = () => {
    const current = now();
    if (!finite(current) || current < lastNow) throw new Error("preflight monotonic clock regressed or is invalid");
    lastNow = current;
    return current - origin;
  };
  const result: PreflightEvidence = { schemaVersion: 1, ...policy, samples: [], durationMs: 0 };
  const finish = (status: "ready" | "timeout"): HostPreflightRun => {
    const completed = { ...result, status, passed: status === "ready" };
    const validation = summarizeBurstHostPreflight(completed, policy);
    return { ...completed, passed: completed.passed && validation.passed, validation };
  };
  while (true) {
    throwIfAborted(signal);
    const startedAtMs = elapsed();
    if (startedAtMs >= timeoutMs) { result.durationMs = timeoutMs; return finish("timeout"); }
    let pressure: unknown;
    let error: string | undefined;
    try {
      pressure = await bounded(() => readPressure({ signal }), signal, timeoutMs - startedAtMs);
      if (pressure === DEADLINE) error = "host pressure read exceeded preflight deadline";
    } catch (cause) {
      throwIfAborted(signal);
      error = cause instanceof Error ? cause.message : String(cause);
    }
    throwIfAborted(signal);
    const completedAtMs = elapsed();
    result.durationMs = Math.min(timeoutMs, completedAtMs);
    const sample: HostPreflightSample = { ...(pressure !== DEADLINE && pressure && typeof pressure === "object" ? pressure : {}),
      startedAtMs, completedAtMs, atMs: completedAtMs, ...(error === undefined ? {} : { error }) };
    result.samples.push(sample);
    const validation = analyzeSamples(result, policy);
    // The sample just pushed is the last one observed.
    const observation = validation.observations[validation.observations.length - 1];
    sample.reasons = [...observation.reasons];
    sample.quietForMs = observation.quietForMs;
    // Logging is deliberately awaited: failures must remain visible to the caller.
    const logged = await bounded(() => onSample(sample), signal, Math.max(0, timeoutMs - completedAtMs));
    if (logged === DEADLINE || pressure === DEADLINE || completedAtMs >= timeoutMs) return finish("timeout");
    result.durationMs = Math.min(timeoutMs, elapsed());
    if (analyzeSamples(result, policy).passed) return finish("ready");
    const remainingMs = timeoutMs - elapsed();
    if (remainingMs <= 0) { result.durationMs = timeoutMs; return finish("timeout"); }
    const slept = await bounded(() => sleep(Math.min(intervalMs, remainingMs), { signal }), signal, remainingMs);
    if (slept === DEADLINE) { result.durationMs = timeoutMs; return finish("timeout"); }
  }
}
