/**
 * The local-inference contention benchmark's shapes: a load summary, one arm's
 * result for a seed and how a seed's arms compared, as the analysis reads
 * them, and the rows its capacity invariants record.
 *
 * What is read comes back from files, and from files that earlier versions
 * wrote, so a field of it is optional wherever the readers already tolerate
 * its absence. A value that is only counted, compared or copied is typed
 * `unknown`.
 */

/** One completed request of a load summary. */
export interface ContentionPhaseSample {
  /** The request's trace arrival, which decides its phase. */
  arrivalMs?: unknown;
  /** The completion offset, which summaries written before arrivals were recorded carry instead. */
  offsetMs?: unknown;
  /** The completion offset under its current name. */
  completedAtMs?: unknown;
  /** When the successful attempt's 2xx headers arrived, as a run offset. */
  responseHeadersAtMs?: unknown;
  latencyMs?: unknown;
  ttftMs?: unknown;
}

/** One local rejection of a load summary. */
export interface ContentionRejectSnapshot {
  requestId?: unknown;
  requestClass?: unknown;
  attempt?: unknown;
  rejectedAtMs?: unknown;
  reason?: unknown;
  admissionRevision?: unknown;
  grant?: { id?: unknown; controllerEpoch?: unknown } | null;
  /** Tyr's admission-time capacity snapshot, as it was sent. */
  detail?: unknown;
}

/** Local rejections of one pool and reason, with their token ranges. */
export interface ContentionRejectAggregate {
  pool?: unknown;
  reason?: unknown;
  grantUnavailable?: unknown;
  count?: unknown;
  requestedMin?: unknown;
  requestedMax?: unknown;
  availableMin?: unknown;
  availableMax?: unknown;
  budgetMin?: unknown;
  budgetMax?: unknown;
}

/** Completions of one arrival phase. */
export interface ContentionLoadWindow {
  completed?: unknown;
  goodputRps?: unknown;
  p50Ms?: unknown;
  p95Ms?: unknown;
  ttftP50Ms?: unknown;
  ttftP95Ms?: unknown;
}

/** One class's run split into the benchmark's phases. */
export interface ContentionLoadWindows {
  idle?: ContentionLoadWindow | null;
  borrow?: ContentionLoadWindow | null;
  contention?: ContentionLoadWindow | null;
  /** Completed after the offered-load window closed. */
  drainCompleted?: unknown;
}

/** What a load summary reports about one request class. */
export interface ContentionLoadClass {
  logical?: unknown;
  attempts?: unknown;
  success?: unknown;
  outputTokens?: unknown;
  inputTokens?: unknown;
  inputTokensReported?: unknown;
  localReject?: unknown;
  localRejectReasons?: Record<string, number> | null;
  localRejectConstraints?: Record<string, number> | null;
  localRejectDetails?: (ContentionRejectAggregate | null)[] | null;
  localRejectSnapshots?: (ContentionRejectSnapshot | null)[] | null;
  admissionClassResponses?: Record<string, number> | null;
  upstreamReject?: unknown;
  borrowedDeadlineAbandoned?: unknown;
  serverError?: unknown;
  serverErrorSnapshots?: { body?: unknown; status?: unknown }[] | null;
  requestError?: unknown;
  requestErrorReasons?: Record<string, number> | null;
  transportError?: unknown;
  exhausted?: unknown;
  drainTimeoutCensored?: unknown;
  /** Requests still incomplete when the drain gave up on them. */
  drainTimeoutSnapshots?: ({ requestId?: unknown; class?: unknown; arrivalMs?: unknown; ageMs?: unknown } | null)[] | null;
  windows?: ContentionLoadWindows | null;
  /** Present only when the load generator ran with `--emit-phase-samples`. */
  phaseSamples?: ContentionPhaseSample[] | null;
}

/** A load summary: `<arm>-seed-<n>.json`, as `load/loadgen.ts` writes it. */
export interface ContentionLoadSummary {
  /** When the load generator started, on the wall clock. */
  startedAtEpochMs?: unknown;
  config?: {
    durationMs?: unknown;
    interactiveResumeStartMs?: unknown;
    interactiveResumeDurationMs?: unknown;
  } | null;
  /** Where a summary that does not echo its configuration carries the run's length. */
  workload?: { durationMs?: unknown } | null;
  classes?: Record<string, ContentionLoadClass | null | undefined> | null;
}

/** One window of a class's results. */
export interface ContentionWindow {
  completed?: number | null;
  goodputRps?: number | null;
  sloGoodputRps?: number | null;
  ttftP95Ms?: number | null;
}

/** A latency distribution's two reported percentiles. */
export interface ContentionPercentiles {
  p50?: number | null;
  p95?: number | null;
}

/** One request class of an arm's result. `summarizeArmClasses` writes it. */
export interface ContentionArmClass {
  logical?: number | null;
  success?: number | null;
  successRate?: number | null;
  goodputRps?: number | null;
  ttftMs?: ContentionPercentiles | null;
  latencyMs?: ContentionPercentiles | null;
  completionTokens?: number | null;
  promptTokens?: number | null;
  totalTokens?: number | null;
  rejectedAdmissions?: number | null;
  deadlineAbandonments?: number | null;
  tornStreams?: number | null;
  serverErrors?: number | null;
  drainTimeoutCensored?: number | null;
  /** Of those, the ones that arrived in the contention window. */
  drainTimeoutCensoredContention?: number | null;
  /** How many responses Tyr labeled with each admission class. */
  admissionClassResponses?: Readonly<Record<string, number>> | null;
  windows?: {
    idle?: ContentionWindow | null;
    borrow?: ContentionWindow | null;
    contention?: ContentionWindow | null;
  } | null;
}

/** One arm's result for one seed, as far as the comparison and the proofs read it. */
export interface ContentionArmResult {
  trace?: { hash?: unknown } | null;
  classes?: Record<string, ContentionArmClass | null | undefined> | null;
}

/** How a seed's arms compared. `compareLocalContention` writes it. */
export interface ContentionComparison {
  traceHashMatches?: unknown;
  traceHash?: unknown;
  interactiveTtftP95RatioVsDirect?: number | null;
  interactiveGoodputRatioVsDirect?: number | null;
  interactiveSloGoodputDeltaRpsVsDirect?: number | null;
  batchBorrowWindowRatioVsStatic?: number | null;
}

/*
 * What the capacity invariants record about the lending arm. A run saves it in
 * `<arm>-capacity-seed-<n>.json`; `capacityInvariantViolations` builds it.
 */

/** One admission from Tyr's provenance ring. */
export interface ObservedAdmission {
  admissionId: unknown;
  sequence: number | null;
  admittedAt: unknown;
  /** When Tyr admitted the request, as an offset into the run, or null when that cannot be told. */
  atMs: number | null;
  admissionClass: unknown;
  priority: unknown;
  grantId: unknown;
  limitRevision: unknown;
}

/** An admission placed on the run's clock. */
export type ExactAdmission = ObservedAdmission & { atMs: number };

/** A floor that fell below the slice promised never to be lent. */
export interface UnlentFloorViolation {
  offsetMs: number;
  admissionClass: string;
  resource: string;
  observed: number;
  threshold: number;
  reason: string;
}

/** Work or floors above what was granted. A breach of the pool's own grant names no class. */
export interface GrantViolation {
  offsetMs: number;
  admissionClass?: string;
  observed: number;
  threshold: number;
  reason: string;
}

/** A class ceiling granted above the nominal one. */
export interface CeilingViolation {
  offsetMs: number;
  admissionClass: string;
  observed: { maxConcurrent: number; maxInFlightTokens: number };
  threshold: { maxConcurrent: number; maxInFlightTokens: number };
  reason: string;
}

/** Batch taking more of the interactive floor after its owner came back for it. */
export interface BorrowGrowthViolation {
  offsetMs: number;
  admissionClass: string;
  observed: {
    batchInFlight: number;
    encroachment: number;
    grandfathered: number;
    entitlementAfterAttrition: number;
    interactiveReleasedConcurrent: number;
    protectedDemandSince: number;
    protectedDemandEvidence: string;
    /** Set when exact provenance placed the admissions. */
    exactAdmissionsAfterDemand?: readonly Readonly<ExactAdmission>[];
    exactAdmissionAttribution?: string | null;
  };
  threshold: string;
  reason: string;
}
