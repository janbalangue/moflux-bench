/**
 * The load generator's state while a run is in progress.
 *
 * `load/loadgen.ts` creates one LoadRun and hands it to the library modules
 * that issue requests, render metrics, drain and summarize. Everything that
 * was a module-level variable when the load generator was a single file lives
 * here, so each of those modules can be tested with a run of its own.
 */
import type { LoadgenConfig } from "./loadgen-config.ts";
import type {
  AttemptSample,
  BorrowedDeadlineSnapshot,
  CensoredRequest,
  LocalRejectAggregate,
  LocalRejectSnapshot,
  PhaseSample,
  RequestErrorSnapshot,
  ServerErrorSnapshot,
} from "./summary.ts";
import type { RequestClass, RequestTrace } from "./trace.ts";

/** Counters and evidence for one request class. */
export interface ClassStats {
  logical: number;
  attempts: number;
  success: number;
  /** Cheap: refused before upstream work was spent. */
  localReject: number;
  /** Expensive: a 429 after provider capacity was consumed. */
  upstreamReject: number;
  borrowedDeadlineAbandoned: number;
  borrowedDeadlineSnapshots: BorrowedDeadlineSnapshot[];
  serverError: number;
  serverErrorSnapshots: ServerErrorSnapshot[];
  requestError: number;
  requestErrorReasons: Record<string, number>;
  requestErrorSnapshots: RequestErrorSnapshot[];
  transportError: number;
  /** Gave up after maxAttempts. */
  exhausted: number;
  drainTimeoutCensored: number;
  drainTimeoutSnapshots: CensoredRequest[];
  outputTokens: number;
  inputTokens: number;
  inputTokensReported: number;
  localRejectReasons: Record<string, number>;
  localRejectPools: Record<string, number>;
  localRejectConstraints: Record<string, number>;
  /** Keyed by pool, reason and whether the grant was unavailable. */
  localRejectDetails: Record<string, LocalRejectAggregate>;
  localRejectGrantUnavailable: Record<string, number>;
  localRejectSnapshots: LocalRejectSnapshot[];
  admissionClassResponses: Record<string, number>;
  firstAttemptAtMs: number | null;
  lastAttemptAtMs: number | null;
  lastLocalRejectAtMs: number | null;
  firstResponseHeadersAtMs: number | null;
  firstSuccessAtMs: number | null;
  /** Every completion, kept for the whole run. */
  phaseSamples: PhaseSample[];
  attemptSamples: AttemptSample[];
  retryHints: {
    /** Rejections that carried a usable hint. */
    received: number;
    /** Hints that moved the wait off blind backoff. */
    applied: number;
    blindSleepMs: number;
    hintedSleepMs: number;
  };
  /** Completions inside the rolling metrics window. */
  samples: PhaseSample[];
}

/** What one in-flight logical request is doing, for the drain's diagnosis. */
export interface RequestProgress {
  id: string;
  class: RequestClass;
  arrivalMs: number;
  maxTokens: number;
  inputChars: number;
  startedAt: number;
  updatedAt: number;
  attempt: number;
  phase: string;
  lastStatus: number | null;
  /** Null only when a usage frame reported null. */
  outputTokens: number | null;
}

export interface LoadRun {
  readonly config: Readonly<LoadgenConfig>;
  readonly trace: RequestTrace;
  /** The provider endpoint path for the configured API. */
  readonly providerPath: string;
  readonly stats: Record<RequestClass, ClassStats>;
  /** Wall-clock start of the run. */
  readonly startedAt: number;
  /** Monotonic start of the run; every offset is measured from here. */
  readonly startedAtMonotonic: number;
  inFlight: number;
  /** Arrivals dropped because the in-flight ceiling was reached. */
  generatorSaturated: number;
  metricsRelayPushFailures: number;
  /** In-flight requests by trace id. */
  readonly liveRequests: Map<string, RequestProgress>;
  /** Aborts every outstanding request when the drain gives up. */
  readonly runAbort: AbortController;
}

/** How the drain ended, as `load/drain-lib.ts` reports it to the summary. */
export interface DrainResult {
  /** Wall-clock time the drain began. */
  startedAt: number;
  outcome: "complete" | "censored";
  cause: "idle_stall" | "hard_max" | null;
  censoredRequests: CensoredRequest[];
}
