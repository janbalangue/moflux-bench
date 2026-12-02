/**
 * The contention libraries under the `unlent-concurrency-1` profile. The
 * profile is read once, when `demo/local-contention-lib.ts` loads, so this file
 * selects it first and imports everything afterward.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

process.env.MOFLUX_LOCAL_CONTENTION_PROFILE = "unlent-concurrency-1";
const { CONTENTION_POLICY, CONTENTION_PROFILE, LOCAL_CONTENTION_PROFILE, LOCAL_CONTENTION_SWEEP_NAME } = await import("../demo/local-contention-lib.ts");
const { contentionPoolDefinition, contentionRestorationClaim, nominalClassGrant } = await import("../demo/local-contention-policy-lib.ts");
const { capacityInvariantViolations } = await import("../demo/local-contention-invariants-lib.ts");
const { localContentionSeedProof } = await import("../demo/local-contention-proof-lib.ts");
const { passingSeed, sampleAt } = await import("./contention-support.ts");

describe("the unlent-concurrency-1 profile", () => {
  test("is the one a run selects through the environment, and writes its own sweep", () => {
    assert.equal(LOCAL_CONTENTION_PROFILE, "unlent-concurrency-1");
    assert.deepEqual([CONTENTION_PROFILE.id, CONTENTION_PROFILE.implementation, LOCAL_CONTENTION_SWEEP_NAME],
      ["unlent-concurrency-1", "latchflo-native-unlent-concurrency", "local-inference-contention-unlent-concurrency"]);
  });

  test("keeps the 3/1 partition and both ceilings, and never lends one of the three interactive slots", () => {
    assert.deepEqual(CONTENTION_POLICY.unlentProtectedConcurrent, { interactive: 1, batch: 0 });
    assert.deepEqual([CONTENTION_POLICY.classes.interactive.globalProtectedConcurrent, CONTENTION_POLICY.classes.batch.globalProtectedConcurrent,
      CONTENTION_POLICY.classes.interactive.globalMaxConcurrent, CONTENTION_POLICY.classes.batch.globalMaxConcurrent], [3, 1, 4, 4]);
    assert.deepEqual(nominalClassGrant(), {
      interactive: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 2_400, maxInFlightTokens: 4_000 },
      batch: { protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 1_600, maxInFlightTokens: 4_000 },
    });
  });

  test("only the lending pool, and only its interactive class, sends Latchflo the unlent concurrency slice", () => {
    const lending = contentionPoolDefinition("local-moflux", 15_000, { lending: true });
    assert.deepEqual(lending.admissionClassLimits, {
      interactive: { globalProtectedConcurrent: 3, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 2_400, globalMaxInFlightTokens: 4_000,
        globalUnlentProtectedConcurrent: 1, globalUnlentProtectedInFlightTokens: 1_200 },
      batch: { globalProtectedConcurrent: 1, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 1_600, globalMaxInFlightTokens: 4_000, globalUnlentProtectedInFlightTokens: 800 },
    });
    // The slice comes before the token one, which is the order the pool is sent in.
    assert.deepEqual(Object.keys(lending.admissionClassLimits.interactive).slice(-2), ["globalUnlentProtectedConcurrent", "globalUnlentProtectedInFlightTokens"]);
    const fixed = contentionPoolDefinition("local-static", 15_000, { lending: false });
    assert.equal("globalUnlentProtectedConcurrent" in fixed.admissionClassLimits.interactive, false);
  });

  test("the lending arm's claim names the slot it never lends", () => {
    assert.deepEqual(contentionRestorationClaim("moflux")?.unlentProtectedConcurrent, { interactive: 1, batch: 0 });
    assert.deepEqual(contentionRestorationClaim("static")?.unlentProtectedConcurrent, { interactive: 3, batch: 1 });
  });

  test("an applied interactive floor below the unlent slot is a violation, and one at it is not", () => {
    const floor = (protectedConcurrent: number) => sampleAt(0, { interactive: { limits: { ...nominalClassGrant().interactive, protectedConcurrent } } });
    assert.deepEqual(capacityInvariantViolations([floor(0)]).unlentFloorViolations, [{
      offsetMs: 0, admissionClass: "interactive", resource: "concurrency", observed: 0, threshold: 1,
      reason: "applied protected concurrency floor fell below the native unlent slice",
    }]);
    assert.deepEqual(capacityInvariantViolations([floor(1)]).unlentFloorViolations, []);
  });

  test("a seed is valid only if Latchflo's own gauge showed the unlent slot", () => {
    // The shared seed lends the whole interactive floor, which this profile forbids, so its samples are replaced.
    const seed = { ...passingSeed(), invariants: capacityInvariantViolations([sampleAt(0), sampleAt(250)]) };
    assert.deepEqual(localContentionSeedProof({ ...passingSeed(), unlentGauges: { concurrencyStatus: "measured", totalUnlentConcurrent: 1 } }).failed.map((entry) => entry.gate),
      ["noUnlentFloorViolations"]);
    const gate = (unlentGauges: Parameters<typeof localContentionSeedProof>[0]["unlentGauges"]) => {
      const proof = localContentionSeedProof({ ...seed, unlentGauges });
      return [proof.passed, proof.failed.map((entry) => entry.gate), proof.validity.nativeUnlentConcurrencyObserved.observed];
    };
    assert.deepEqual(gate({ concurrencyStatus: "measured", totalUnlentConcurrent: 1, concurrentSamples: 12 }),
      [true, [], { required: 1, status: "measured", observed: 1, samples: 12 }]);
    // Echoing the configured policy is not an observation of the allocator.
    assert.deepEqual(gate(null), [false, ["nativeUnlentConcurrencyObserved"], { required: 1, status: null, observed: 0, samples: 0 }]);
    assert.deepEqual(gate({ concurrencyStatus: "not_exposed", totalUnlentConcurrent: 1 }),
      [false, ["nativeUnlentConcurrencyObserved"], { required: 1, status: "not_exposed", observed: 1, samples: 0 }]);
    assert.deepEqual(gate({ concurrencyStatus: "measured", totalUnlentConcurrent: 0 })[1], ["nativeUnlentConcurrencyObserved"]);
    assert.equal(localContentionSeedProof({ ...seed, unlentGauges: null }).validity.nativeUnlentConcurrencyObserved.threshold, ">= 1");
  });
});
