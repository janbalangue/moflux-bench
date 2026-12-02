/** Reporting only: no inference, policy changes, or class attribution from engine gauges. */
import type { DemandReturn, ManagedSample } from "../types/arm-telemetry.ts";
import type { EngineSample } from "../types/vllm.ts";

const number = (value: unknown): number | null => value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value))
  ? Number(value) : null;

/** One completed request's times. A summary from before completion times were recorded lacks one. */
export interface BorrowPhaseSample {
  arrivalMs?: number | null;
  completedAtMs?: number | null;
}

/** The part of a load summary that borrow accounting reads. */
export interface BorrowAccountingSource {
  classes?: { batch?: { phaseSamples?: BorrowPhaseSample[] | null } | null } | null;
}

/** Where the borrow phase starts and ends, as offsets into the run. */
export interface BorrowPhase {
  batchStartMs: number;
  interactiveResumeStartMs: number;
}

/** Completions counted one way. Both values are null when a timestamp is missing. */
export interface BorrowCount {
  completed: number | null;
  goodputRps: number | null;
}

export interface BorrowAccounting {
  fromMs: number;
  toMs: number;
  arrivalCohort: BorrowCount;
  completionWindow: BorrowCount;
  note: string;
}

export function summarizeBorrowAccounting(
  loadgen: BorrowAccountingSource | null | undefined,
  workload: BorrowPhase,
): BorrowAccounting {
  const fromMs = workload.batchStartMs;
  const toMs = workload.interactiveResumeStartMs;
  const samples = loadgen?.classes?.batch?.phaseSamples;
  const summarize = (field: "arrivalMs" | "completedAtMs"): BorrowCount => {
    const available = Array.isArray(samples) && samples.every((s) => number(s[field]) !== null);
    // Every time read here passed the check above, so Number() only restates it.
    const completed = available
      ? samples.filter((s) => Number(s[field]) >= fromMs && Number(s[field]) < toMs).length
      : null;
    return { completed, goodputRps: completed === null || toMs <= fromMs
      ? null : Number((completed / ((toMs - fromMs) / 1000)).toFixed(3)) };
  };
  return {
    fromMs, toMs,
    arrivalCohort: summarize("arrivalMs"),
    completionWindow: summarize("completedAtMs"),
    note: "Arrival cohort counts eventual successful completions of borrow-phase arrivals; completion window counts successful completions timestamped inside that phase. Neither counts rejected or censored work as completed. Missing timestamps yield unknown values.",
  };
}

/** What the engine and the admission layer showed at one anchor. */
export interface ReturnSnapshot {
  atMs: number;
  engine: {
    sampledAtMs: number;
    sampleLagMs: number;
    running: number | null;
    waiting: number | null;
    kvCacheUsage: number | null;
  } | null;
  admission: {
    sampledAtMs: number;
    sampleLagMs: number;
    batchInFlight: number | null;
    batchBorrowedConcurrent: number | null;
    interactiveProtectedConcurrent: number | null;
  } | null;
}

export interface ReturnEvidence {
  observedDemandReturn: ReturnSnapshot | null;
  grantFloorRestored: ReturnSnapshot | null;
  note: string;
}

export function correlateReturnEvidence(
  engineSamples: readonly EngineSample[] = [],
  managedSamples: readonly ManagedSample[] = [],
  demandReturn: DemandReturn = {},
): ReturnEvidence {
  const engines = [...engineSamples].sort((a, b) => a.atMs - b.atMs);
  const admissions = [...managedSamples].sort((a, b) => a.offsetMs - b.offsetMs);
  const snapshot = (time: unknown): ReturnSnapshot | null => {
    const atMs = number(time);
    if (atMs === null) return null;
    const e = engines.find((s) => number(s.atMs) !== null && s.atMs >= atMs);
    const a = admissions.find((s) => number(s.offsetMs) !== null && s.offsetMs >= atMs);
    return {
      atMs,
      engine: e ? {
        sampledAtMs: e.atMs, sampleLagMs: e.atMs - atMs,
        running: number(e.snapshot?.gauges?.running), waiting: number(e.snapshot?.gauges?.waiting),
        kvCacheUsage: number(e.snapshot?.gauges?.kvCacheUsage),
      } : null,
      admission: a ? {
        sampledAtMs: a.offsetMs, sampleLagMs: a.offsetMs - atMs,
        batchInFlight: number(a.classes?.batch?.inFlight),
        batchBorrowedConcurrent: number(a.classes?.batch?.borrowedConcurrent),
        interactiveProtectedConcurrent: number(a.classes?.interactive?.limits?.protectedConcurrent),
      } : null,
    };
  };
  return {
    observedDemandReturn: snapshot(demandReturn.benchmarkMarkedActiveAtMs),
    grantFloorRestored: snapshot(demandReturn.floorRestoredAtMs),
    note: "Offsets share the arm sampler origin. Each snapshot is the first sample at or after its anchor; inspect sample lag. Borrowed occupancy is admission-side only. Engine gauges are aggregate and cannot establish batch KV residency, interactive queue time, or physical reclamation. Missing anchors or samples remain unknown.",
  };
}
