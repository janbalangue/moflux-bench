/**
 * Grants, events, rebalances and demand as Latchflo reports them, and the
 * lineage the lending analysis resolves from them.
 *
 * They are read back from the controller, so a field is optional wherever an
 * analysis already tolerates its absence.
 */

/** One admission class's limits in a grant. */
export interface AdmissionClassGrant {
  protectedConcurrent?: number | null;
  maxConcurrent?: number | null;
  protectedInFlightTokens?: number | null;
  maxInFlightTokens?: number | null;
}

/** A grant as a handoff or rebalance event lists it, or as the grants endpoint does. */
export interface HandoffGrant {
  grantId?: string | null;
  /** The grant this one replaces. Set on a drain successor. */
  fromGrantId?: string | null;
  /** "staged" for a handoff's new grant, "drain" for a restrictive successor. */
  role?: string | null;
  pool?: string | null;
  instanceId?: string | null;
  /** When the grant's lease runs out. Listed by the grants endpoint. */
  expiresAt?: string | null;
  /** Copied from the grants endpoint into the evidence as they were sent. */
  controllerEpoch?: unknown;
  revision?: unknown;
  issuedAt?: unknown;
  lifecycle?: unknown;
  limits?: {
    maxConcurrent?: number | null;
    tokenBudget?: { budget?: number | null } | null;
    /** Each admission class's limits, by class. Present on a pool with class limits. */
    admissionClasses?: Record<string, AdmissionClassGrant | null | undefined> | null;
  } | null;
}

/** What one member lent or borrowed, as a lending event reports it. */
export interface LendingMember {
  pool?: string | null;
  /** The lender's demand state when it lent, and why it could. */
  demandState?: string | null;
  reason?: string | null;
  released?: { maxConcurrent?: number | null; tokenBudget?: number | null } | null;
  borrowed?: { maxConcurrent?: number | null; tokenBudget?: number | null } | null;
}

/** What a rebalance allocated one member of a capacity group. */
export interface AllocatedMember {
  pool?: string | null;
  allocated?: { maxConcurrent?: number | null; tokenBudget?: number | null } | null;
}

/** A Latchflo controller event, as far as the analyses read it. */
export interface ControllerEvent {
  /** Events are ordered by id, which may arrive as a number or as text. */
  id?: number | string | null;
  type: string;
  createdAt?: string | null;
  /** "capacity_group" for a group's own events, "grant" for an acknowledgment. */
  entityType?: string | null;
  /** What the event is about: a capacity group, a pool for a handoff, a grant for an acknowledgment. */
  entityId?: string | null;
  payload?: {
    /** The group an event about a grant belongs to. */
    capacityGroup?: string | null;
    pool?: string | null;
    handoffId?: string | null;
    /** The acknowledged grant, when the event does not name it as its entity. */
    grantId?: string | null;
    grants?: HandoffGrant[] | null;
    lenders?: LendingMember[] | null;
    borrowers?: LendingMember[] | null;
    /** Each member's allocation after a rebalance. */
    members?: AllocatedMember[] | null;
    /** When a pending floor restoration falls back to lease expiry. */
    floorRestorationDeadline?: string | null;
    /** Why a handoff was aborted. */
    reason?: string | null;
  } | null;
}

/** The response to a capacity group's rebalance, as far as the lending summary reads it. */
export interface RebalanceResult {
  demandAware?: boolean | null;
  members?: AllocatedMember[] | null;
  handoff?: { fallbackDeadline?: string | null } | null;
  floorRestorationDeadline?: string | null;
}

/**
 * One pool's demand as an instance last reported it. The demand endpoint
 * serves the current state, not a history. The counters are copied into the
 * evidence as they were sent.
 */
export interface DemandRecord {
  pool: string;
  instanceId?: unknown;
  receivedAt?: string | null;
  /** When the pool entered its current demand state. */
  stateSince?: string | null;
  hasDemand?: unknown;
  inFlight?: unknown;
  inFlightTokens?: unknown;
  pending?: unknown;
  recentAdmissions?: unknown;
  recentRejections?: unknown;
  recentBudgetRejections?: unknown;
  recentConcurrencyRejections?: unknown;
}

/**
 * A restrictive drain successor resolved back to the staged grant it descends
 * from. An admission under `grantId` counts for `rootGrantId` from
 * `notBeforeAt` on.
 */
export interface GrantLineageEntry {
  grantId: string;
  rootGrantId: string | null | undefined;
  notBeforeAt: string;
}
