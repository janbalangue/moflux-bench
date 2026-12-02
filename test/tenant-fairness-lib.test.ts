import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BORROWED_ADMISSION_SLOT_DEADLINE_MS,
  LENDING_CLASS_POLICIES,
  TENANT_FAIRNESS_POLICY,
  compareTenantFairness,
  tenantClassRestorationClaim,
  tenantFairnessProof,
  tenantPoolDefinition,
} from "../demo/tenant-fairness-lib.ts";
import type { FairnessArmSummary, HandoffEvidence, LendingEvidence } from "../demo/tenant-fairness-lib.ts";

const CEILINGS = { premium: { globalMaxConcurrent: 8, globalMaxInFlightTokens: 64_000 }, noisy: { globalMaxConcurrent: 24, globalMaxInFlightTokens: 64_000 } };
const PROTECTED = {
  premium: { globalProtectedConcurrent: 4, globalMaxConcurrent: 8, globalProtectedInFlightTokens: 8000, globalMaxInFlightTokens: 64_000 },
  noisy: { globalProtectedConcurrent: 4, globalMaxConcurrent: 24, globalProtectedInFlightTokens: 36_000, globalMaxInFlightTokens: 64_000 },
};
const UNLENT = {
  premium: { ...PROTECTED.premium, globalUnlentProtectedInFlightTokens: 4000 },
  noisy: { ...PROTECTED.noisy, globalUnlentProtectedInFlightTokens: 18_000 },
};
const pool = (name: string, grantTtlMs: number) => ({ name, globalMaxConcurrent: 32, minimumGrantMaxConcurrent: 1, maxQueuePerAgent: 0, globalTokenBudget: 64_000,
  minimumGrantTokenBudget: 750, globalHighPriorityReserve: 0, safetyReservePercent: 0, grantTtlMs });
const contract = (upstream: string) => ({ admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 15_000 }, upstreamCapacity: { releaseMechanism: upstream, sloMs: 15_000 } });

/** One arm's load summary: the premium tenant is the interactive class and the noisy one is batch. */
const arm = ({ hash = "h1", premium = {}, noisy = {}, classified = true }: { hash?: string; premium?: object; noisy?: object; classified?: boolean } = {}): FairnessArmSummary => ({
  trace: { hash },
  classes: {
    interactive: { successRate: 0.98, upstreamReject: 0, admissionClassResponses: classified ? { premium: 40 } : {}, windows: { contended: { completed: 30, goodputRps: 3.2, ttftP95Ms: 410 } }, ...premium },
    batch: { successRate: 0.61, localReject: 12, upstreamReject: 0, admissionClassResponses: classified ? { noisy: 55 } : {}, windows: { contended: { completed: 9, goodputRps: 0.9 } }, ...noisy },
  },
});
const shared = arm({ classified: false, premium: { successRate: 0.7, windows: { contended: { completed: 12, goodputRps: 1.1, ttftP95Ms: 2400 } } }, noisy: { localReject: 0, successRate: 0.9 } });
const ceilings = arm({ premium: { windows: { contended: { completed: 25, goodputRps: 2.6, ttftP95Ms: 900 } } } });
const protectedArm = arm({ premium: { windows: { contended: { completed: 30, goodputRps: 3.1, ttftP95Ms: 450 } } } });
const adaptive = arm({ premium: { windows: { contended: { completed: 31, goodputRps: 3.3, ttftP95Ms: 400 } } } });

describe("the tenant fairness policy", () => {
  test("is the reviewed one", () => {
    assert.equal(BORROWED_ADMISSION_SLOT_DEADLINE_MS, 2500);
    assert.deepEqual(LENDING_CLASS_POLICIES, ["adaptive", "unlent"]);
    assert.deepEqual(TENANT_FAIRNESS_POLICY, {
      physical: { maxConcurrent: 32, tokenBudget: 64_000, minimumGrantTokenBudget: 750 },
      workload: { minimumNoisyReservationTokensPerAgent: 8000, minimumNoisyCompletionsPerSeed: 4 },
      adaptive: { grantTtlMs: 240_000, reportStaleAfterMs: 5000, idleAfterMs: 1000, observeIntervalMs: 500, postRunObserveMs: 5000, restorationObserveTimeoutMs: 15_000 },
      classPolicies: { ceilings: CEILINGS, protected: PROTECTED, adaptive: PROTECTED, unlent: UNLENT },
      unlentProtectedTokens: { premium: 4000, noisy: 18_000 },
      borrowedAdmissionSlotDeadlineMs: 2500,
    });
  });

  test("is frozen all the way down, and the adaptive arm shares the protected arm's floors", () => {
    assert.ok(Object.isFrozen(TENANT_FAIRNESS_POLICY) && Object.isFrozen(TENANT_FAIRNESS_POLICY.adaptive) && Object.isFrozen(TENANT_FAIRNESS_POLICY.classPolicies));
    assert.ok(Object.isFrozen(TENANT_FAIRNESS_POLICY.classPolicies.unlent) && Object.isFrozen(TENANT_FAIRNESS_POLICY.classPolicies.unlent.noisy));
    assert.ok(Object.isFrozen(LENDING_CLASS_POLICIES));
    assert.equal(TENANT_FAIRNESS_POLICY.classPolicies.adaptive, TENANT_FAIRNESS_POLICY.classPolicies.protected);
    assert.equal(TENANT_FAIRNESS_POLICY.classPolicies.shared, undefined, "the shared policy has no class limits");
  });
});

describe("tenantPoolDefinition", () => {
  test("the shared pool has no admission classes", () => {
    assert.deepEqual(tenantPoolDefinition("sim-shared", 30_000), pool("sim-shared", 30_000));
    assert.deepEqual(tenantPoolDefinition("sim-shared", 30_000, { classPolicy: "shared" }), pool("sim-shared", 30_000));
    assert.deepEqual(tenantPoolDefinition("sim-shared", 30_000, {}), pool("sim-shared", 30_000));
  });

  test("the ceilings and protected pools carry their class limits and no lending policy", () => {
    assert.deepEqual(tenantPoolDefinition("sim-ceilings", 30_000, { classPolicy: "ceilings" }), { ...pool("sim-ceilings", 30_000), admissionClassLimits: CEILINGS });
    assert.deepEqual(tenantPoolDefinition("sim-protected", 60_000, { classPolicy: "protected" }), { ...pool("sim-protected", 60_000), admissionClassLimits: PROTECTED });
  });

  test("a lending pool states its restoration contract, and only the unlent one withholds a slice", () => {
    assert.deepEqual(tenantPoolDefinition("sim-adaptive", 240_000, { classPolicy: "adaptive" }), { ...pool("sim-adaptive", 240_000), admissionClassLimits: PROTECTED,
      admissionClassDemandPolicy: { enabled: true, reportStaleAfterMs: 5000, idleAfterMs: 1000, restoration: contract("non_preemptive") } });
    assert.deepEqual(tenantPoolDefinition("sim-unlent", 240_000, { classPolicy: "unlent" }), { ...pool("sim-unlent", 240_000), admissionClassLimits: UNLENT,
      admissionClassDemandPolicy: { enabled: true, reportStaleAfterMs: 5000, idleAfterMs: 1000, restoration: contract("unlent_floor") } });
  });

  test("the definition is frozen and keeps the order Latchflo is sent", () => {
    const definition = tenantPoolDefinition("sim-unlent", 240_000, { classPolicy: "unlent" });
    assert.equal(Object.isFrozen(definition), true);
    assert.deepEqual(Object.keys(definition), ["name", "globalMaxConcurrent", "minimumGrantMaxConcurrent", "maxQueuePerAgent", "globalTokenBudget", "minimumGrantTokenBudget",
      "globalHighPriorityReserve", "safetyReservePercent", "grantTtlMs", "admissionClassLimits", "admissionClassDemandPolicy"]);
  });

  test("refuses a class policy it does not know", () => {
    assert.throws(() => tenantPoolDefinition("x", 1, { classPolicy: "other" }), { message: "unknown tenant-fairness class policy other" });
    assert.throws(() => tenantPoolDefinition("x", 1, { classPolicy: "toString" }), { message: "unknown tenant-fairness class policy toString" });
  });
});

describe("tenantClassRestorationClaim", () => {
  test("says what each lending policy's contract entitles the arm to claim", () => {
    assert.deepEqual(tenantClassRestorationClaim("adaptive"), { classPolicy: "adaptive", contract: contract("non_preemptive"),
      enforceability: { admissionSlots: "objective", upstreamCapacity: "objective" }, unlentProtectedTokens: { premium: 0, noisy: 0 }, upstreamReclamation: "not-claimed" });
    assert.deepEqual(tenantClassRestorationClaim("unlent"), { classPolicy: "unlent", contract: contract("unlent_floor"),
      enforceability: { admissionSlots: "objective", upstreamCapacity: "unlent_floor" }, unlentProtectedTokens: { premium: 4000, noisy: 18_000 }, upstreamReclamation: "not-claimed" });
    assert.equal(Object.isFrozen(tenantClassRestorationClaim("unlent")), true);
  });

  test("a policy that does not lend makes no claim", () => {
    for (const policy of ["shared", "ceilings", "protected", "other"]) assert.equal(tenantClassRestorationClaim(policy), null);
  });
});

describe("compareTenantFairness", () => {
  const comparison = compareTenantFairness(shared, ceilings, protectedArm, adaptive);

  test("sets the four arms side by side for each tenant", () => {
    assert.deepEqual(comparison, {
      traceHashMatches: true,
      upstream429s: { shared: 0, ceilings: 0, protected: 0, adaptive: 0 },
      premium: {
        shared: { successRate: 0.7, contendedCompleted: 12, contendedGoodputRps: 1.1, contendedTtftP95Ms: 2400, classifiedResponses: 0 },
        ceilings: { successRate: 0.98, contendedCompleted: 25, contendedGoodputRps: 2.6, contendedTtftP95Ms: 900, classifiedResponses: 40 },
        protected: { successRate: 0.98, contendedCompleted: 30, contendedGoodputRps: 3.1, contendedTtftP95Ms: 450, classifiedResponses: 40 },
        adaptive: { successRate: 0.98, contendedCompleted: 31, contendedGoodputRps: 3.3, contendedTtftP95Ms: 400, classifiedResponses: 40 },
        protectedVsSharedTtftRatio: 0.1875,
        protectedVsCeilingsTtftRatio: 0.5,
        protectedVsCeilingsGoodputRatio: 1.1923,
        adaptiveVsProtectedTtftRatio: 0.8889,
        adaptiveVsProtectedGoodputRatio: 1.0645,
        adaptiveVsSharedGoodputRatio: 3,
      },
      noisy: {
        shared: { successRate: 0.9, contendedCompleted: 9, contendedGoodputRps: 0.9, localRejects: 0, classifiedResponses: 0 },
        ceilings: { successRate: 0.61, contendedCompleted: 9, contendedGoodputRps: 0.9, localRejects: 12, classifiedResponses: 55 },
        protected: { successRate: 0.61, contendedCompleted: 9, contendedGoodputRps: 0.9, localRejects: 12, classifiedResponses: 55 },
        adaptive: { successRate: 0.61, contendedCompleted: 9, contendedGoodputRps: 0.9, localRejects: 12, classifiedResponses: 55 },
      },
    });
    assert.deepEqual(Object.keys(comparison.premium).slice(0, 4), ["shared", "ceilings", "protected", "adaptive"]);
    assert.ok(Object.isFrozen(comparison) && Object.isFrozen(comparison.premium) && Object.isFrozen(comparison.noisy) && Object.isFrozen(comparison.upstream429s));
  });

  test("notices arms that replayed different traces, and counts both classes' upstream rejections", () => {
    assert.equal(compareTenantFairness(shared, ceilings, protectedArm, arm({ hash: "h2" })).traceHashMatches, false);
    assert.deepEqual(compareTenantFairness(arm({ premium: { upstreamReject: 3 }, noisy: { upstreamReject: 2 } }), ceilings, protectedArm, adaptive).upstream429s,
      { shared: 5, ceilings: 0, protected: 0, adaptive: 0 });
  });

  test("an arm without a summary is all zeros and has no ratios", () => {
    const empty = compareTenantFairness(null, undefined, {}, { classes: null });
    assert.deepEqual(empty.premium.adaptive, { successRate: 0, contendedCompleted: 0, contendedGoodputRps: 0, contendedTtftP95Ms: 0, classifiedResponses: 0 });
    assert.deepEqual(empty.noisy.shared, { successRate: 0, contendedCompleted: 0, contendedGoodputRps: 0, localRejects: 0, classifiedResponses: 0 });
    assert.deepEqual([empty.premium.protectedVsSharedTtftRatio, empty.premium.adaptiveVsSharedGoodputRatio, empty.traceHashMatches], [null, null, true]);
  });
});

describe("tenantFairnessProof", () => {
  const comparison = compareTenantFairness(shared, ceilings, protectedArm, adaptive);
  const lent: LendingEvidence = { noisyFloorLent: true, noisyDemandObservedAfterLending: true, noisyRestorationPendingObserved: true, noisyFloorRestored: true,
    hardCeilingsPreservedWhileLent: true, hardCeilingsPreservedAfterRestoration: true };
  const handedOff: HandoffEvidence = { handoffPrepared: true, allDrainAcksApplied: true, handoffCommitted: true, handoffAborted: false, committedBeforeLeaseExpiry: true };
  const failed = (proof: ReturnType<typeof tenantFairnessProof>) => Object.entries(proof.checks).filter(([, passed]) => !passed).map(([name]) => name);

  test("passes when every arm ran the same trace, the classes were exercised and the floor was lent and handed back", () => {
    const proof = tenantFairnessProof(comparison, lent, handedOff);
    assert.equal(proof.passed, true);
    assert.deepEqual(Object.keys(proof.checks), ["sameTrace", "noSharedUpstream429s", "noCeilingsUpstream429s", "noProtectedUpstream429s", "noAdaptiveUpstream429s",
      "ceilingPremiumClassObserved", "ceilingNoisyClassObserved", "protectedPremiumClassObserved", "protectedNoisyClassObserved", "adaptivePremiumClassObserved",
      "adaptiveNoisyClassObserved", "protectedPolicyExercised", "adaptivePolicyExercised", "premiumServedUnderContention", "noisyServedUnderContention", "noisyMinimumCompletions",
      "adaptiveNoisyFloorLent", "adaptiveNoisyDemandObservedAfterLending", "adaptiveNoisyFloorRestored", "adaptiveHardCeilingsPreservedWhileLent",
      "adaptiveHardCeilingsPreservedAfterRestoration", "adaptiveClassHandoffPrepared", "adaptiveClassDrainAcksApplied", "adaptiveClassHandoffCommitted",
      "adaptiveClassHandoffNotAborted", "adaptiveClassHandoffBeatLeaseExpiry"]);
    assert.deepEqual(proof.observations, { premiumTtftImprovedVsShared: true, premiumTtftImprovedVsProtected: true, premiumGoodputImprovedVsProtected: true, restorationPendingObserved: true });
    assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.checks) && Object.isFrozen(proof.observations));
  });

  test("without the controller's evidence the lending and handoff checks fail, and nothing else", () => {
    const proof = tenantFairnessProof(comparison);
    assert.equal(proof.passed, false);
    assert.deepEqual(failed(proof), ["adaptiveNoisyFloorLent", "adaptiveNoisyDemandObservedAfterLending", "adaptiveNoisyFloorRestored", "adaptiveHardCeilingsPreservedWhileLent",
      "adaptiveHardCeilingsPreservedAfterRestoration", "adaptiveClassHandoffPrepared", "adaptiveClassDrainAcksApplied", "adaptiveClassHandoffCommitted",
      "adaptiveClassHandoffNotAborted", "adaptiveClassHandoffBeatLeaseExpiry"]);
    assert.equal(proof.observations.restorationPendingObserved, false);
  });

  test("each part of the evidence is its own check", () => {
    assert.deepEqual(failed(tenantFairnessProof(comparison, lent, { ...handedOff, handoffAborted: true })), ["adaptiveClassHandoffNotAborted"]);
    assert.deepEqual(failed(tenantFairnessProof(comparison, { ...lent, noisyFloorRestored: false }, handedOff)), ["adaptiveNoisyFloorRestored"]);
    assert.deepEqual(failed(tenantFairnessProof(compareTenantFairness(shared, ceilings, protectedArm, arm({ hash: "h2", premium: adaptive.classes?.interactive ?? {} })), lent, handedOff)), ["sameTrace"]);
    assert.deepEqual(failed(tenantFairnessProof(compareTenantFairness(arm({ classified: false, premium: { upstreamReject: 1 } }), ceilings, protectedArm, adaptive), lent, handedOff)),
      ["noSharedUpstream429s"]);
  });

  test("arms that served nothing fail the class and contention checks", () => {
    const proof = tenantFairnessProof(compareTenantFairness(null, undefined, {}, { classes: null }), lent, handedOff);
    assert.deepEqual(failed(proof), ["ceilingPremiumClassObserved", "ceilingNoisyClassObserved", "protectedPremiumClassObserved", "protectedNoisyClassObserved",
      "adaptivePremiumClassObserved", "adaptiveNoisyClassObserved", "protectedPolicyExercised", "adaptivePolicyExercised", "premiumServedUnderContention",
      "noisyServedUnderContention", "noisyMinimumCompletions"]);
    assert.deepEqual(proof.observations, { premiumTtftImprovedVsShared: false, premiumTtftImprovedVsProtected: false, premiumGoodputImprovedVsProtected: false, restorationPendingObserved: true });
  });
});
