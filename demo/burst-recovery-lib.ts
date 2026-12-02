import { buildTrace, traceHash } from "../load/trace-lib.ts";
import { VLLM_METAL_LONG_CONTEXT_WORKLOAD } from "./vllm-contention-lib.ts";
import { summarizeAdmissionProvenance } from "./admission-provenance-lib.ts";
import type { ObservedProvenanceEvent } from "./admission-provenance-lib.ts";
import { summarizeOriginalBorrowers, summarizeBurstEnginePressure } from "./burst-recovery-diagnostics-lib.ts";
import { BURST_V4_UNCERTAINTY_MS, burstV4ClockGates, burstV4Preflight, burstV4Setup, widenBracket } from "./burst-v4-analysis-lib.ts";
import type { BurstPreflightEvidence, BurstV4Setup, SetupCheckpoint, WidenedBracket } from "./burst-v4-analysis-lib.ts";
import { dig, keysOf } from "../load/json-lib.ts";
import type { ManagedSample } from "../types/arm-telemetry.ts";
import type { BackendEvent, Unchecked } from "../types/backend-event.ts";
import type { BurstTiming } from "../types/burst-timing.ts";
import type { AttemptSample, LoadSummary } from "../types/summary.ts";
import type { RequestClass, RequestTrace, TraceBody, TraceEntry } from "../types/trace.ts";
import type { VllmArmResult, VllmWorkload } from "../types/vllm.ts";

export const BURST_PROTOCOL = "burst-recovery-v4";
export const BURST_PROTOCOLS: readonly string[] = Object.freeze(["burst-recovery-v1", "burst-recovery-v2", "burst-recovery-v3", BURST_PROTOCOL]);
export const BURST_VARIANTS = Object.freeze({ short: 64, long: 192 });
/** The setup length of each variant, looked up by a variant name that has been read, not yet checked. */
const TOKENS_BY_VARIANT: Readonly<Record<string, number | undefined>> = BURST_VARIANTS;
export const BURST_WORKLOAD: Readonly<VllmWorkload> = Object.freeze({
  ...VLLM_METAL_LONG_CONTEXT_WORKLOAD,
  durationMs: 155_000,
  interactiveResumeDurationMs: 90_000, interactiveResumeRps: 1,
  batchDurationMs: 125_000, batchRps: 0.5,
});
export function burstWorkload(protocol: string = BURST_PROTOCOL): Readonly<VllmWorkload> {
  if (!BURST_PROTOCOLS.includes(protocol)) throw new Error("unsupported burst recovery protocol");
  // V4 changes measurement and start conditions only; its trace is v3's.
  return ["burst-recovery-v1", "burst-recovery-v2"].includes(protocol) ? {
    ...BURST_WORKLOAD, durationMs: 105_000, interactiveResumeDurationMs: 40_000, batchDurationMs: 75_000,
  } : BURST_WORKLOAD;
}
const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const isSafeInteger = (n: unknown): n is number => Number.isSafeInteger(n);
const SLO_TTFT_MS = 5_000;
const SLO_LATENCY_MS = 30_000;
/** The demand states that show the interactive class has returned. */
const RETURNED_DEMAND: readonly unknown[] = Object.freeze(["demanding", "protected"]);
const median = (values: readonly unknown[]): number | null => {
  const a = values.filter(finite).sort((x, y) => x - y);
  return a.length ? (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2 : null;
};
const idFor = (id: string) => `moflux-bench-${id}-a1`;
const setupIds = [1, 2, 3].map((i) => idFor(`batch-setup-${i}`));
const burstIds = [1, 2].map((i) => idFor(`interactive-burst-${i}`));
/** Whether an admission record says its request held a borrowed slot, as Tyr sent it. */
const borrowed = (admission: unknown): unknown => dig(admission, "resources", "borrowedConcurrency");

export function burstTrace(seed: number, variant: string, protocol: string = BURST_PROTOCOL): RequestTrace {
  if (!BURST_PROTOCOLS.includes(protocol)) throw new Error("unsupported burst recovery protocol");
  if (!Object.hasOwn(BURST_VARIANTS, variant)) throw new Error("burst variant must be short or long");
  const base = buildTrace({ ...burstWorkload(protocol), seed });
  const entry = (id: string, cls: RequestClass, arrivalMs: number, extra: Pick<TraceEntry, "inputChars" | "maxTokens"> = {}): TraceEntry => ({ id, class: cls, arrivalMs,
    retryJitter: [1], targetSlots: [0], providerSeeds: [seed], ...extra });
  const entries = base.entries.filter((e) => e.class === "interactive" && e.arrivalMs < 25_000);
  // V1 let the batch floor expire before setup and left prefill too near return.
  // V2 primes demand just before the owned request, then staggers prefill earlier.
  const legacy = protocol === "burst-recovery-v1";
  entries.push(entry("batch-prime-1", "batch", legacy ? 25_000 : 41_000,
    legacy ? {} : { inputChars: 400, maxTokens: 1 }));
  for (let i = 1; i <= 3; i++) entries.push(entry(`batch-setup-${i}`, "batch", legacy ? 47_900 + i * 100 : 40_000 + i * 2_000,
    { maxTokens: i === 1 ? 64 : TOKENS_BY_VARIANT[variant] }));
  for (let i = 1; i <= 2; i++) entries.push(entry(`interactive-burst-${i}`, "interactive", 60_000));
  // A seed affects the stagger, never the simultaneous burst or treatment.
  const jitter = (i: number, cls: RequestClass) => ((seed * 31 + i * 17 + (cls === "batch" ? 73 : 0)) % 201) - 100;
  for (let i = 1; i < burstWorkload(protocol).interactiveResumeDurationMs / 1_000; i++) entries.push(entry(`interactive-steady-${i}`, "interactive",
    60_000 + i * 1_000 + jitter(i, "interactive")));
  for (let i = 1; i < burstWorkload(protocol).interactiveResumeDurationMs / 2_000; i++) entries.push(entry(`batch-steady-${i}`, "batch",
    60_000 + i * 2_000 + jitter(i, "batch")));
  entries.sort((a, b) => a.arrivalMs - b.arrivalMs || a.id.localeCompare(b.id));
  const trace = { ...base, entries, planned: {
    interactive: entries.filter((e) => e.class === "interactive").length,
    batch: entries.filter((e) => e.class === "batch").length, total: entries.length,
  } };
  return { ...trace, hash: traceHash(trace) };
}

export function normalizedBurstHash(trace: TraceBody): string {
  return traceHash({ ...trace, entries: trace.entries.map((e) =>
    e.id.startsWith("batch-setup-") ? { ...e, maxTokens: 64 } : e) });
}

/** The managed arm a trial ran on: where its Tyr replica listens, and the name of its pool. */
export interface BurstArm {
  port: number;
  pool: string;
}

/** One sample of the managed arm. The analysis reads a sample's pool unguarded, so each must carry one. */
export type BurstSample = ManagedSample & { pool: NonNullable<ManagedSample["pool"]> };

/** A sample with the wall-clock times of its two ends. */
type TimedSample = BurstSample & { epochMs: number; sampleStartEpochMs: number };

function provenanceFor(samples: readonly BurstSample[], arm: BurstArm) {
  const provenance = summarizeAdmissionProvenance(samples.map((s) => ({ observedAt: s.observedAt,
    replicas: [{ port: arm.port, [arm.pool]: { admissionProvenance: s.admissionProvenance } }],
  })), { pool: arm.pool });
  const baseline = dig(samples[0]?.admissionProvenance, "nextSequence");
  const end = dig(samples.at(-1)?.admissionProvenance, "nextSequence");
  const sequences = provenance.events.map((e) => e.sequence).sort((a, b) => Number(a) - Number(b));
  const continuous = isSafeInteger(baseline) && isSafeInteger(end) && end >= baseline &&
    sequences.length === end - baseline && sequences.every((s, i) => s === baseline + i);
  return { ...provenance, complete: provenance.complete && continuous,
    sequenceContinuous: continuous, baselineNextSequence: baseline ?? null, finalNextSequence: end ?? null };
}

function clockDiagnostics<Field extends string, TimeField extends string>(
  rows: readonly { [Key in Field | TimeField]?: unknown }[], field: Field, timestampField: TimeField) {
  const values = rows.map((s) => s[field]);
  const usable = values.filter(finite);
  const minErrorMs = usable.length ? Math.min(...usable) : null;
  const maxErrorMs = usable.length ? Math.max(...usable) : null;
  const rangeMs = usable.length ? Number(maxErrorMs) - Number(minErrorMs) : null;
  const timed = rows.filter((s): s is Record<Field | TimeField, number> => finite(s[field]) && finite(s[timestampField]));
  const firstTime = timed.reduce((start, s) => Math.min(start, s[timestampField]), Infinity);
  const lastTime = timed.reduce((end, s) => Math.max(end, s[timestampField]), -Infinity);
  const duration = lastTime - firstTime;
  const captureDurationMs = timed.length && finite(duration) ? duration : null;
  let fittedDriftPpm: number | null = null;
  let residualRangeMs: number | null = null;
  if (timed.length >= 2 && Number(captureDurationMs) > 0) {
    // Center relative timestamps to avoid precision loss from epoch-sized values.
    // The fit is descriptive only: the existing raw 5ms range gate stays intact.
    const meanTime = timed.reduce((sum, s) => sum + (s[timestampField] - firstTime), 0) / timed.length;
    const meanError = timed.reduce((sum, s) => sum + s[field], 0) / timed.length;
    let timeVariance = 0;
    let covariance = 0;
    for (const s of timed) {
      const centeredTime = s[timestampField] - firstTime - meanTime;
      timeVariance += centeredTime * centeredTime;
      covariance += centeredTime * (s[field] - meanError);
    }
    const slope = timeVariance > 0 && finite(timeVariance) && finite(covariance) ? covariance / timeVariance : NaN;
    const driftPpm = slope * 1_000_000;
    if (finite(driftPpm)) {
      fittedDriftPpm = driftPpm;
      const residuals = timed.map((s) => s[field] - meanError - slope * (s[timestampField] - firstTime - meanTime));
      const residualRange = Math.max(...residuals) - Math.min(...residuals);
      residualRangeMs = finite(residualRange) ? residualRange : null;
    }
  }
  return { sampleCount: values.length, nonFiniteCount: values.length - usable.length,
    minErrorMs, maxErrorMs, rangeMs, maxRangeMs: 5,
    timestampField, timedSampleCount: timed.length, captureDurationMs, fittedDriftPpm, residualRangeMs,
    passed: values.length > 0 && usable.length === values.length && Number(rangeMs) <= 5 };
}

/** An interval on the host's wall clock within which something happened. */
interface EpochBracket {
  lowerEpochMs: number;
  upperEpochMs: number;
}

function transitionBracket(samples: readonly TimedSample[], predicate: (sample: TimedSample) => boolean, fromEpoch: number) {
  const index = samples.findIndex((s) => s.epochMs >= fromEpoch && predicate(s));
  if (index < 0) return null;
  const current = samples[index];
  const previous = samples[index - 1];
  if (!previous || predicate(previous)) return null;
  return { lowerEpochMs: previous.sampleStartEpochMs, upperEpochMs: current.epochMs,
    grant: current.pool.grant ?? null };
}

function refillCounts(events: readonly { atEpochMs: number }[], bracket: EpochBracket | null,
  returnEpoch: number | null, horizon: number | null, uncertaintyMs = 0) {
  if (!bracket) return null;
  const relevant = events.filter((e) => e.atEpochMs >= Number(returnEpoch) - uncertaintyMs && e.atEpochMs < Number(horizon) + uncertaintyMs);
  return { definitelyBefore: relevant.filter((e) => e.atEpochMs < bracket.lowerEpochMs).length,
    withinBracket: relevant.filter((e) => e.atEpochMs >= bracket.lowerEpochMs && e.atEpochMs <= bracket.upperEpochMs).length,
    definitelyAfter: relevant.filter((e) => e.atEpochMs > bracket.upperEpochMs).length };
}

/** One request the return cohort offered, and what became of it. */
export type TrialOutcome = Partial<Omit<AttemptSample, "outcome">> & {
  requestId: string;
  plannedArrivalMs: number;
  /** The attempt's outcome, or "missing" when the load summary recorded no attempt. */
  outcome: AttemptSample["outcome"] | "missing";
  ttftMs: number | null;
  latencyMs: number | null;
  sloMet: boolean;
  /** Tyr's admission record for the request, when it was admitted. */
  admission: ObservedProvenanceEvent | null;
  /** When the engine's scheduler first saw the request, and when it first ran it. */
  enqueued: BackendEvent | null;
  firstScheduled: BackendEvent | null;
};

function summaryOutcomes(rows: readonly TrialOutcome[]) {
  const rejected = (o: TrialOutcome) => o.httpStatus === 429 || (o.httpStatus === 504 && o.admissionReason === "timeout");
  const completed = rows.filter((o) => o.outcome === "completed");
  const misses = completed.filter((o) => !o.sloMet);
  const knownMisses = misses.filter((o): o is TrialOutcome & { ttftMs: number; latencyMs: number } => finite(o.ttftMs) && finite(o.latencyMs));
  const summary = { offered: rows.length, completed: completed.length,
    rejected: rows.filter(rejected).length,
    censored: rows.filter((o) => o.outcome === "censored").length,
    failed: rows.filter((o) => o.outcome === "failed" && !rejected(o)).length,
    missing: rows.filter((o) => o.outcome === "missing").length,
    sloMet: rows.filter((o) => o.sloMet).length };
  return { ...summary,
    rejectionReasons: Object.fromEntries([...new Set(rows.filter(rejected).map((o) => o.admissionReason ?? "unknown"))]
      .sort().map((reason): [string, number] => [reason, rows.filter((o) => rejected(o) && (o.admissionReason ?? "unknown") === reason).length])),
    sloMetShareOfCompleted: completed.length ? summary.sloMet / completed.length : null,
    // Mutually exclusive completed-request reasons. Failures, censored and
    // missing outcomes stay separate from measured latency threshold misses.
    sloMisses: { total: rows.length - summary.sloMet, rejected: summary.rejected,
      completed: { total: misses.length,
        ttftOnly: knownMisses.filter((o) => o.ttftMs > SLO_TTFT_MS && o.latencyMs <= SLO_LATENCY_MS).length,
        latencyOnly: knownMisses.filter((o) => o.ttftMs <= SLO_TTFT_MS && o.latencyMs > SLO_LATENCY_MS).length,
        both: knownMisses.filter((o) => o.ttftMs > SLO_TTFT_MS && o.latencyMs > SLO_LATENCY_MS).length,
        missingTiming: misses.length - knownMisses.length },
      failed: summary.failed, censored: summary.censored, missing: summary.missing } };
}

/** One setup request of a trial: its attempt, Tyr's admission record, and how long it ran past the return. */
export interface BurstSetup {
  requestId: string;
  attempt: AttemptSample | null;
  admission: ObservedProvenanceEvent | null;
  remainingStreamMs: number | null;
  /** When the engine was last seen running the request, and first seen not running it. V4 widens it by the timing budget. */
  runningExitBracket: EpochBracket | WidenedBracket<EpochBracket> | null;
}

/** Why the v2/v3 prime and setup sequence was or was not ready, from the sampler. */
export interface SampledSetupReadiness {
  method: "sampler";
  ready: boolean;
  reasons: string[];
  primeDurationMs: number | null;
  primeEndedBeforeSetupMs: number | null;
  sampledBatchInFlight: number | null;
  sampledBatchFloor: number | null;
  /** The batch protected floor in the grant that admitted setup request 1, as Tyr recorded it. */
  admissionGrantBatchFloor: unknown;
}

/** The v2/v3 sampler-based readiness gate, spelled out reason by reason. */
function sampledSetupReadiness({ prime, owned, ready }: {
  prime: AttemptSample | undefined;
  owned: BurstSetup | undefined;
  ready: TimedSample | undefined;
}): SampledSetupReadiness {
  const reasons: string[] = [];
  if (!prime) reasons.push("prime_attempt_missing");
  else if (prime.outcome !== "completed" || prime.outputTokensReported !== true || prime.outputTokens !== 1) {
    reasons.push("prime_not_completed_with_one_reported_token");
  }
  const sentAt = owned?.attempt?.sentAtEpochMs;
  if (!finite(sentAt)) reasons.push("setup_send_missing");
  else if (prime && !(Number(prime.endedAtEpochMs) < sentAt)) reasons.push("prime_completed_after_setup_send");
  if (!ready) reasons.push("no_sample_within_500ms_before_setup_admission");
  else {
    if (ready.classes?.batch?.inFlight !== 0) reasons.push("batch_request_in_flight");
    if (ready.classes?.batch?.limits?.protectedConcurrent !== 1) reasons.push("batch_protected_floor_not_one");
  }
  const admissionGrantBatchFloor = dig(owned?.admission, "limits", "admissionClasses", "batch", "protectedConcurrent") ?? null;
  if (admissionGrantBatchFloor !== 1) reasons.push("setup_admission_grant_floor_not_one");
  return { method: "sampler", ready: reasons.length === 0, reasons,
    primeDurationMs: finite(prime?.endedAtEpochMs) && finite(prime?.sentAtEpochMs) ? prime.endedAtEpochMs - prime.sentAtEpochMs : null,
    primeEndedBeforeSetupMs: finite(prime?.endedAtEpochMs) && finite(sentAt) ? sentAt - prime.endedAtEpochMs : null,
    sampledBatchInFlight: ready?.classes?.batch?.inFlight ?? null,
    sampledBatchFloor: ready?.classes?.batch?.limits?.protectedConcurrent ?? null, admissionGrantBatchFloor };
}

/** One request class of a load summary, as far as the trial analysis reads it. */
interface BurstClassSummary {
  serverError?: number | null;
  transportError?: number | null;
  requestError?: number | null;
  upstreamReject?: number | null;
  localRejectGrantUnavailable?: Readonly<Record<string, number>> | null;
  attemptSamples?: readonly AttemptSample[] | null;
}

/** The load generator's summary of a trial, as far as the analysis reads it. A saved one may lack any of it. */
export interface BurstLoadSummary {
  startedAtEpochMs?: number | null;
  backendClockErrorMs?: number | null;
  generatorSaturated?: number | null;
  trace?: { hash?: string | null } | null;
  burstSetup?: SetupCheckpoint | null;
  /** The load generator's own clock readings. `burstV4ClockGates` checks them. */
  clockSamples?: unknown;
  classes?: Readonly<Record<string, BurstClassSummary | null | undefined>> | null;
}

/** The managed arm's raw telemetry, as far as the analysis reads it. */
export interface BurstManagedTelemetry {
  samples?: readonly BurstSample[] | null;
  /** What the sampler failed to read. A missing list counts as a failure. */
  errors?: readonly unknown[] | null;
  /** The clock capture of a burst-recovery-v4 trial. `burstV4ClockGates` checks it. */
  burstTiming?: Unchecked<BurstTiming> | null;
}

/** Everything one trial left behind, as it is read back from the trial's directory. */
export interface BurstTrialInput {
  seed: number;
  /** "short" or "long". */
  variant: string;
  trace: RequestTrace;
  loadgen: BurstLoadSummary | null | undefined;
  managed: BurstManagedTelemetry | null | undefined;
  /** The engine observer's event log. */
  backendEvents: readonly BackendEvent[];
  arm: BurstArm;
  /** The arm's summary, for the runtime it ran on and its engine and host telemetry. */
  armSummary: VllmArmResult | null | undefined;
  /** The clock and host preflights of a burst-recovery-v4 trial. */
  preflight?: BurstPreflightEvidence | null;
  protocol?: string;
}

/** One validity gate of a trial. */
export interface BurstGate {
  name: string;
  passed: boolean;
  observed: unknown;
}

/** Pure, fail-closed trial analysis. Validity is independent of favorable outcomes. */
export function analyzeBurstTrial({ seed, variant, trace, loadgen, managed, backendEvents, arm, armSummary,
  preflight = null, protocol = BURST_PROTOCOL }: BurstTrialInput) {
  // V4 carries its timing budget into every bracket and into each comparison
  // of a container-clock admission with a host-clock observation.
  const v4 = protocol === "burst-recovery-v4";
  const uncertaintyMs = v4 ? BURST_V4_UNCERTAINTY_MS : 0;
  const bracketed = <Bracket extends EpochBracket>(bracket: Bracket | null) => v4 ? widenBracket(bracket, uncertaintyMs) : bracket;
  const samples = (managed?.samples ?? []).map((s) => ({ ...s,
    epochMs: Date.parse(String(s.observedAt)),
    sampleStartEpochMs: Date.parse(String(s.observedAt)) - (s.offsetMs - Number(s.sampleStartedAtMs)),
  })).sort((a, b) => a.epochMs - b.epochMs);
  const attempts = ["interactive", "batch"].flatMap((cls) => loadgen?.classes?.[cls]?.attemptSamples ?? []);
  const attemptById = new Map(attempts.map((a): [string, AttemptSample] => [a.requestId, a]));
  const burst = burstIds.map((id) => attemptById.get(id) ?? null);
  const returnedAt = burst.every((a): a is AttemptSample => finite(a?.sentAtEpochMs)) ? Math.min(...burst.map((a) => a.sentAtEpochMs)) : null;
  const arrivalWindowMs = burstWorkload(protocol).interactiveResumeDurationMs;
  const arrivalEndMs = 60_000 + arrivalWindowMs;
  const horizon = finite(loadgen?.startedAtEpochMs) ? loadgen.startedAtEpochMs + arrivalEndMs : null;
  const provenance = provenanceFor(managed?.samples ?? [], arm);
  const byAdmission = new Map(provenance.events.map((e): [unknown, ObservedProvenanceEvent] => [e.admissionId, e]));
  const setup = setupIds.map((requestId): BurstSetup => {
    const a = attemptById.get(requestId) ?? null;
    const event = byAdmission.get(a?.admissionId);
    const pressure = backendEvents.filter((e): e is BackendEvent & { runningRequestIds: string[] } => e.event === "pressure" &&
      e.atEpochMs >= Number(returnedAt) && Array.isArray(e.runningRequestIds));
    const lastRunning = pressure.filter((e) => e.runningRequestIds.includes(requestId)).at(-1);
    const firstAbsent = lastRunning && pressure.find((e) => e.atEpochMs > lastRunning.atEpochMs &&
      !e.runningRequestIds.includes(requestId));
    return { requestId, attempt: a, admission: event ?? null,
      remainingStreamMs: a?.outcome === "completed" && finite(returnedAt) && finite(a.endedAtEpochMs)
        ? a.endedAtEpochMs - returnedAt : null,
      runningExitBracket: firstAbsent && lastRunning ? bracketed({ lowerEpochMs: lastRunning.atEpochMs, upperEpochMs: firstAbsent.atEpochMs }) : null };
  });
  const pressureAtReturn = backendEvents.filter((e) => e.event === "pressure" && finite(returnedAt) &&
    e.atEpochMs < returnedAt && e.atEpochMs >= returnedAt - 500).at(-1);
  const poolAtReturn = samples.filter((s) => finite(returnedAt) && s.epochMs < returnedAt &&
    s.sampleStartEpochMs >= returnedAt - 500).at(-1);
  const borrowedEvents = provenance.events.filter((e) => e.admissionClass === "batch" &&
    borrowed(e) === true).map((e) => ({ ...e, atEpochMs: Date.parse(String(e.admittedAt)) }));
  const recognition = finite(returnedAt) ? bracketed(transitionBracket(samples,
    (s) => RETURNED_DEMAND.includes(s.classes?.interactive?.demandState), returnedAt)) : null;
  const restoration = finite(returnedAt) ? bracketed(transitionBracket(samples,
    (s) => Number(s.classes?.interactive?.limits?.protectedConcurrent) >= 3, returnedAt)) : null;
  const returnSamples = samples.filter((s) => finite(returnedAt) && s.epochMs >= returnedAt && s.epochMs < Number(horizon));
  // Require coverage through the end of the offered-demand window.
  const endpoint = finite(horizon) ? samples.find((s) => s.epochMs >= horizon) : null;
  const occupancy = endpoint ? [...returnSamples, endpoint] : returnSamples;
  const zeroIndex = finite(returnedAt) && finite(horizon) ? occupancy.findIndex((s, i) => s.classes?.batch?.borrowedConcurrent === 0 &&
    occupancy.slice(i).every((later) => later.classes?.batch?.borrowedConcurrent === 0)) : -1;
  const zero = zeroIndex >= 0 && endpoint ? occupancy[zeroIndex] : null;
  const zeroPrevious = zeroIndex > 0 ? occupancy[zeroIndex - 1] : poolAtReturn;
  const offered = trace.entries.filter((e) => e.class === "interactive" && e.arrivalMs >= 60_000 && e.arrivalMs < arrivalEndMs);
  const outcomes = offered.map((e): TrialOutcome => {
    const a = attemptById.get(idFor(e.id));
    const ttftMs = finite(a?.firstTokenAtMs) ? a.firstTokenAtMs - a.sentAtMs : null;
    const latencyMs = finite(a?.endedAtMs) ? a.endedAtMs - a.sentAtMs : null;
    return { requestId: idFor(e.id), plannedArrivalMs: e.arrivalMs, ...(a ?? { outcome: "missing" }),
      ttftMs, latencyMs, sloMet: a?.outcome === "completed" && finite(ttftMs) && finite(latencyMs) &&
        ttftMs <= SLO_TTFT_MS && latencyMs <= SLO_LATENCY_MS,
      admission: byAdmission.get(a?.admissionId) ?? null,
      enqueued: backendEvents.find((b) => b.event === "enqueued" && b.requestId === idFor(e.id)) ?? null,
      firstScheduled: backendEvents.find((b) => b.event === "first_scheduled" && b.requestId === idFor(e.id)) ?? null };
  });
  const gates: BurstGate[] = [];
  const gate = (name: string, passed: unknown, observed: unknown = null) => gates.push({ name, passed: passed === true, observed });
  gate("traceMatchesProtocol", trace.hash === burstTrace(seed, variant, protocol).hash && trace.hash === traceHash(trace) &&
    loadgen?.trace?.hash === trace.hash);
  gate("allAttemptsRecorded", attempts.length === trace.entries.length && new Set(attempts.map((a) => a.requestId)).size === attempts.length &&
    trace.entries.every((e) => attemptById.has(idFor(e.id))) && attempts.every((a) => finite(a.sentAtEpochMs) && finite(a.endedAtEpochMs)));
  gate("simultaneousBurst", finite(returnedAt) && Math.max(...burst.map((a) => Number(a?.sentAtEpochMs))) - returnedAt <= 25 &&
    burst.every((a) => finite(a?.sentAtMs) && Math.abs(a.sentAtMs - 60_000) <= 250),
    burst.map((a) => a?.sentAtEpochMs ?? null));
  gate("threeSetupRequestsRunning", setupIds.every((id) => pressureAtReturn?.runningRequestIds?.includes(id)), pressureAtReturn ?? null);
  gate("twoBorrowedSlotsOccupied", poolAtReturn?.classes?.batch?.inFlight === 3 &&
    poolAtReturn.classes.batch.borrowedConcurrent === 2 && poolAtReturn.classes.interactive?.inFlight === 0 &&
    poolAtReturn.classes.interactive?.limits?.protectedConcurrent === 1 && poolAtReturn.pool.maxConcurrent === 4,
    poolAtReturn ?? null);
  let setupReadiness: BurstV4Setup | SampledSetupReadiness | null = null;
  if (v4) {
    // Fixed arrivals with an explicit checkpoint: the load generator observed
    // the required state itself, immediately before it sent setup request 1.
    setupReadiness = burstV4Setup({ loadgen, attemptById, admission: setup[0]?.admission });
    gate("batchFloorReadyBeforeSetup", setupReadiness.ready, setupReadiness);
  } else if (protocol !== "burst-recovery-v1") {
    const prime = attemptById.get(idFor("batch-prime-1"));
    const owned = setup[0];
    const admittedAt = Date.parse(String(owned?.admission?.admittedAt));
    const ready = samples.filter((s) => s.epochMs < admittedAt && s.sampleStartEpochMs >= admittedAt - 500).at(-1);
    gate("batchFloorReadyBeforeSetup", prime?.outcome === "completed" && prime.outputTokensReported === true &&
      prime.outputTokens === 1 && Number(prime.endedAtEpochMs) < Number(owned?.attempt?.sentAtEpochMs) &&
      ready?.classes?.batch?.inFlight === 0 && ready.classes.batch.limits?.protectedConcurrent === 1 &&
      dig(owned?.admission, "limits", "admissionClasses", "batch", "protectedConcurrent") === 1,
      { primeEndedAtEpochMs: prime?.endedAtEpochMs ?? null, setupAdmittedAtEpochMs: finite(admittedAt) ? admittedAt : null,
        sampledBatchFloor: ready?.classes?.batch?.limits?.protectedConcurrent ?? null });
    setupReadiness = sampledSetupReadiness({ prime, owned, ready });
  }
  gate("exactBorrowAttribution", borrowed(setup[0]?.admission) === false &&
    setup.slice(1).every((s) => borrowed(s.admission) === true));
  gate("setupCompletionAndLength", setup.every((s) => s.attempt?.outcome === "completed" &&
    s.attempt.outputTokensReported === true && s.attempt.outputTokens === (s.requestId === setupIds[0] ? 64 : TOKENS_BY_VARIANT[variant]) && Number(s.remainingStreamMs) > 0));
  gate("provenanceComplete", provenance.complete && provenance.events.every((e) => finite(Date.parse(String(e.admittedAt))) &&
    dig(e, "grant", "grantId") && typeof borrowed(e) === "boolean"),
    { complete: provenance.complete, sequenceContinuous: provenance.sequenceContinuous, reason: provenance.reason });
  if (v4) {
    // The capture must cover every client timestamp the analysis reads.
    const lastEnd = Math.max(...attempts.map((a) => a.endedAtEpochMs).filter(finite), -Infinity);
    const clocks = burstV4ClockGates({ managed, loadgen, backendEvents, startEpochMs: loadgen?.startedAtEpochMs,
      endEpochMs: finite(horizon) ? Math.max(horizon, lastEnd) : null, clientEndEpochMs: finite(lastEnd) ? lastEnd : null });
    gate("clockStable", clocks.passed, clocks);
    const ready = burstV4Preflight(preflight);
    gate("preflightReady", ready.passed, ready);
  } else {
    const clocks = {
      managed: clockDiagnostics(samples, "clockErrorMs", "epochMs"),
      backend: clockDiagnostics(backendEvents.filter((e) => e.event !== "installed"), "clockErrorMs", "atEpochMs"),
      loadgen: { backendClockErrorMs: finite(loadgen?.backendClockErrorMs) ? loadgen.backendClockErrorMs : null,
        maxAbsoluteErrorMs: 5, passed: finite(loadgen?.backendClockErrorMs) && Math.abs(loadgen.backendClockErrorMs) <= 5 },
    };
    const failedSources = keysOf(clocks).filter((source) => !clocks[source].passed);
    gate("clockStable", failedSources.length === 0, { ...clocks, failedSources });
  }
  // Check the same coverage used for sustained occupancy, including the final
  // endpoint. An existing endpoint alone cannot close an unobserved tail gap.
  const samplerIntegrity = finite(returnedAt) && finite(horizon) && horizon > returnedAt &&
    samples.length > 2 && (managed?.errors?.length ?? 1) === 0 && endpoint != null &&
    occupancy.every((s, i) => s.epochMs - (i ? occupancy[i - 1].epochMs : returnedAt) <= 750);
  const samplingGaps = occupancy.map((s, i) => {
    const lowerEpochMs = i ? occupancy[i - 1].epochMs : returnedAt;
    return { lowerEpochMs, upperEpochMs: s.epochMs, gapMs: s.epochMs - Number(lowerEpochMs) };
  });
  gate("samplerIntegrity", samplerIntegrity, {
    sampleCount: samples.length, returnWindowSampleCount: returnSamples.length,
    endpointObserved: endpoint != null, errorCount: managed?.errors?.length ?? null,
    maxAllowedGapMs: 750,
    maxGapMs: samplingGaps.length ? Math.max(...samplingGaps.map((g) => g.gapMs)) : null,
    gapsOverLimit: samplingGaps.filter((g) => g.gapMs > 750),
  });
  gate("observerInstalled", backendEvents.some((e) => e.event === "installed" && e.schemaVersion === (v4 ? 4 : 3) && e.schedulerSourceSha256));
  gate("runtimeAndEngine", armSummary?.runtimeIdentity?.schedulingPolicy === "priority" &&
    armSummary.vllm?.cacheConfig?.numGpuBlocks === 320 && armSummary.vllm.cacheConfig?.blockSize === 16);
  gate("generatorHeadroom", loadgen?.generatorSaturated === 0);
  gate("healthyRequestPath", ["interactive", "batch"].every((c) => {
    const s = loadgen?.classes?.[c];
    return s && s.serverError === 0 && s.transportError === 0 && s.requestError === 0 && s.upstreamReject === 0 &&
      s.localRejectGrantUnavailable != null && Object.values(s.localRejectGrantUnavailable).every((n) => n === 0);
  }));
  gate("allSuccessfulAdmissionsAttributed", attempts.filter((a) => Number(a.httpStatus) >= 200 && Number(a.httpStatus) < 300).every((a) =>
    typeof a.admissionId === "string" && byAdmission.has(a.admissionId)));
  gate("nativeUnlentFloor", samples.every((s) => Number(s.classes?.interactive?.limits?.protectedConcurrent) >= 1 &&
    Number(s.classes?.batch?.inFlight) <= 3 && s.pool?.maxConcurrent === 4));
  gate("hostAndEngineTelemetry", (armSummary?.vllm?.scrapeErrors?.length ?? 1) === 0 &&
    (armSummary?.vllm?.missingRequiredMetrics?.length ?? 1) === 0 && Number(armSummary?.hostProcess?.sampleCount) > 0 &&
    (armSummary?.hostProcess?.errors?.length ?? 1) === 0 && Number(armSummary?.hostPressure?.sampleCount) > 0 &&
    (armSummary?.hostPressure?.errors?.length ?? 1) === 0 && armSummary?.hostPressure?.pressureSamples?.critical === 0 &&
    finite(armSummary.hostPressure.swapoutMiBDuringArm) && armSummary.hostPressure.swapoutMiBDuringArm <= 256);
  const missingSendCount = outcomes.filter((o) => !finite(o.sentAtEpochMs)).length;
  const afterZeroObservable = samplerIntegrity && zero != null && missingSendCount === 0;
  const diagnostics = {
    schemaVersion: 2,
    interpretation: "Descriptive observations; analysis.valid and the original validity gates still apply. Accounting zero is not service recovery or physical reclamation.",
    // Why the prime/setup sequence was or was not ready; it restates the gate.
    setupReadiness,
    afterSustainedZeroBorrowed: {
      status: !samplerIntegrity || missingSendCount ? "inconclusive" : zero ? "observed" : "right_censored",
      selection: "Return-cohort actual sends at or after the accounting-zero upper bound and before the arrival horizon.",
      missingSendCount,
      startEpochMs: afterZeroObservable ? zero.epochMs : null,
      endEpochMs: finite(horizon) ? horizon : null,
      arrivalWindowMs: afterZeroObservable ? Math.max(0, horizon - zero.epochMs) : null,
      outcomes: afterZeroObservable ? summaryOutcomes(outcomes.filter((o) =>
        Number(o.sentAtEpochMs) >= zero.epochMs && Number(o.sentAtEpochMs) < horizon)) : null,
    },
    originalBorrowers: summarizeOriginalBorrowers({ setup, returnedAtEpochMs: returnedAt,
      accountingZeroEpochMs: zero?.epochMs ?? null }),
    enginePressure: summarizeBurstEnginePressure({ backendEvents, armSummary, setup,
      returnedAtEpochMs: returnedAt, horizonEpochMs: horizon }),
  };
  return { protocol, seed, variant, valid: gates.every((g) => g.passed), gates,
    traceHash: trace.hash, normalizedTraceHash: normalizedBurstHash(trace), returnedAtEpochMs: returnedAt,
    horizonEpochMs: horizon, remainingLifetimeMedianMs: median(setup.filter((s) => borrowed(s.admission) === true).map((s) => s.remainingStreamMs)),
    setup, recognitionBracket: recognition, restorationBracket: restoration,
    ...(v4 ? { timingUncertaintyMs: uncertaintyMs } : {}),
    // Admissions carry the container clock; one within the budget of the return
    // or horizon is counted rather than assumed to fall outside the window.
    borrowedAdmissionsAfterReturn: finite(returnedAt) && provenance.complete ? borrowedEvents.filter((e) =>
      e.atEpochMs >= returnedAt - uncertaintyMs && e.atEpochMs < Number(horizon) + uncertaintyMs) : null,
    borrowedAdmissionsByRecognition: provenance.complete ? refillCounts(borrowedEvents, recognition, returnedAt, horizon, uncertaintyMs) : null,
    borrowedAdmissionsByRestoration: provenance.complete ? refillCounts(borrowedEvents, restoration, returnedAt, horizon, uncertaintyMs) : null,
    sustainedZeroBorrowed: { status: !finite(returnedAt) || !endpoint ? "inconclusive" : zero ? "observed" : "right_censored",
      bracket: zero ? bracketed({ lowerEpochMs: zeroPrevious?.sampleStartEpochMs ?? Number(returnedAt), upperEpochMs: zero.epochMs }) : null,
      upperDelayMs: zero ? zero.epochMs - Number(returnedAt) : null },
    initialBurst: summaryOutcomes(outcomes.filter((o) => burstIds.includes(o.requestId))),
    returnCohort: { ...summaryOutcomes(outcomes), arrivalWindowMs,
        sloGoodputRps: outcomes.every((o) => o.outcome !== "missing") ? outcomes.filter((o) => o.sloMet).length / (arrivalWindowMs / 1_000) : null }, diagnostics, outcomes, provenance };
}

/** A complete analysis of one trial. */
export type BurstTrialAnalysis = ReturnType<typeof analyzeBurstTrial>;

/** What stands in for an analysis when a trial's files could not be read. It never counts as valid. */
export interface UnreadableTrialAnalysis {
  valid: false;
  gates: BurstGate[];
  protocol?: undefined;
  normalizedTraceHash?: undefined;
}

/** One trial of a run. */
export interface BurstTrial {
  seed: number;
  variant: string;
  /** The versions, model and host the trial was pinned to. */
  runtime?: unknown;
  /** Why the trial stopped, when it did. */
  error?: unknown;
  analysis?: BurstTrialAnalysis | UnreadableTrialAnalysis | null;
}

/** One seed of a run, and the order its two variants run in. */
export interface BurstPair {
  seed: number;
  order: string[];
}

export function burstPairPlan(seeds: readonly number[]): BurstPair[] {
  return seeds.map((seed, index) => ({ seed, order: index % 2 === 0 ? ["short", "long"] : ["long", "short"] }));
}

export function summarizeBurstPairs(plan: readonly BurstPair[], trials: readonly BurstTrial[],
  { pilot = false, protocol = BURST_PROTOCOL }: { pilot?: boolean; protocol?: string } = {}) {
  const pairs = plan.map(({ seed, order }) => {
    const short = trials.find((t) => t.seed === seed && t.variant === "short");
    const long = trials.find((t) => t.seed === seed && t.variant === "long");
    const matched = Boolean(short?.analysis?.protocol === protocol && long?.analysis?.protocol === protocol && short?.analysis?.valid && long?.analysis?.valid && !short.error && !long.error &&
      short.analysis.normalizedTraceHash === long.analysis.normalizedTraceHash &&
      JSON.stringify(short.runtime) === JSON.stringify(long.runtime));
    // A matched pair has two valid analyses, so both are complete.
    const pair = matched && short?.analysis?.valid && long?.analysis?.valid ? { short: short.analysis, long: long.analysis } : null;
    const delta = (key: "remainingLifetimeMedianMs") => pair && finite(pair.short[key]) && finite(pair.long[key])
      ? pair.long[key] - pair.short[key] : null;
    return { seed, order, matched, short: short ?? null, long: long ?? null,
      remainingLifetimeDeltaMs: delta("remainingLifetimeMedianMs"),
      sloGoodputDeltaRps: pair ? Number(pair.long.returnCohort.sloGoodputRps) - Number(pair.short.returnCohort.sloGoodputRps) : null,
      recoveryDelayDeltaMs: pair && finite(pair.short.sustainedZeroBorrowed.upperDelayMs) && finite(pair.long.sustainedZeroBorrowed.upperDelayMs)
        ? pair.long.sustainedZeroBorrowed.upperDelayMs - pair.short.sustainedZeroBorrowed.upperDelayMs : null };
  });
  const remainingLifetimeDeltaMedianMs = median(pairs.map((p) => p.remainingLifetimeDeltaMs));
  const runtimeStable = trials.length > 0 && new Set(trials.map((t) => JSON.stringify(t.runtime))).size === 1 && trials.every((t) => t.runtime);
  const allPairsMatched = runtimeStable && pairs.length > 0 && pairs.every((p) => p.matched) && trials.length === plan.length * 2;
  const manipulationPassed = allPairsMatched && Number(remainingLifetimeDeltaMedianMs) >= 5_000;
  const passed = !pilot && plan.length >= 5 && manipulationPassed;
  return { protocol, pilot, pairs, manipulation: { passed: manipulationPassed,
    requiredRemainingLifetimeDeltaMs: 5_000, remainingLifetimeDeltaMedianMs },
    proof: { passed, status: pilot ? "pilot" : passed ? "valid_exploratory_pairs" : "inconclusive",
      plannedPairs: plan.length, matchedPairs: pairs.filter((p) => p.matched).length, allPairsMatched, runtimeStable },
    passed, pairedMedians: { sloGoodputDeltaRps: median(pairs.map((p) => p.sloGoodputDeltaRps)),
      recoveryDelayDeltaMs: median(pairs.map((p) => p.recoveryDelayDeltaMs)) } };
}
