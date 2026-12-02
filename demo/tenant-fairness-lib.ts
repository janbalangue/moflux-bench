import {
  buildRestorationContract,
  restorationEnforceability,
  validateUnlentSlice,
} from "./restoration-contract-lib.ts";
import type { RestorationContract, RestorationEnforceability } from "./restoration-contract-lib.ts";

/** One admission class's limits in a pool definition. Which of them it carries depends on the class policy. */
export interface AdmissionClassLimits {
  globalProtectedConcurrent?: number;
  globalMaxConcurrent: number;
  globalProtectedInFlightTokens?: number;
  globalMaxInFlightTokens: number;
  globalUnlentProtectedInFlightTokens?: number;
}

/** The limits of each admission class under one class policy, by class. */
export type ClassLimitsTable = Readonly<Record<string, Readonly<AdmissionClassLimits>>>;

/** The benchmark's fixed settings. */
export interface TenantFairnessPolicy {
  physical: Readonly<{ maxConcurrent: number; tokenBudget: number; minimumGrantTokenBudget: number }>;
  workload: Readonly<{ minimumNoisyReservationTokensPerAgent: number; minimumNoisyCompletionsPerSeed: number }>;
  adaptive: Readonly<{
    grantTtlMs: number;
    reportStaleAfterMs: number;
    idleAfterMs: number;
    observeIntervalMs: number;
    postRunObserveMs: number;
    restorationObserveTimeoutMs: number;
  }>;
  /** The class limits of each class policy that has any, by policy name. Any other name, "shared" included, has none. */
  classPolicies:
    Readonly<Record<"ceilings" | "protected" | "adaptive" | "unlent", ClassLimitsTable>> &
    Readonly<Record<string, ClassLimitsTable | undefined>>;
  unlentProtectedTokens: Readonly<Record<string, number>>;
  borrowedAdmissionSlotDeadlineMs: number;
}

/** A pool as it is created in Latchflo. */
export interface TenantPoolDefinition {
  name: string;
  globalMaxConcurrent: number;
  minimumGrantMaxConcurrent: number;
  maxQueuePerAgent: number;
  globalTokenBudget: number;
  minimumGrantTokenBudget: number;
  globalHighPriorityReserve: number;
  safetyReservePercent: number;
  grantTtlMs: number;
  /** Left out under the "shared" policy. */
  admissionClassLimits?: ClassLimitsTable;
  /** Present under a lending policy, and then with its restoration contract. */
  admissionClassDemandPolicy?: {
    enabled: boolean;
    reportStaleAfterMs: number;
    idleAfterMs: number;
    restoration: Readonly<RestorationContract> | undefined;
  };
}

/** What a lending class policy's contract entitles its arm to claim. */
export interface TenantRestorationClaim {
  classPolicy: string;
  contract: Readonly<RestorationContract> | undefined;
  enforceability: Readonly<RestorationEnforceability>;
  unlentProtectedTokens: Readonly<Record<string, number>>;
  upstreamReclamation: "not-claimed";
}

/** A workload class's contended window in a load summary. */
interface ContendedWindow {
  completed?: unknown;
  goodputRps?: unknown;
  ttftP95Ms?: unknown;
}

/** One workload class of an arm's load summary, as far as the comparison reads it. */
interface FairnessClassSummary {
  successRate?: unknown;
  localReject?: unknown;
  upstreamReject?: unknown;
  /** How many responses Tyr labeled with each admission class. */
  admissionClassResponses?: Record<string, unknown> | null;
  windows?: { contended?: ContendedWindow | null } | null;
}

/** What the comparison reads of one arm's load summary. A `LoadSummary` satisfies it. */
export interface FairnessArmSummary {
  trace?: { hash?: unknown } | null;
  classes?: Record<string, FairnessClassSummary | null | undefined> | null;
}

/** The premium tenant's outcome in one arm. */
export interface PremiumOutcome {
  successRate: number;
  contendedCompleted: number;
  contendedGoodputRps: number;
  contendedTtftP95Ms: number;
  classifiedResponses: number;
}

/** The noisy tenant's outcome in one arm. */
export interface NoisyOutcome {
  successRate: number;
  contendedCompleted: number;
  contendedGoodputRps: number;
  localRejects: number;
  classifiedResponses: number;
}

type FairnessArm = "shared" | "ceilings" | "protected" | "adaptive";

/** The four arms side by side. */
export interface TenantFairnessComparison {
  traceHashMatches: boolean;
  upstream429s: Readonly<Record<FairnessArm, number>>;
  premium: Readonly<Record<FairnessArm, PremiumOutcome> & {
    protectedVsSharedTtftRatio: number | null;
    protectedVsCeilingsTtftRatio: number | null;
    protectedVsCeilingsGoodputRatio: number | null;
    adaptiveVsProtectedTtftRatio: number | null;
    adaptiveVsProtectedGoodputRatio: number | null;
    adaptiveVsSharedGoodputRatio: number | null;
  }>;
  noisy: Readonly<Record<FairnessArm, NoisyOutcome>>;
}

/** What the proof reads of the lending samples' summary. */
export interface LendingEvidence {
  noisyFloorLent?: boolean;
  noisyDemandObservedAfterLending?: boolean;
  noisyRestorationPendingObserved?: boolean;
  noisyFloorRestored?: boolean;
  hardCeilingsPreservedWhileLent?: boolean;
  hardCeilingsPreservedAfterRestoration?: boolean;
}

/** What the proof reads of the class handoff's summary. */
export interface HandoffEvidence {
  handoffPrepared?: boolean;
  allDrainAcksApplied?: boolean;
  handoffCommitted?: boolean;
  handoffAborted?: boolean;
  committedBeforeLeaseExpiry?: boolean;
}

const PROTECTED_CLASS_LIMITS: ClassLimitsTable = Object.freeze({
  premium: Object.freeze({
    globalProtectedConcurrent: 4,
    globalMaxConcurrent: 8,
    globalProtectedInFlightTokens: 8_000,
    globalMaxInFlightTokens: 64_000,
  }),
  noisy: Object.freeze({
    globalProtectedConcurrent: 4,
    globalMaxConcurrent: 24,
    globalProtectedInFlightTokens: 36_000,
    globalMaxInFlightTokens: 64_000,
  }),
});

/**
 * Exactly half of each protected token floor is withheld from borrowing under
 * Latchflo 0.15.0's `unlent_floor` mechanism.
 *
 * A 50/50 split is chosen so the arm is interpretable rather than optimal: the
 * half that is allocation-enforced and the half that is only an objective are
 * the same size, so any difference the run measures is attributable to the
 * mechanism instead of to how much capacity each mechanism happened to guard.
 */
const UNLENT_PROTECTED_TOKENS: Readonly<Record<string, number>> = Object.freeze({
  premium: 4_000,
  noisy: 18_000,
});

/**
 * Tyr 0.30.0's bounded post-admission deadline for a *borrowed* admission slot.
 *
 * 2.5 s is a starting point, not a calibrated value. The deadline is
 * unconditional — a borrowed request is abandoned this long after admission
 * even with nothing waiting for the floor — so it must sit above the
 * borrower's ordinary completion time or the arm sheds continuously and
 * measures nothing but its own misconfiguration. It is set here at roughly six
 * times the 15-second restoration SLO's per-request scale and below it, which
 * makes the arm distinguishable from the handoff path in principle; whether
 * that holds for this workload is a question the ladder sweep answers rather
 * than assumes.
 *
 * The run reports the evidence either way: `releasedByCause.deadline` rising
 * toward the total borrowed-admission count is the signal that this number is
 * too tight for the workload it was pointed at.
 *
 * The policy is Tyr-local configuration and lives in demo/classes/tyr-r*.yaml;
 * the constant is exported so the config, the runner, and the analysis cannot
 * disagree about which deadline was measured.
 */
export const BORROWED_ADMISSION_SLOT_DEADLINE_MS = 2_500;

export const TENANT_FAIRNESS_POLICY: Readonly<TenantFairnessPolicy> = Object.freeze({
  physical: Object.freeze({
    maxConcurrent: 32,
    tokenBudget: 64_000,
    minimumGrantTokenBudget: 750,
  }),
  workload: Object.freeze({
    minimumNoisyReservationTokensPerAgent: 8_000,
    minimumNoisyCompletionsPerSeed: 4,
  }),
  adaptive: Object.freeze({
    grantTtlMs: 240_000,
    reportStaleAfterMs: 5_000,
    idleAfterMs: 1_000,
    observeIntervalMs: 500,
    postRunObserveMs: 5_000,
    restorationObserveTimeoutMs: 15_000,
  }),
  classPolicies: Object.freeze({
    ceilings: Object.freeze({
      premium: Object.freeze({
        globalMaxConcurrent: 8,
        globalMaxInFlightTokens: 64_000,
      }),
      noisy: Object.freeze({
        globalMaxConcurrent: 24,
        globalMaxInFlightTokens: 64_000,
      }),
    }),
    protected: PROTECTED_CLASS_LIMITS,
    adaptive: PROTECTED_CLASS_LIMITS,
    // Same numeric floors as `adaptive`, so the only variable between the two
    // arms is which release mechanism the restoration contract names.
    unlent: Object.freeze(
      Object.fromEntries(
        Object.entries(PROTECTED_CLASS_LIMITS).map(([admissionClass, limits]): [string, Readonly<AdmissionClassLimits>] => [
          admissionClass,
          Object.freeze({
            ...limits,
            globalUnlentProtectedInFlightTokens:
              UNLENT_PROTECTED_TOKENS[admissionClass],
          }),
        ]),
      ),
    ),
  }),
  unlentProtectedTokens: UNLENT_PROTECTED_TOKENS,
  borrowedAdmissionSlotDeadlineMs: BORROWED_ADMISSION_SLOT_DEADLINE_MS,
});

/** Class policies that ask Latchflo to lend an idle protected class floor. */
export const LENDING_CLASS_POLICIES = Object.freeze(["adaptive", "unlent"]);
const CLASS_POLICIES = Object.freeze([
  "shared",
  "ceilings",
  "protected",
  ...LENDING_CLASS_POLICIES,
]);

export function tenantPoolDefinition(
  name: string,
  grantTtlMs: number,
  { classPolicy = "shared" }: { classPolicy?: string } = {},
): Readonly<TenantPoolDefinition> {
  const policy = TENANT_FAIRNESS_POLICY;
  if (!CLASS_POLICIES.includes(classPolicy)) {
    throw new Error(`unknown tenant-fairness class policy ${classPolicy}`);
  }
  const lending = LENDING_CLASS_POLICIES.includes(classPolicy);
  const classLimits = lending ? policy.classPolicies[classPolicy] : undefined;
  // Latchflo 0.15.0 requires an enabled admission-class lending policy to
  // price restoration per resource. This policy is token-aware because both
  // classes declare a protected token floor, so the upstream contract is
  // mandatory rather than optional.
  const restoration = lending
    ? buildRestorationContract({
        tokenAware: true,
        upstreamMechanism: classPolicy === "unlent" ? "unlent_floor" : "non_preemptive",
        admissionSlotSloMs: policy.adaptive.restorationObserveTimeoutMs,
        upstreamTokenSloMs: policy.adaptive.restorationObserveTimeoutMs,
      })
    : undefined;
  if (classLimits) {
    // Mirror Latchflo's per-class unlent rules so a bad split fails here with
    // the class name rather than at pool creation with a wire path.
    for (const [admissionClass, limits] of Object.entries(classLimits)) {
      validateUnlentSlice({
        label: `${name}.${admissionClass}.globalUnlentProtectedInFlightTokens`,
        unlentTokens: limits.globalUnlentProtectedInFlightTokens,
        protectedTokens: limits.globalProtectedInFlightTokens ?? 0,
        contract: restoration,
        lendingEnabled: true,
      });
    }
  }
  return Object.freeze({
    name,
    globalMaxConcurrent: policy.physical.maxConcurrent,
    minimumGrantMaxConcurrent: 1,
    maxQueuePerAgent: 0,
    globalTokenBudget: policy.physical.tokenBudget,
    minimumGrantTokenBudget: policy.physical.minimumGrantTokenBudget,
    globalHighPriorityReserve: 0,
    safetyReservePercent: 0,
    grantTtlMs,
    ...(classPolicy === "shared"
      ? {}
      : { admissionClassLimits: policy.classPolicies[classPolicy] }),
    ...(lending
      ? {
          admissionClassDemandPolicy: {
            enabled: true,
            reportStaleAfterMs: policy.adaptive.reportStaleAfterMs,
            idleAfterMs: policy.adaptive.idleAfterMs,
            restoration,
          },
        }
      : {}),
  });
}

/**
 * What each resource's configured mechanism entitles this arm to claim.
 *
 * Reported per arm so a five-arm comparison cannot present an allocation-
 * enforced token floor and a wall-clock objective as the same kind of promise.
 */
export function tenantClassRestorationClaim(classPolicy: string): Readonly<TenantRestorationClaim> | null {
  if (!LENDING_CLASS_POLICIES.includes(classPolicy)) return null;
  const { admissionClassDemandPolicy } = tenantPoolDefinition("probe", 60_000, {
    classPolicy,
  });
  const contract = admissionClassDemandPolicy?.restoration;
  return Object.freeze({
    classPolicy,
    contract,
    enforceability: restorationEnforceability(contract),
    unlentProtectedTokens: Object.freeze(
      Object.fromEntries(
        Object.entries(TENANT_FAIRNESS_POLICY.classPolicies[classPolicy] ?? {}).map(
          ([admissionClass, limits]): [string, number] => [
            admissionClass,
            limits.globalUnlentProtectedInFlightTokens ?? 0,
          ],
        ),
      ),
    ),
    /** Latchflo withholds the unlent slice; it never reclaims provider-side tokens. */
    upstreamReclamation: "not-claimed",
  });
}

function classCount(summary: FairnessArmSummary | null | undefined, workload: string, admissionClass: string): number {
  return Number(summary?.classes?.[workload]?.admissionClassResponses?.[admissionClass] ?? 0);
}

function contended(summary: FairnessArmSummary | null | undefined, workload: string): ContendedWindow | null {
  return summary?.classes?.[workload]?.windows?.contended ?? null;
}

function upstreamRejects(summary: FairnessArmSummary | null | undefined): number {
  return Number(summary?.classes?.interactive?.upstreamReject ?? 0) +
    Number(summary?.classes?.batch?.upstreamReject ?? 0);
}

function ratio(numerator: number, denominator: number): number | null {
  return Number(denominator) > 0
    ? +(Number(numerator) / Number(denominator)).toFixed(4)
    : null;
}

export function compareTenantFairness(
  shared: FairnessArmSummary | null | undefined,
  ceilings: FairnessArmSummary | null | undefined,
  protectedArm: FairnessArmSummary | null | undefined,
  adaptiveArm: FairnessArmSummary | null | undefined,
): Readonly<TenantFairnessComparison> {
  const premiumOf = (summary: FairnessArmSummary | null | undefined): PremiumOutcome => {
    const values: FairnessClassSummary = summary?.classes?.interactive ?? {};
    const window = contended(summary, "interactive");
    return {
      successRate: Number(values.successRate ?? 0),
      contendedCompleted: Number(window?.completed ?? 0),
      contendedGoodputRps: Number(window?.goodputRps ?? 0),
      contendedTtftP95Ms: Number(window?.ttftP95Ms ?? 0),
      classifiedResponses: classCount(summary, "interactive", "premium"),
    };
  };
  const noisyOf = (summary: FairnessArmSummary | null | undefined): NoisyOutcome => {
    const values: FairnessClassSummary = summary?.classes?.batch ?? {};
    const window = contended(summary, "batch");
    return {
      successRate: Number(values.successRate ?? 0),
      contendedCompleted: Number(window?.completed ?? 0),
      contendedGoodputRps: Number(window?.goodputRps ?? 0),
      localRejects: Number(values.localReject ?? 0),
      classifiedResponses: classCount(summary, "batch", "noisy"),
    };
  };
  // One entry per arm, in the order the arms are given.
  const premium = {
    shared: premiumOf(shared),
    ceilings: premiumOf(ceilings),
    protected: premiumOf(protectedArm),
    adaptive: premiumOf(adaptiveArm),
  };
  const noisy = {
    shared: noisyOf(shared),
    ceilings: noisyOf(ceilings),
    protected: noisyOf(protectedArm),
    adaptive: noisyOf(adaptiveArm),
  };

  return Object.freeze({
    traceHashMatches:
      shared?.trace?.hash === ceilings?.trace?.hash &&
      ceilings?.trace?.hash === protectedArm?.trace?.hash &&
      protectedArm?.trace?.hash === adaptiveArm?.trace?.hash,
    upstream429s: Object.freeze({
      shared: upstreamRejects(shared),
      ceilings: upstreamRejects(ceilings),
      protected: upstreamRejects(protectedArm),
      adaptive: upstreamRejects(adaptiveArm),
    }),
    premium: Object.freeze({
      ...premium,
      protectedVsSharedTtftRatio: ratio(
        premium.protected.contendedTtftP95Ms,
        premium.shared.contendedTtftP95Ms,
      ),
      protectedVsCeilingsTtftRatio: ratio(
        premium.protected.contendedTtftP95Ms,
        premium.ceilings.contendedTtftP95Ms,
      ),
      protectedVsCeilingsGoodputRatio: ratio(
        premium.protected.contendedGoodputRps,
        premium.ceilings.contendedGoodputRps,
      ),
      adaptiveVsProtectedTtftRatio: ratio(
        premium.adaptive.contendedTtftP95Ms,
        premium.protected.contendedTtftP95Ms,
      ),
      adaptiveVsProtectedGoodputRatio: ratio(
        premium.adaptive.contendedGoodputRps,
        premium.protected.contendedGoodputRps,
      ),
      adaptiveVsSharedGoodputRatio: ratio(
        premium.adaptive.contendedGoodputRps,
        premium.shared.contendedGoodputRps,
      ),
    }),
    noisy: Object.freeze(noisy),
  });
}

export function tenantFairnessProof(
  comparison: TenantFairnessComparison,
  adaptiveLending: LendingEvidence = {},
  adaptiveHandoff: HandoffEvidence = {},
) {
  const minimumNoisyCompletions =
    TENANT_FAIRNESS_POLICY.workload.minimumNoisyCompletionsPerSeed;
  const checks = Object.freeze({
    sameTrace: comparison.traceHashMatches === true,
    noSharedUpstream429s: comparison.upstream429s.shared === 0,
    noCeilingsUpstream429s: comparison.upstream429s.ceilings === 0,
    noProtectedUpstream429s: comparison.upstream429s.protected === 0,
    noAdaptiveUpstream429s: comparison.upstream429s.adaptive === 0,
    ceilingPremiumClassObserved: comparison.premium.ceilings.classifiedResponses > 0,
    ceilingNoisyClassObserved: comparison.noisy.ceilings.classifiedResponses > 0,
    protectedPremiumClassObserved: comparison.premium.protected.classifiedResponses > 0,
    protectedNoisyClassObserved: comparison.noisy.protected.classifiedResponses > 0,
    adaptivePremiumClassObserved: comparison.premium.adaptive.classifiedResponses > 0,
    adaptiveNoisyClassObserved: comparison.noisy.adaptive.classifiedResponses > 0,
    protectedPolicyExercised: comparison.noisy.protected.localRejects > 0,
    adaptivePolicyExercised: comparison.noisy.adaptive.localRejects > 0,
    premiumServedUnderContention: comparison.premium.adaptive.contendedGoodputRps > 0,
    noisyServedUnderContention: comparison.noisy.adaptive.contendedGoodputRps > 0,
    noisyMinimumCompletions:
      comparison.noisy.adaptive.contendedCompleted >= minimumNoisyCompletions,
    adaptiveNoisyFloorLent: adaptiveLending.noisyFloorLent === true,
    adaptiveNoisyDemandObservedAfterLending:
      adaptiveLending.noisyDemandObservedAfterLending === true,
    adaptiveNoisyFloorRestored: adaptiveLending.noisyFloorRestored === true,
    adaptiveHardCeilingsPreservedWhileLent:
      adaptiveLending.hardCeilingsPreservedWhileLent === true,
    adaptiveHardCeilingsPreservedAfterRestoration:
      adaptiveLending.hardCeilingsPreservedAfterRestoration === true,
    adaptiveClassHandoffPrepared: adaptiveHandoff.handoffPrepared === true,
    adaptiveClassDrainAcksApplied: adaptiveHandoff.allDrainAcksApplied === true,
    adaptiveClassHandoffCommitted: adaptiveHandoff.handoffCommitted === true,
    adaptiveClassHandoffNotAborted: adaptiveHandoff.handoffAborted === false,
    adaptiveClassHandoffBeatLeaseExpiry:
      adaptiveHandoff.committedBeforeLeaseExpiry === true,
  });
  const observations = Object.freeze({
    premiumTtftImprovedVsShared:
      comparison.premium.adaptive.contendedTtftP95Ms > 0 &&
      comparison.premium.shared.contendedTtftP95Ms > 0 &&
      comparison.premium.adaptive.contendedTtftP95Ms <
        comparison.premium.shared.contendedTtftP95Ms,
    premiumTtftImprovedVsProtected:
      comparison.premium.adaptive.contendedTtftP95Ms > 0 &&
      comparison.premium.protected.contendedTtftP95Ms > 0 &&
      comparison.premium.adaptive.contendedTtftP95Ms <
        comparison.premium.protected.contendedTtftP95Ms,
    premiumGoodputImprovedVsProtected:
      comparison.premium.adaptive.contendedGoodputRps >
        comparison.premium.protected.contendedGoodputRps,
    restorationPendingObserved:
      adaptiveLending.noisyRestorationPendingObserved === true,
  });
  return Object.freeze({
    passed: Object.values(checks).every(Boolean),
    checks,
    observations,
  });
}
