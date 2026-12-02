import { BURST_CLOCK_LIMITS, analyzeClockSeries, analyzeClockAlignment } from "./burst-clock-lib.ts";
import type { ClockAlignmentAnalysis, ClockAlignmentOptions, ClockSeriesAnalysis } from "./burst-clock-lib.ts";
import { summarizeBurstHostPreflight } from "./burst-host-preflight-lib.ts";
import type { HostPreflightResult, PreflightAnalysis } from "./burst-host-preflight-lib.ts";
import { BURST_PRIME_REQUEST_ID, BURST_SETUP_REQUEST_ID, burstSetupVerdict } from "../load/burst-replay-lib.ts";
import type { BurstAttempt, BurstSetupVerdict } from "../load/burst-replay-lib.ts";
import { dig, keysOf } from "../load/json-lib.ts";
import type { Unchecked } from "../types/backend-event.ts";
import type { BurstClockCapture, BurstClockPreflight } from "../types/burst-timing.ts";
import type { LoadSummary, ReadinessObservation } from "../types/summary.ts";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const BURST_V4_UNCERTAINTY_MS = BURST_CLOCK_LIMITS.uncertaintyBudgetMs;
export const BURST_CLOCK_PREFLIGHT_MS = 180_000;

/** An observed interval on the host's wall clock. */
interface EpochBracket {
  lowerEpochMs: number;
  upperEpochMs: number;
}

/** A bracket widened by the timing budget, with what was observed kept beside it. */
export type WidenedBracket<Bracket extends EpochBracket> = Bracket & {
  observedLowerEpochMs: number;
  observedUpperEpochMs: number;
  timingUncertaintyMs: number;
};

/** Carry the timing budget into an observed bracket; keep what was observed. */
export function widenBracket<Bracket extends EpochBracket>(
  bracket: Bracket | null | undefined,
  uncertaintyMs: number = BURST_V4_UNCERTAINTY_MS,
): WidenedBracket<Bracket> | null {
  return bracket ? { ...bracket, lowerEpochMs: bracket.lowerEpochMs - uncertaintyMs,
    upperEpochMs: bracket.upperEpochMs + uncertaintyMs, observedLowerEpochMs: bracket.lowerEpochMs,
    observedUpperEpochMs: bracket.upperEpochMs, timingUncertaintyMs: uncertaintyMs } : null;
}

/** Each container's alignment with the host over one capture. */
export interface ContainerAlignment {
  tyr: ClockAlignmentAnalysis;
  latchflo: ClockAlignmentAnalysis;
}

/**
 * A capture holds each container's probe rows under the container's name. The
 * rows are taken as they were read, and a container without rows fails as
 * having no samples.
 */
const containerAlignment = (clockAlignment: unknown, coverage: ClockAlignmentOptions): ContainerAlignment => ({
  tyr: analyzeClockAlignment(dig(clockAlignment, "tyr") ?? [], coverage),
  latchflo: analyzeClockAlignment(dig(clockAlignment, "latchflo") ?? [], coverage),
});

/** One end of the window a trial's captures must cover. */
type TrialBound = number | null | undefined;

/** The clock gate of one trial: every source's analysis, and which of them failed. */
export interface BurstV4ClockGates extends ContainerAlignment {
  passed: boolean;
  failedSources: string[];
  /** What stopped the capture, or `["missing_capture"]` when the arm recorded none. */
  captureErrors: unknown[];
  method: string;
  uncertaintyMs: number;
  limits: typeof BURST_CLOCK_LIMITS;
  window: { startEpochMs: TrialBound; endEpochMs: TrialBound; clientEndEpochMs: TrialBound };
  managed: ClockSeriesAnalysis;
  loadgen: ClockSeriesAnalysis;
  backend: ClockSeriesAnalysis;
}

/**
 * The runner, load generator and scheduler probe read one host wall clock;
 * Tyr and Latchflo read the container clock. Host sources are checked for
 * steps and non-gradual drift, containers for bracketed alignment with the
 * host. Scheduler rows are themselves the paired readings, so their gaps are
 * reported, not gated: nothing is timestamped between two rows.
 */
export function burstV4ClockGates({ managed, loadgen, backendEvents, startEpochMs, endEpochMs, clientEndEpochMs }: {
  /** The managed arm's telemetry. Its `burstTiming` is the capture the runtime saved. */
  managed: { burstTiming?: Unchecked<BurstClockCapture> | null } | null | undefined;
  /** The load generator's summary, for its own clock readings. */
  loadgen: { clockSamples?: unknown } | null | undefined;
  /** The scheduler probe's event log. */
  backendEvents: unknown;
  startEpochMs: TrialBound;
  endEpochMs: TrialBound;
  /** When the last request ended on the client. */
  clientEndEpochMs: TrialBound;
}): BurstV4ClockGates {
  const timing = managed?.burstTiming;
  const coverage = { startEpochMs, endEpochMs };
  const clocks = {
    managed: analyzeClockSeries(timing?.clockSamples ?? [], coverage),
    // Each series vouches for its own source's timestamps: the load generator
    // stops reading its clock once its last request has ended.
    loadgen: analyzeClockSeries(loadgen?.clockSamples ?? [], { startEpochMs, endEpochMs: clientEndEpochMs }),
    backend: analyzeClockSeries(backendEvents ?? [], { ...coverage, epochField: "atEpochMs",
      spanField: "clockReadSpanMs", maxGapMs: null, clipToCoverage: true }),
    ...containerAlignment(timing?.clockAlignment, coverage),
  };
  const failedSources: string[] = keysOf(clocks).filter((key) => !clocks[key].passed);
  if (![startEpochMs, endEpochMs, clientEndEpochMs].every(finite)) failedSources.push("capture_bounds");
  const captureErrors: unknown[] = Array.isArray(timing?.errors) ? timing.errors : ["missing_capture"];
  if (captureErrors.length) failedSources.push("capture_errors");
  return { passed: failedSources.length === 0, failedSources, captureErrors,
    method: "paired wall/monotonic readings with bracketed container alignment; no offset is fitted or applied",
    uncertaintyMs: BURST_V4_UNCERTAINTY_MS, limits: BURST_CLOCK_LIMITS, window: { ...coverage, clientEndEpochMs }, ...clocks };
}

/** Both preflights as read back from a file. Each is recomputed here from its rows. */
export interface BurstPreflightEvidence {
  /** Written with the evidence and not read here. */
  schemaVersion?: unknown;
  clock?: Unchecked<BurstClockPreflight> | null;
  host?: HostPreflightResult | null;
}

/** The verdict on both preflights. */
export interface BurstV4Preflight {
  passed: boolean;
  clock: ContainerAlignment & {
    passed: boolean;
    requiredDurationMs: number;
    durationMs: number | null;
    durationValid: boolean;
    /** Why each failed part failed, by part: a clock source, "duration" or "capture". */
    failures: Record<string, unknown[]>;
    host: ClockSeriesAnalysis;
  };
  host: Omit<PreflightAnalysis, "observations">;
}

/** Recompute both preflights from their raw rows; a stored verdict is not evidence. */
export function burstV4Preflight(
  preflight: BurstPreflightEvidence | null | undefined,
  { requiredClockDurationMs = BURST_CLOCK_PREFLIGHT_MS } = {},
): BurstV4Preflight {
  const clock = preflight?.clock;
  const samples: unknown[] = Array.isArray(clock?.clockSamples) ? clock.clockSamples : [];
  const coverage = { startEpochMs: dig(samples[0], "epochMs"), endEpochMs: dig(samples.at(-1), "epochMs") };
  const sources = { host: analyzeClockSeries(samples, coverage),
    ...containerAlignment(clock?.clockAlignment, coverage) };
  const errors: unknown[] = Array.isArray(clock?.errors) ? clock.errors : ["missing_capture"];
  // The requested wait and the usable paired readings must both span the full duration.
  // A capture without two usable readings has a null duration, which compares as zero.
  const durationValid = finite(clock?.durationMs) && clock.durationMs >= requiredClockDurationMs &&
    Number(sources.host.durationMs) >= requiredClockDurationMs - BURST_CLOCK_LIMITS.maxGapMs;
  const failures: Record<string, unknown[]> = Object.fromEntries(Object.entries(sources).filter(([, source]) => !source.passed)
    .map(([name, source]) => [name, source.reasons]));
  if (!durationValid) failures.duration = ["full_duration_not_covered"];
  if (errors.length) failures.capture = errors;
  const clockPassed = Object.keys(failures).length === 0;
  const { observations, ...host } = summarizeBurstHostPreflight(preflight?.host);
  return { passed: clockPassed && host.passed,
    clock: { passed: clockPassed, requiredDurationMs: requiredClockDurationMs,
      durationMs: finite(clock?.durationMs) ? clock.durationMs : null, durationValid, failures, ...sources },
    host };
}

/** Whether the required state held before setup request 1, and what that rests on. */
export interface BurstV4Setup {
  method: "checkpoint";
  ready: boolean;
  reasons: string[];
  /** What the load generator's checkpoint reported live, or "missing" when it reported nothing. */
  reportedStatus: "ready" | "missed" | "missing";
  primeDurationMs: number | null;
  primeEndedBeforeSetupMs: number | null;
  observationAgeMs: number | null;
  observationCount: number;
  observation: BurstSetupVerdict<ReadinessObservation>["observation"];
  /** The batch protected floor in the grant that admitted setup request 1, as Tyr recorded it. */
  admissionGrantBatchFloor: unknown;
}

/** The load generator's setup checkpoint, as far as it is read here. A saved summary may hold no more of it. */
export type SetupCheckpoint = Partial<Pick<NonNullable<LoadSummary["burstSetup"]>, "status" | "observations">>;

/** Explicit setup readiness: the load generator's checkpoint plus the exact Tyr grant. */
export function burstV4Setup({ loadgen, attemptById, admission }: {
  loadgen: { burstSetup?: SetupCheckpoint | null } | null | undefined;
  /** The load generator's attempts, by request id. */
  attemptById: ReadonlyMap<string, BurstAttempt>;
  /** Tyr's admission-provenance record for setup request 1, as it was read. */
  admission: unknown;
}): BurstV4Setup {
  const prime = attemptById.get(BURST_PRIME_REQUEST_ID) ?? null;
  const first = attemptById.get(BURST_SETUP_REQUEST_ID) ?? null;
  const observations = loadgen?.burstSetup?.observations;
  const verdict = burstSetupVerdict({ observations, prime, setupSentAtEpochMs: first?.sentAtEpochMs });
  const admissionGrantBatchFloor = dig(admission, "limits", "admissionClasses", "batch", "protectedConcurrent") ?? null;
  // The live report must agree: a recomputed pass cannot overrule a reported miss.
  const reasons = [...verdict.reasons, ...(admissionGrantBatchFloor === 1 ? [] : ["setup_admission_grant_floor_not_one"]),
    ...(loadgen?.burstSetup?.status === "ready" ? [] : ["checkpoint_did_not_report_ready"])];
  return { method: "checkpoint", ready: reasons.length === 0, reasons,
    reportedStatus: loadgen?.burstSetup?.status ?? "missing",
    primeDurationMs: finite(prime?.endedAtEpochMs) && finite(prime?.sentAtEpochMs) ? prime.endedAtEpochMs - prime.sentAtEpochMs : null,
    primeEndedBeforeSetupMs: verdict.primeEndedBeforeSetupMs, observationAgeMs: verdict.observationAgeMs,
    observationCount: Array.isArray(observations) ? observations.length : 0,
    observation: verdict.observation, admissionGrantBatchFloor };
}
