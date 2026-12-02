/**
 * What an experiment script samples from a managed arm while it runs, and what
 * it concludes from the samples about the return of demand.
 *
 * These shapes are saved as evidence, so a field that an earlier run did not
 * record is optional.
 */

/** What an admission class is granted: its protected floor and its ceiling, in slots and in tokens. */
export interface ClassGrant {
  protectedConcurrent: number;
  maxConcurrent: number;
  protectedInFlightTokens: number;
  maxInFlightTokens: number;
}

/** The grant each admission class holds while nothing is lent, by class id. */
export type NominalGrant = Readonly<Record<string, Readonly<ClassGrant>>>;

/** One admission class's state in a sample. */
export interface ManagedClassSample {
  limits?: {
    protectedConcurrent?: number;
    maxConcurrent?: number;
    protectedInFlightTokens?: number;
    maxInFlightTokens?: number;
  } | null;
  inFlight?: number;
  inFlightTokens?: number;
  protectedConcurrentInUse?: number;
  borrowedConcurrent?: number;
  borrowedInFlightTokens?: number;
  admitted?: number;
  rejected?: number;
  /** The controller's demand state for the class, copied as it was sent. */
  demandState?: unknown;
  demandStateSince?: unknown;
  recentAdmissions?: number;
  recentRejections?: number;
  releasedConcurrent?: number;
  releasedTokens?: number;
  restorationPending?: boolean;
}

/** One sample of a managed arm's admission layer. */
export interface ManagedSample {
  /** When the sample's reads completed, as an offset into the run. */
  offsetMs: number;
  /** When its reads began. */
  sampleStartedAtMs?: number;
  /** Wall-clock slew of the sampler since it started. */
  clockErrorMs?: number;
  observedAt?: string;
  pool?: {
    maxConcurrent?: number;
    tokenBudget?: number;
    inFlight?: number;
    sharedMaxConcurrent?: number;
    limitsRevision?: unknown;
    grant?: unknown;
  } | null;
  /** Each admission class's state, by class id. */
  classes?: Record<string, ManagedClassSample | null | undefined> | null;
  /** Tyr's admission-provenance ring. Recorded in a burst-recovery run. */
  admissionProvenance?: unknown;
  /** The ring's next sequence number when the sample was read. Recorded in a local contention run. */
  provenanceNextSequence?: number | null;
}

/**
 * How a managed arm's interactive floor came back when demand returned.
 * `summarizeDemandTransitions` in `demo/local-contention-timeline-lib.ts`
 * builds it. These are the fields its readers use.
 */
export interface DemandReturn {
  /** When the benchmark marked interactive demand active again, as an offset into the run. */
  benchmarkMarkedActiveAtMs?: number | null;
  /** The first sample that shows the interactive floor back at its nominal value. */
  floorRestoredAtMs?: number | null;
  /** True when the floor had been lent and so had to come back. */
  restorationWasNeeded?: boolean | null;
}
