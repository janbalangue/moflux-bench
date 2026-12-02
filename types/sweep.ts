/**
 * What a seed sweep reads: one arm's summary as the presenter saves it, and
 * the arms of one seed.
 *
 * An arm's summary is a load summary with what the presenter adds to it. It is
 * read back from a file, and from files that earlier versions wrote, so a
 * field is optional wherever the readers already tolerate its absence. A field
 * that is only copied into the sweep's own summary is typed `unknown`.
 */
import type { BindingConstraint, Percentiles, RequestSizeSummary } from "./summary.ts";

/** One metric across the seeds that reported it. */
export interface MetricSummary {
  n: number;
  median: number | null;
  min: number;
  max: number;
}

/** One request class of an arm's summary, as far as a sweep reads it. A ClassSummary satisfies it. */
export interface SweepClassSummary {
  successRate: number;
  retryAmplification: number;
  localReject: number;
  upstreamReject: number;
  latencyMs: Pick<Percentiles, "p50" | "p95">;
  ttftMs: Pick<Percentiles, "p50" | "p95">;
  success?: number | null;
  /** Local rejections by the limit that refused them. */
  localRejectConstraints?: Readonly<Record<string, number>> | null;
  /** Each local rejection, with the admission layer's own snapshot as `detail`. */
  localRejectSnapshots?: ({ detail?: unknown } | null)[] | null;
  bindingConstraint?: Partial<Pick<BindingConstraint, "budgetLimited" | "concurrencyLimited" | "tokenBoundShare">> | null;
  requestSizes?: Partial<Pick<RequestSizeSummary, "p50" | "p95" | "spread">> | null;
  responseHeadersGapMs?: number | null;
  /** The response-header gap under the name it had before 0.10.0. */
  admissionGapMs?: number | null;
  lastAttemptAtMs?: number | null;
  lastLocalRejectAtMs?: number | null;
}

/** Tyr's timing of one admission outcome. */
interface SavedOutcomeTiming {
  decisionMsAvg?: number | null;
  decisions?: number | null;
  queueWaitMsAvg?: number | null;
}

/** Tyr's admission-decision timing in an arm's summary. */
export interface SavedAdmissionDecision {
  status?: string | null;
  outcomes?: { admitted?: SavedOutcomeTiming | null; rejected?: SavedOutcomeTiming | null } | null;
  instrumentationOverhead?: { runtimeTaxNsPerDecision?: number | null; reportedTimerFloorNs?: number | null } | null;
  /** Pooled across outcomes. A summary from before 0.26.0 has only these. */
  overheadMsAvg?: number | null;
  decisions?: number | null;
  totalDecisions?: number | null;
}

/** The restoration handoff in an arm's lending record, as `demo/lending-evidence-lib.ts` wrote it. */
export interface SavedHandoff {
  observed?: boolean | null;
  committedAt?: string | null;
  aborted?: boolean | null;
  abortReason?: string | null;
  everyDrainApplied?: boolean | null;
  safeEventOrder?: boolean | null;
  commitBeforeBatchAdmission?: boolean | null;
  admissionOrderingStatus?: string | null;
  admissionOrderingProofSource?: string | null;
  exactAdmissionProvenance?: {
    complete?: boolean | null;
    droppedDelta?: number | null;
    captureFailuresDelta?: number | null;
  } | null;
  committedBeforeSafetyDeadline?: boolean | null;
  committedBeforeLeaseExpiry?: boolean | null;
  appliedCapacity?: { observedHeadroomTransfer?: boolean | null; noAppliedOverallocation?: boolean | null } | null;
  firstBatchAdmissionWindow?: unknown;
  safetyDeadline?: string | null;
  fallbackDeadline?: string | null;
  safetyDeadlineSource?: string | null;
  predecessorLeaseDeadline?: string | null;
  successorGrantDeadline?: string | null;
  duplicateDrainAckEvents?: number | null;
  lastDrainAckAt?: string | null;
  drainReadiness?: unknown;
  handoffDurationMs?: number | null;
  demandToDrainStartMs?: number | null;
  drainStartToAcknowledgedMs?: number | null;
  acknowledgedToCommitMs?: number | null;
  attemptToFirstBatchAdmissionMinMs?: number | null;
  attemptToFirstBatchAdmissionMaxMs?: number | null;
  commitToFirstBatchAdmissionMinMs?: number | null;
  commitToFirstBatchAdmissionMaxMs?: number | null;
  demandToFirstBatchAdmissionMinMs?: number | null;
  demandToFirstBatchAdmissionMaxMs?: number | null;
  commitToFirstBatchResponseHeadersMs?: number | null;
  demandToFirstBatchResponseHeadersMs?: number | null;
  /** The two response-header timings under the names they had before 0.21. */
  commitToFirstBatchAdmissionMs?: number | null;
  demandToFirstBatchAdmissionMs?: number | null;
  safetyTimeRemainingMs?: number | null;
  predecessorLeaseLeadMs?: number | null;
  leaseTimeAvoidedMs?: number | null;
}

/** An arm's lending evidence: what the occupancy shows, and what the controller recorded. */
export interface SavedLending {
  idleWindow?: { borrowedSlots?: number | null; borrowed?: boolean | null } | null;
  floorReassertion?: {
    admissionGapMinMs?: number | null;
    admissionGapMaxMs?: number | null;
    responseHeadersGapMs?: number | null;
    /** The response-header gap under the name it had before 0.10.0. */
    admissionGapMs?: number | null;
    firstSuccessGapMs?: number | null;
  } | null;
  controlPlane?: {
    lendingObserved?: boolean | null;
    headroomLendingObserved?: boolean | null;
    floorRestored?: boolean | null;
    controllerFloorRestored?: boolean | null;
    dataPlaneFloorRestored?: boolean | null;
    restorationDurationMs?: number | null;
    handoff?: SavedHandoff | null;
  } | null;
}

/** A headroom lending policy as a saved capacity group carries it. */
export interface SavedHeadroomPolicy {
  minConcurrentHeadroom?: number | null;
  minTokenHeadroom?: number | null;
  demandingSustainMs?: number | null;
  maxDemandingConcurrentLend?: number | null;
  maxDemandingTokenLend?: number | null;
}

/** A capacity-group member in a saved policy. */
export interface SavedGroupMember {
  pool?: string | null;
  guaranteedMaxConcurrent?: number | null;
  guaranteedTokenBudget?: number | null;
  headroomLending?: SavedHeadroomPolicy | null;
}

/** A pool's resolved capacity in a saved policy. */
export interface SavedPool {
  name?: string | null;
  guaranteedMaxConcurrent?: number | null;
  guaranteedTokenBudget?: number | null;
  ceilingMaxConcurrent?: number | null;
  ceilingTokenBudget?: number | null;
  /** The tokens one request of the pool's shape can reserve. */
  reservation?: { requiredLocalGrant?: number | null } | null;
}

/**
 * The capacity policy of a MoFlux arm: the `capacity` block of its summary,
 * and the part of it a sweep keeps as `capacityPolicy`.
 */
export interface SavedCapacity {
  profile?: string | null;
  policy?: string | null;
  batchFloorPercent?: number | null;
  batchConcurrencySlots?: number;
  interactiveConcurrencySlots?: number;
  batchConcurrencyPercent?: number;
  batchTokenPercent?: number;
  envelope?: number;
  tokenBudget?: number;
  capacityGroup?: { members?: SavedGroupMember[] | null } | null;
  demandPolicy?: { enabled?: boolean | null } | null;
  pools?: SavedPool[] | null;
}

/** The scenario the presenter records on every arm. A sweep compares it whole and reads the trace hash. */
export interface SweepScenario {
  id?: unknown;
  workload?: { durationMs?: number | null; [setting: string]: unknown } | null;
  provider?: unknown;
  routing?: unknown;
  trace?: { hash?: string | null } | null;
}

/**
 * The releases a MoFlux arm ran on. A sweep compares it whole, and names it by
 * its Tyr and Latchflo versions.
 */
export interface SweepRuntime {
  tyr?: { version?: unknown; image?: unknown } | null;
  latchflo?: { version?: unknown; image?: unknown } | null;
  /** The libraries the arm was built with. */
  [component: string]: unknown;
}

/** A MoFlux arm's token accounting: numeric metrics, and the progressive reconciliation policy behind them. */
export type TokenAccounting = { progressiveConfiguration?: unknown } & Record<string, unknown>;

/** One arm's summary as the presenter saves it, as far as a sweep reads it. */
export interface SweepArmSummary {
  /** The arm's name. */
  arm?: string | null;
  /** What the class percentiles cover. A summary from before the field existed does not say. */
  percentileScope?: string | null;
  config?: { durationMs?: number | null } | null;
  scenario?: SweepScenario | null;
  /** A sweep reads the batch class's retry amplification nowhere, so a summary may leave it out. */
  classes: {
    interactive: SweepClassSummary;
    batch: Omit<SweepClassSummary, "retryAmplification"> & { retryAmplification?: number };
  };
  simCounters?: { peakActive?: number | null } | null;
  /** What the arm paid a coordinator per admission, whether it consults one, and the ladder rung it ran at. */
  coordinatorLatencyMs?: number | null;
  coordinatorOnAdmissionPath?: boolean | null;
  coordinatorLadderRungMs?: number | null;
  admissionDecision?: SavedAdmissionDecision | null;
  health?: { unattributed?: number | null } | null;
  lending?: SavedLending | null;
  capacity?: SavedCapacity | null;
  runtime?: SweepRuntime | null;
  tokenAccounting?: TokenAccounting | null;
}

/** One seed of a sweep: the arms that ran on its trace, and how the presenter compared them. */
export interface SweepRecord {
  seed: number;
  baseline?: SweepArmSummary | null;
  moflux?: SweepArmSummary | null;
  /** Every other arm, by its key. */
  controlArms?: Record<string, SweepArmSummary | null | undefined> | null;
  /** MoFlux against the baseline, metric by metric. */
  comparison?: { metrics?: Record<string, unknown> | null } | null;
  /** Each policy against the baseline, and MoFlux against each other policy. */
  armComparisons?: {
    versusBaseline?: Record<string, Record<string, unknown> | null | undefined> | null;
    mofluxVersus?: Record<string, Record<string, unknown> | null | undefined> | null;
  } | null;
  scenario?: SweepScenario | null;
  /** Where each arm's evidence file is. */
  arms?: unknown;
}
