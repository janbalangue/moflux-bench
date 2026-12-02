import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { contentionPoolDefinition, contentionRestorationClaim, nominalClassGrant } from "../demo/local-contention-policy-lib.ts";

const POOL = {
  globalMaxConcurrent: 4, minimumGrantMaxConcurrent: 1, maxQueuePerAgent: 0, globalTokenBudget: 4_000, minimumGrantTokenBudget: 512,
  globalHighPriorityReserve: 0, safetyReservePercent: 0, grantTtlMs: 15_000,
};
const INTERACTIVE = { globalProtectedConcurrent: 3, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 2_400, globalMaxInFlightTokens: 4_000 };
const BATCH = { globalProtectedConcurrent: 1, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 1_600, globalMaxInFlightTokens: 4_000 };
const CONTRACT = {
  admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 15_000 },
  upstreamCapacity: { releaseMechanism: "unlent_floor", sloMs: 15_000 },
};

describe("contentionPoolDefinition", () => {
  test("the static arm's pool carries the class floors and nothing about lending", () => {
    const pool = contentionPoolDefinition("local-static", 15_000, { lending: false });
    assert.deepEqual(pool, { name: "local-static", ...POOL, admissionClassLimits: { interactive: INTERACTIVE, batch: BATCH } });
    assert.equal("admissionClassDemandPolicy" in pool, false);
    assert.ok(Object.isFrozen(pool));
  });

  test("the lending arm's pool adds each class's unlent token slice, the demand policy and the restoration contract", () => {
    const pool = contentionPoolDefinition("local-moflux", 15_000, { lending: true });
    assert.deepEqual(pool, {
      name: "local-moflux",
      ...POOL,
      admissionClassLimits: {
        interactive: { ...INTERACTIVE, globalUnlentProtectedInFlightTokens: 1_200 },
        batch: { ...BATCH, globalUnlentProtectedInFlightTokens: 800 },
      },
      admissionClassDemandPolicy: { enabled: true, reportStaleAfterMs: 5_000, idleAfterMs: 2_000, restoration: CONTRACT },
    });
    // The baseline profile lends the whole concurrency floor, so no class sends an unlent concurrency slice.
    assert.equal("globalUnlentProtectedConcurrent" in pool.admissionClassLimits.interactive, false);
    assert.deepEqual(Object.keys(pool).slice(-2), ["admissionClassLimits", "admissionClassDemandPolicy"]);
  });

  test("the grant lease is the caller's, and both arms take the same one", () => {
    assert.equal(contentionPoolDefinition("p", 3_000, { lending: false }).grantTtlMs, 3_000);
    assert.equal(contentionPoolDefinition("p", 3_000, { lending: true }).grantTtlMs, 3_000);
  });

  test("a pool is refused without an explicit lending flag or with a lease that is not a positive integer", () => {
    assert.throws(() => contentionPoolDefinition("p", 15_000, {}), { message: "contentionPoolDefinition requires an explicit lending flag" });
    for (const grantTtlMs of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => contentionPoolDefinition("p", grantTtlMs, { lending: true }), { message: "contentionPoolDefinition requires a positive integer grant TTL" });
    }
  });
});

describe("contentionRestorationClaim", () => {
  test("the unmanaged arm claims nothing", () => {
    assert.equal(contentionRestorationClaim("direct"), null);
  });

  test("the static arm never lends, which is stronger than any restoration contract", () => {
    const claim = contentionRestorationClaim("static");
    assert.deepEqual(claim, {
      arm: "static",
      contract: null,
      enforceability: { admissionSlots: "never-lent", upstreamCapacity: "never-lent" },
      unlentProtectedConcurrent: { interactive: 3, batch: 1 },
      unlentProtectedTokens: { interactive: 2_400, batch: 1_600 },
      upstreamReclamation: "not-claimed",
    });
    assert.ok(Object.isFrozen(claim) && Object.isFrozen(claim?.enforceability) && Object.isFrozen(claim?.unlentProtectedTokens));
  });

  test("the lending arm holds its slots to an objective and its token slice to an allocation", () => {
    assert.deepEqual(contentionRestorationClaim("moflux"), {
      arm: "moflux",
      contract: CONTRACT,
      enforceability: { admissionSlots: "objective", upstreamCapacity: "unlent_floor" },
      unlentProtectedConcurrent: { interactive: 0, batch: 0 },
      unlentProtectedTokens: { interactive: 1_200, batch: 800 },
      upstreamReclamation: "not-claimed",
    });
  });

  test("an unknown arm is refused", () => {
    assert.throws(() => contentionRestorationClaim("x"), { message: 'unknown local-contention arm "x"' });
  });
});

describe("nominalClassGrant", () => {
  test("is what each class holds while nothing is lent", () => {
    const nominal = nominalClassGrant();
    assert.deepEqual(nominal, {
      interactive: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 2_400, maxInFlightTokens: 4_000 },
      batch: { protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 1_600, maxInFlightTokens: 4_000 },
    });
    assert.ok(Object.isFrozen(nominal) && Object.isFrozen(nominal.interactive) && Object.isFrozen(nominal.batch));
    // The floors sum to the pool, so anything above a class's floor comes out of the other's.
    assert.equal(nominal.interactive.protectedConcurrent + nominal.batch.protectedConcurrent, 4);
  });
});
