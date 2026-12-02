/**
 * The load summary: what `load/loadgen.ts` writes with `--out`, and what the
 * experiment scripts read back to compare arms.
 *
 * Fields appear in the order the summary is written. Values that are copied
 * from a response body without interpretation (a rejection's `detail`, its
 * `pool` and `reason`, the release fields of a deadline abandonment) are typed
 * `unknown`: they are whatever the admission layer sent.
 */
import type { LoadgenConfig } from "./loadgen-config.ts";
import type { RequestClass, TracePlanned, TraceVersion } from "./trace.ts";

/** One completed request. */
export interface PhaseSample {
  /** Wall-clock completion time, used by the rolling metrics window. */
  t: number;
  /** Completion offset. Kept under this name for older readers. */
  offsetMs: number;
  /** The request's trace arrival, which decides its phase. */
  arrivalMs: number | null;
  /** When the successful attempt's 2xx headers arrived, as a run offset. */
  responseHeadersAtMs: number | null;
  completedAtMs: number;
  latencyMs: number;
  ttftMs: number;
}

/** One HTTP attempt, recorded only with `--backend-availability`. */
export interface AttemptSample {
  requestId: string;
  sentAtMs: number;
  sentAtEpochMs: number;
  firstTokenAtMs: number | null;
  firstTokenAtEpochMs: number | null;
  endedAtMs: number | null;
  endedAtEpochMs: number | null;
  httpStatus: number | null;
  outcome: "failed" | "completed" | "censored";
  /** Set once response headers arrive. */
  admissionId?: string | null;
  admissionReason?: string | null;
  responseHeadersAtMs?: number;
  responseHeadersAtEpochMs?: number;
  /** Set when the attempt completes. Null when the server reported null. */
  outputTokens?: number | null;
  outputTokensReported?: boolean;
  inputTokens?: number | null;
}

/** One local admission rejection, with the admission layer's own snapshot. */
export interface LocalRejectSnapshot {
  requestId: string;
  requestClass: RequestClass;
  attempt: number;
  rejectedAtMs: number;
  target: string;
  type: unknown;
  pool: unknown;
  reason: unknown;
  /** True when the pool had a zero capacity envelope. */
  grantUnavailable: boolean;
  admissionClass: string | null;
  admissionRevision: number | null;
  retryAfterMs: number | null;
  grant: { id: string | null; controllerEpoch: number | null } | null;
  /** The admission-time capacity snapshot, preserved verbatim. */
  detail: unknown;
}

/** Local rejections of one pool and reason, with their token ranges. */
export interface LocalRejectAggregate {
  pool: unknown;
  reason: unknown;
  grantUnavailable: boolean;
  count: number;
  requestedMin: number | null;
  requestedMax: number | null;
  availableMin: number | null;
  availableMax: number | null;
  budgetMin: number | null;
  budgetMax: number | null;
}

/** An admitted request shed when its borrowed slot's deadline expired. */
export interface BorrowedDeadlineSnapshot {
  requestId: string;
  requestClass: RequestClass;
  attempt: number;
  abandonedAtMs: number;
  admissionClass: string;
  deadlineMs: number | null;
  releaseMechanism: unknown;
  localSlotReleased: unknown;
  upstreamCancellation: unknown;
  upstreamReclamation: unknown;
  resources: unknown;
  /** `gateway_timeout` carried an explanation; `stream_destroyed` did not. */
  outcome: "gateway_timeout" | "stream_destroyed";
}

/** An unattributed 5xx response. */
export interface ServerErrorSnapshot {
  requestId: string;
  requestClass: RequestClass;
  attempt: number;
  arrivalMs: number;
  attemptStartedAtMs: number;
  responseAtMs: number;
  observedAt: string;
  target: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyTruncated: boolean;
}

/** An unexpected non-admission HTTP or streamed protocol error. */
export interface RequestErrorSnapshot {
  requestId: string;
  requestClass: RequestClass;
  attempt: number;
  status: number;
  reason: string;
  body: string;
}

/** A request still incomplete when the drain gave up on it. */
export interface CensoredRequest {
  requestId: string;
  class: RequestClass;
  arrivalMs: number;
  attempt: number;
  maxAttempts: number;
  phase: string;
  lastStatus: number | null;
  inputChars: number;
  maxTokens: number;
  outputTokensObserved: number;
  ageMs: number;
}

/** Realized per-request input sizes of one class. */
export interface RequestSizeSummary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  spread: number;
}

/** Which limit refused work. */
export interface BindingConstraint {
  budgetLimited: number;
  concurrencyLimited: number;
  grantUnavailable: number;
  /** Null when nothing was refused by a live limit. */
  tokenBoundShare: number | null;
  exercisedTokenAwareness: boolean;
}

/** Completions of one arrival phase. The percentiles are null when empty. */
export interface WindowStats {
  completed: number;
  goodputRps: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
}

/** One class's run split at batch arrival. */
export interface PhaseWindows {
  boundaryMs: number;
  endMs: number;
  idle: WindowStats;
  contended: WindowStats;
  /** Present only with a second interactive window inside the contended span. */
  resumeMs?: number;
  borrow?: WindowStats;
  contention?: WindowStats;
  /** Completed after the offered-load window closed. */
  drainCompleted: number;
}

export interface RetryHintSummary {
  received: number;
  applied: number;
  blindSleepMs: number;
  hintedSleepMs: number;
  totalSleepMs: number;
}

/** Null, not zero, when the class completed nothing. */
export interface Percentiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

/** Everything a summary reports about one request class. */
export interface ClassSummary {
  logical: number;
  attempts: number;
  success: number;
  successRate: number;
  retryAmplification: number;
  localReject: number;
  localRejectReasons: Record<string, number>;
  localRejectPools: Record<string, number>;
  localRejectConstraints: Record<string, number>;
  localRejectDetails: LocalRejectAggregate[];
  localRejectGrantUnavailable: Record<string, number>;
  localRejectSnapshots: LocalRejectSnapshot[];
  admissionClassResponses: Record<string, number>;
  upstreamReject: number;
  borrowedDeadlineAbandoned: number;
  borrowedDeadlineSnapshots: BorrowedDeadlineSnapshot[];
  serverError: number;
  serverErrorSnapshots: ServerErrorSnapshot[];
  requestError: number;
  requestErrorReasons: Record<string, number>;
  requestErrorSnapshots: RequestErrorSnapshot[];
  transportError: number;
  exhausted: number;
  drainTimeoutCensored: number;
  drainTimeoutSnapshots: CensoredRequest[];
  requestSizes: RequestSizeSummary | null;
  bindingConstraint: BindingConstraint;
  firstAttemptAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastLocalRejectAtMs: number | null;
  firstResponseHeadersAtMs: number | null;
  firstSuccessAtMs: number | null;
  responseHeadersGapMs: number | null;
  firstSuccessGapMs: number | null;
  windows: PhaseWindows | null;
  /** Present only with `--emit-phase-samples`. */
  phaseSamples?: PhaseSample[];
  /** Present only with `--backend-availability`. */
  attemptSamples?: AttemptSample[];
  retryHints: RetryHintSummary;
  outputTokens: number;
  inputTokens: number;
  inputTokensReported: number;
  latencyMs: Percentiles;
  ttftMs: Percentiles;
}

/** How the run quiesced after its last arrival. */
export interface DrainSummary {
  elapsedMs: number;
  idleMs: number;
  maxMs: number;
  timeoutMode: string;
  outcome: "complete" | "censored";
  cause: "idle_stall" | "hard_max" | null;
  censoredTotal: number;
  censoredByClass: Record<RequestClass, number>;
  censoredRequests: CensoredRequest[];
}

/**
 * The configuration as a summary echoes it. The provider key is replaced by a
 * flag, and the identity tokens and file paths by "provided" or "requested".
 */
export type SummaryConfig = Omit<LoadgenConfig, "providerApiKey"> & {
  providerCredentialConfigured: boolean;
};

/** A wall-clock reading bracketed by two monotonic reads. */
export interface ClockSample {
  epochMs: number;
  monotonicMs: number;
  readSpanMs: number;
}

/**
 * One poll of the runner's admission state by the burst setup checkpoint. The
 * four state fields are copied from the readiness response and are null when
 * the poll failed.
 */
export interface ReadinessObservation {
  atMs: number;
  requestedAtEpochMs: number;
  receivedAtEpochMs: number;
  sampleStartedAtEpochMs: unknown;
  observedAtEpochMs: unknown;
  batchInFlight: unknown;
  batchProtectedConcurrent: unknown;
  error?: string;
}

/** An observation that could decide the verdict: its timestamps are real. */
export interface DecidingObservation extends ReadinessObservation {
  sampleStartedAtEpochMs: number;
  observedAtEpochMs: number;
}

/** The burst setup checkpoint's verdict. */
export interface BurstSetupResult {
  schemaVersion: 1;
  status: "ready" | "missed";
  reasons: string[];
  decidedAtMs: number;
  decidedAtEpochMs: number;
  setupSentAtEpochMs: number | null;
  primeEndedAtEpochMs: number | null;
  /** The observation that decided the verdict. */
  observation: DecidingObservation | null;
  observations: ReadinessObservation[];
}

/** What a summary carries when the checkpoint itself threw. */
export interface BurstSetupError {
  schemaVersion: 1;
  status: "missed";
  reasons: string[];
  error: string;
  observations: ReadinessObservation[];
}

export interface LoadSummary {
  arm: string;
  seed: number;
  /** The class percentiles cover every successful request of the run. */
  percentileScope: "run";
  drain: DrainSummary;
  config: SummaryConfig;
  /** Arrivals the generator dropped. Non-zero invalidates the run. */
  generatorSaturated: number;
  startedAt: string;
  startedAtEpochMs: number;
  /** Present only with `--backend-availability`. */
  backendClockErrorMs?: number;
  /** Present only for a burst-recovery-v4 run. */
  burstSetup?: BurstSetupResult | BurstSetupError | null;
  clockSamples?: ClockSample[] | null;
  wallClockMs: number;
  trace: {
    version: TraceVersion;
    hash: string;
    planned: TracePlanned;
    source: "provided" | "generated";
  };
  classes: Record<RequestClass, ClassSummary>;
}
