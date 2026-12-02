import { dig } from "../load/json-lib.ts";
import type { BackendEvent, Unchecked } from "../types/backend-event.ts";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const observed = (value: unknown): number | null => finite(value) ? value : null;
/** Whether an admission record says its request held a borrowed slot, as Tyr sent it. */
const borrowedConcurrency = (admission: unknown): unknown => dig(admission, "resources", "borrowedConcurrency");

/** One setup request of a burst trial, as far as these summaries read it. */
export interface BurstSetupRequest {
  requestId: string;
  /**
   * Tyr's admission record for the request, as it was sent. Its
   * `resources.borrowedConcurrency` says whether the request held a borrowed slot.
   */
  admission?: unknown;
  /** The request's HTTP attempt, when the load summary recorded one. */
  attempt?: { outcome?: string | null; endedAtEpochMs?: number | null } | null;
}

/** An epoch time that may not have been observed. */
type ObservedTime = number | null | undefined;

/** What became of one request that was admitted on a borrowed slot. */
export interface OriginalBorrower {
  requestId: string;
  /** The attempt's outcome, or "missing" when it has no attempt. */
  outcome: string;
  completedAtEpochMs: number | null;
  remainingStreamMs: number | null;
}

export interface OriginalBorrowers {
  /** True when every setup request says whether it borrowed. */
  attributionComplete: boolean;
  borrowedRequestCount: number;
  completedCount: number;
  allStreamsCompleted: boolean;
  lastCompletedAtEpochMs: number | null;
  lastCompletionDelayMs: number | null;
  afterAccountingZeroMs: number | null;
  borrowers: OriginalBorrower[];
}

/** Track the original borrowed requests, independently of current occupancy. */
export function summarizeOriginalBorrowers({ setup = [], returnedAtEpochMs, accountingZeroEpochMs }: {
  setup?: readonly BurstSetupRequest[];
  returnedAtEpochMs?: ObservedTime;
  accountingZeroEpochMs?: ObservedTime;
} = {}): OriginalBorrowers {
  const attributionComplete = setup.length > 0 && setup.every((request) =>
    typeof borrowedConcurrency(request.admission) === "boolean");
  const borrowers = setup.filter((request) => borrowedConcurrency(request.admission) === true)
    .map(({ requestId, attempt }): OriginalBorrower => {
      const completedAtEpochMs = attempt?.outcome === "completed" ? observed(attempt.endedAtEpochMs) : null;
      return { requestId, outcome: attempt?.outcome ?? "missing", completedAtEpochMs,
        remainingStreamMs: finite(completedAtEpochMs) && finite(returnedAtEpochMs)
          ? completedAtEpochMs - returnedAtEpochMs : null };
    });
  const completedCount = borrowers.filter((request) => finite(request.completedAtEpochMs)).length;
  const allStreamsCompleted = attributionComplete && borrowers.length > 0 && completedCount === borrowers.length;
  // A last observed completion is not the final borrower completion if any
  // borrowed request is missing or still censored. Every borrower has a
  // completion time when this is taken, so the filter drops nothing.
  const lastCompletedAtEpochMs = allStreamsCompleted
    ? Math.max(...borrowers.map((request) => request.completedAtEpochMs).filter(finite)) : null;
  return { attributionComplete, borrowedRequestCount: borrowers.length, completedCount, allStreamsCompleted,
    lastCompletedAtEpochMs,
    lastCompletionDelayMs: finite(lastCompletedAtEpochMs) && finite(returnedAtEpochMs)
      ? lastCompletedAtEpochMs - returnedAtEpochMs : null,
    // This signed difference uses the observed upper endpoint of accounting
    // zero. It is not an exact physical capacity-reclamation interval.
    afterAccountingZeroMs: finite(lastCompletedAtEpochMs) && finite(accountingZeroEpochMs)
      ? lastCompletedAtEpochMs - accountingZeroEpochMs : null,
    borrowers };
}

/** A line of the engine observer's event log as it was read back: each value is checked where it is used. */
export type ObserverRow = Unchecked<BackendEvent>;

type KvSample = ObserverRow & { kvUsage: number };
type TimedSample = ObserverRow & { atEpochMs: number };
type IdentitySample = TimedSample & { runningRequestIds: unknown[]; waitingRequestIds: unknown[] };

const validKv = (sample: ObserverRow): sample is KvSample =>
  finite(sample.kvUsage) && sample.kvUsage >= 0 && sample.kvUsage <= 1;

export interface PressureSummary {
  pressureSampleCount: number;
  validKvSampleCount: number;
  missingOrInvalidKvSampleCount: number;
  maxKvUsage: number | null;
  saturationSampleCount: number | null;
  firstSaturationAtEpochMs: number | null;
}

function pressureSummary(samples: readonly ObserverRow[], saturationThreshold: number): PressureSummary {
  const usable = samples.filter(validKv);
  const saturated = usable.filter((sample) => sample.kvUsage >= saturationThreshold);
  const times = saturated.map((sample) => sample.atEpochMs).filter(finite);
  return { pressureSampleCount: samples.length, validKvSampleCount: usable.length,
    missingOrInvalidKvSampleCount: samples.length - usable.length,
    maxKvUsage: usable.length ? Math.max(...usable.map((sample) => sample.kvUsage)) : null,
    // Samples are observations, not durations: the scheduler observer does
    // not provide uninterrupted sampling while the engine is idle.
    saturationSampleCount: usable.length ? saturated.length : null,
    firstSaturationAtEpochMs: times.length ? Math.min(...times) : null };
}

type SchedulerState = "running" | "waiting";

/** One borrowed request seen in a different scheduler state in consecutive samples. */
export interface BorrowerTransition {
  requestId: string;
  from: SchedulerState;
  to: SchedulerState;
  lowerEpochMs: number;
  upperEpochMs: number;
}

export interface BorrowerTransitions {
  identitySampleCount: number;
  runningToWaitingCount: number | null;
  waitingToRunningCount: number | null;
  transitions: BorrowerTransition[];
}

function borrowerTransitions(
  pressure: readonly ObserverRow[],
  setup: readonly BurstSetupRequest[],
  returnedAtEpochMs: ObservedTime,
  horizonEpochMs: ObservedTime,
): BorrowerTransitions | null {
  if (!finite(returnedAtEpochMs) || !finite(horizonEpochMs) || horizonEpochMs <= returnedAtEpochMs) return null;
  const ids = setup.filter((request) => borrowedConcurrency(request.admission) === true)
    .map((request) => request.requestId);
  const hasIdentities = (sample: TimedSample): sample is IdentitySample =>
    Array.isArray(sample.runningRequestIds) && Array.isArray(sample.waitingRequestIds);
  const state = (sample: IdentitySample, id: string): SchedulerState | null => {
    const running = sample.runningRequestIds.includes(id), waiting = sample.waitingRequestIds.includes(id);
    return running === waiting ? null : running ? "running" : "waiting";
  };
  const samples = pressure.filter((sample): sample is TimedSample => finite(sample.atEpochMs))
    .sort((a, b) => a.atEpochMs - b.atEpochMs);
  const transitions: BorrowerTransition[] = [];
  let previous: IdentitySample | null = null, identitySampleCount = 0;
  for (const sample of samples) {
    if (sample.atEpochMs >= horizonEpochMs) break;
    if (!hasIdentities(sample)) { previous = null; continue; }
    if (sample.atEpochMs >= returnedAtEpochMs) {
      identitySampleCount++;
      if (previous) for (const requestId of ids) {
        const from = state(previous, requestId), to = state(sample, requestId);
        if (from && to && from !== to) transitions.push({ requestId, from, to,
          lowerEpochMs: previous.atEpochMs, upperEpochMs: sample.atEpochMs });
      }
    }
    previous = sample;
  }
  return { identitySampleCount,
    runningToWaitingCount: identitySampleCount ? transitions.filter((transition) => transition.from === "running").length : null,
    waitingToRunningCount: identitySampleCount ? transitions.filter((transition) => transition.from === "waiting").length : null,
    transitions };
}

/** The part of an arm summary that carries the engine's preemption counter. */
export interface PreemptionSource {
  vllm?: { preemptions?: { start?: unknown; end?: unknown; delta?: unknown } | null } | null;
}

export interface BurstEnginePressure {
  saturationThreshold: number;
  /** Every pressure sample of the capture. */
  capture: PressureSummary;
  /** The samples from the demand return up to the horizon, when both are known. */
  returnWindow: (PressureSummary & { firstSaturationDelayMs: number | null }) | null;
  preemptionsDuringArm: { start: number | null; end: number | null; delta: number | null };
  originalBorrowerTransitions: BorrowerTransitions | null;
}

/** Descriptive scheduler observations; no timing, workload or validity gates. */
export function summarizeBurstEnginePressure({ backendEvents = [], armSummary, setup = [],
  returnedAtEpochMs, horizonEpochMs }: {
  backendEvents?: readonly ObserverRow[];
  armSummary?: PreemptionSource | null;
  setup?: readonly BurstSetupRequest[];
  returnedAtEpochMs?: ObservedTime;
  horizonEpochMs?: ObservedTime;
} = {}): BurstEnginePressure {
  const saturationThreshold = 1;
  const pressure = backendEvents.filter((event) => event.event === "pressure");
  const windowSummary = finite(returnedAtEpochMs) && finite(horizonEpochMs) && horizonEpochMs > returnedAtEpochMs
    ? pressureSummary(pressure.filter((sample) => finite(sample.atEpochMs) &&
      sample.atEpochMs >= returnedAtEpochMs && sample.atEpochMs < horizonEpochMs), saturationThreshold) : null;
  const preemptions = armSummary?.vllm?.preemptions;
  const delta = preemptions?.delta;
  return { saturationThreshold,
    capture: pressureSummary(pressure, saturationThreshold),
    // A window summary exists only when the return time is known.
    returnWindow: windowSummary && finite(returnedAtEpochMs) ? { ...windowSummary,
      firstSaturationDelayMs: finite(windowSummary.firstSaturationAtEpochMs)
        ? windowSummary.firstSaturationAtEpochMs - returnedAtEpochMs : null } : null,
    // The counter spans the measured arm, so it cannot identify the request,
    // instant or cause of a particular observed scheduler state transition.
    preemptionsDuringArm: { start: observed(preemptions?.start), end: observed(preemptions?.end),
      delta: finite(delta) && delta >= 0 ? delta : null },
    originalBorrowerTransitions: borrowerTransitions(pressure, setup, returnedAtEpochMs, horizonEpochMs) };
}
