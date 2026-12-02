import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { VLLM_METAL_LONG_CONTEXT_WORKLOAD, VLLM_METAL_WORKLOAD, VLLM_NVIDIA_WORKLOAD } from "../demo/vllm-contention-lib.ts";
import {
  VLLM_DEFAULT_POLICY_PROFILE,
  VLLM_GPU_MEMORY_UTILIZATION,
  VLLM_KV_PRESSURE_THRESHOLDS,
  VLLM_METAL_HOST_PRESSURE_LIMITS,
  VLLM_METAL_POLICY,
  VLLM_NVIDIA_POLICY,
  VLLM_POLICY,
  VLLM_POLICY_PROFILES,
  partitionLabel,
  unlentReserveLabel,
  vllmArmDescription,
  vllmGpuMemoryUtilizationForBackend,
  vllmNominalClassGrant,
  vllmPolicyForBackend,
  vllmPolicyProfileByName,
  vllmPoolDefinition,
  vllmSamplingForBackend,
  vllmSweepNameFor,
} from "../demo/vllm-policy-lib.ts";
import type { VllmPolicy } from "../types/vllm.ts";

const interactive = { globalProtectedConcurrent: 3, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 49_152, globalMaxInFlightTokens: 65_536 };
const batch = { globalProtectedConcurrent: 1, globalMaxConcurrent: 4, globalProtectedInFlightTokens: 16_384, globalMaxInFlightTokens: 65_536 };
const published = {
  profile: "unlent-concurrency-1",
  physical: { maxConcurrent: 4, tokenBudget: 65_536, minimumGrantMaxConcurrent: 1, minimumGrantTokenBudget: 4_096 },
  classes: { interactive, batch },
  unlentProtectedConcurrent: { interactive: 1, batch: 0 },
  unlentProtectedTokens: { interactive: 8_192, batch: 4_096 },
  lending: { grantTtlMs: 15_000, enrollmentTtlMs: 3_000, reportStaleAfterMs: 5_000, idleAfterMs: 2_000, restorationSloMs: 15_000, postRunObserveMs: 5_000 },
};
const unlent2 = vllmPolicyForBackend("metal", "unlent-concurrency-2");
const admission8 = vllmPolicyForBackend("metal", "admission-8-unlent-2");

describe("policy profiles", () => {
  test("each name fixes one reserve, and two of them are registered for the long-context workload only", () => {
    assert.deepEqual(VLLM_POLICY_PROFILES, {
      "unlent-concurrency-1": { interactiveUnlentConcurrent: 1, workloads: null, sweepSuffix: "" },
      "unlent-concurrency-2": { interactiveUnlentConcurrent: 2, workloads: ["metal-long-context-v1"], sweepSuffix: "-unlent-concurrency-2" },
      "admission-8-unlent-2": { interactiveUnlentConcurrent: 2, admissionScale: 2, workloads: ["metal-long-context-v1"], sweepSuffix: "-admission-8-unlent-2" },
    });
    assert.equal(VLLM_DEFAULT_POLICY_PROFILE, "unlent-concurrency-1");
    assert.ok(Object.isFrozen(VLLM_POLICY_PROFILES) && Object.values(VLLM_POLICY_PROFILES).every((profile) => Object.isFrozen(profile)));
  });

  test("a profile is found by name once its workload is the one it is registered for", () => {
    assert.equal(vllmPolicyProfileByName("unlent-concurrency-1", null), VLLM_POLICY_PROFILES["unlent-concurrency-1"]);
    assert.equal(vllmPolicyProfileByName("unlent-concurrency-1", VLLM_NVIDIA_WORKLOAD).sweepSuffix, "");
    assert.equal(vllmPolicyProfileByName("admission-8-unlent-2", VLLM_METAL_LONG_CONTEXT_WORKLOAD).admissionScale, 2);
    assert.throws(() => vllmPolicyProfileByName("unlent-concurrency-3", VLLM_METAL_LONG_CONTEXT_WORKLOAD),
      { message: '--policy-profile must be one of unlent-concurrency-1, unlent-concurrency-2, admission-8-unlent-2, got "unlent-concurrency-3"' });
    assert.throws(() => vllmPolicyProfileByName("toString", null), { message: /^--policy-profile must be one of / });
    assert.throws(() => vllmPolicyProfileByName("unlent-concurrency-2", VLLM_METAL_WORKLOAD),
      { message: "policy profile unlent-concurrency-2 runs only with --workload=metal-long-context-v1, not metal-balanced-v1" });
    for (const workload of [null, undefined]) {
      assert.throws(() => vllmPolicyProfileByName("admission-8-unlent-2", workload),
        { message: "policy profile admission-8-unlent-2 runs only with --workload=metal-long-context-v1, not the default" });
    }
  });

  test("a run's results go to a sweep named for its backend, its pinned KV pool and its reserve", () => {
    assert.equal(vllmSweepNameFor("nvidia", VLLM_NVIDIA_WORKLOAD), "vllm-contention");
    assert.equal(vllmSweepNameFor("metal", VLLM_METAL_WORKLOAD), "vllm-metal-contention");
    assert.equal(vllmSweepNameFor("metal", null), "vllm-metal-contention");
    assert.equal(vllmSweepNameFor("metal", VLLM_METAL_LONG_CONTEXT_WORKLOAD), "vllm-metal-long-context");
    assert.equal(vllmSweepNameFor("metal", VLLM_METAL_LONG_CONTEXT_WORKLOAD, "unlent-concurrency-2"), "vllm-metal-long-context-unlent-concurrency-2");
    assert.equal(vllmSweepNameFor("metal", VLLM_METAL_LONG_CONTEXT_WORKLOAD, "admission-8-unlent-2"), "vllm-metal-long-context-admission-8-unlent-2");
    // The profile's own check runs first, whatever the backend.
    assert.throws(() => vllmSweepNameFor("nvidia", VLLM_NVIDIA_WORKLOAD, "unlent-concurrency-2"), { message: /runs only with --workload=metal-long-context-v1, not nvidia-decode-heavy-v1$/ });
    assert.throws(() => vllmSweepNameFor("metal", VLLM_METAL_WORKLOAD, "nope"), { message: /^--policy-profile must be one of / });
  });
});

describe("the managed arms' policy", () => {
  test("CUDA and Metal run the published 3/1 policy with one interactive slot never lent", () => {
    assert.deepEqual(VLLM_NVIDIA_POLICY, published);
    assert.deepEqual(VLLM_METAL_POLICY, published);
    assert.equal(VLLM_POLICY, VLLM_NVIDIA_POLICY);
    for (const part of [VLLM_NVIDIA_POLICY, VLLM_NVIDIA_POLICY.physical, VLLM_NVIDIA_POLICY.classes, VLLM_NVIDIA_POLICY.classes.interactive,
      VLLM_NVIDIA_POLICY.unlentProtectedConcurrent, VLLM_NVIDIA_POLICY.unlentProtectedTokens, VLLM_NVIDIA_POLICY.lending]) assert.ok(Object.isFrozen(part));
  });

  test("a backend's default profile is its registered policy, and another profile changes only what it names", () => {
    assert.equal(vllmPolicyForBackend("nvidia"), VLLM_NVIDIA_POLICY);
    assert.equal(vllmPolicyForBackend("metal", "unlent-concurrency-1"), VLLM_METAL_POLICY);
    assert.deepEqual(unlent2, { ...published, profile: "unlent-concurrency-2", unlentProtectedConcurrent: { interactive: 2, batch: 0 } });
    // The admission scale doubles every admission concurrency and leaves the tokens alone.
    assert.deepEqual(admission8, {
      ...published, profile: "admission-8-unlent-2", physical: { ...published.physical, maxConcurrent: 8 },
      classes: { interactive: { ...interactive, globalProtectedConcurrent: 6, globalMaxConcurrent: 8 }, batch: { ...batch, globalProtectedConcurrent: 2, globalMaxConcurrent: 8 } },
      unlentProtectedConcurrent: { interactive: 2, batch: 0 },
    });
    assert.throws(() => vllmPolicyForBackend("cpu"), { message: 'unknown vLLM policy backend "cpu"' });
    assert.throws(() => vllmPolicyForBackend("metal", "unlent-concurrency-9"), { message: 'unknown vLLM policy profile "unlent-concurrency-9"' });
  });

  test("the partition and the reserve are named in words", () => {
    assert.deepEqual([partitionLabel(VLLM_POLICY), partitionLabel(admission8)], ["3/1", "6/2"]);
    assert.deepEqual([unlentReserveLabel(VLLM_POLICY), unlentReserveLabel(unlent2)], ["one-slot", "two-slot"]);
  });

  test("a managed arm's description follows the policy it runs under", () => {
    assert.equal(vllmArmDescription("vllm-fcfs"), "direct vLLM with its default first-come-first-served scheduler");
    assert.equal(vllmArmDescription("vllm-priority", admission8), "direct vLLM priority scheduling; interactive=0 and batch=10");
    assert.equal(vllmArmDescription("static"), "fixed 3/1 protected admission partition in front of vLLM priority scheduling");
    assert.equal(vllmArmDescription("static", admission8),
      "fixed 6/2 protected admission partition, admitting up to 8 requests against max_num_seqs=4, in front of vLLM priority scheduling");
    assert.equal(vllmArmDescription("moflux"), "the same 3/1 partition, with two idle interactive slots lendable and restored");
    assert.equal(vllmArmDescription("moflux", unlent2), "the same 3/1 partition, with one idle interactive slot lendable and restored");
    assert.equal(vllmArmDescription("moflux", admission8), "the same 6/2 partition, with four idle interactive slots lendable and restored");
    assert.throws(() => vllmArmDescription("redis"), { message: 'unknown vLLM contention arm "redis"' });
  });

  test("the nominal grant restates each class's limits in a grant's own field names", () => {
    const grant = vllmNominalClassGrant();
    assert.deepEqual(grant, {
      interactive: { protectedConcurrent: 3, maxConcurrent: 4, protectedInFlightTokens: 49_152, maxInFlightTokens: 65_536 },
      batch: { protectedConcurrent: 1, maxConcurrent: 4, protectedInFlightTokens: 16_384, maxInFlightTokens: 65_536 },
    });
    assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.interactive));
    assert.deepEqual(vllmNominalClassGrant(admission8).interactive, { protectedConcurrent: 6, maxConcurrent: 8, protectedInFlightTokens: 49_152, maxInFlightTokens: 65_536 });
  });
});

describe("vllmPoolDefinition", () => {
  const pool = { globalMaxConcurrent: 4, minimumGrantMaxConcurrent: 1, maxQueuePerAgent: 0, globalTokenBudget: 65_536, minimumGrantTokenBudget: 4_096,
    globalHighPriorityReserve: 0, safetyReservePercent: 0, grantTtlMs: 15_000 };

  test("the static arm's pool carries the class limits and no demand policy", () => {
    const definition = vllmPoolDefinition("vllm-static", 15_000, { lending: false });
    assert.deepEqual(definition, { name: "vllm-static", ...pool, admissionClassLimits: { interactive, batch } });
    assert.equal(definition.admissionClassLimits.interactive, VLLM_POLICY.classes.interactive);
    assert.ok(Object.isFrozen(definition));
  });

  test("the lending arm's pool adds each class's unlent reserve and a restoration contract that names it", () => {
    assert.deepEqual(vllmPoolDefinition("vllm-moflux", 15_000, { lending: true }), {
      name: "vllm-moflux", ...pool,
      admissionClassLimits: {
        interactive: { ...interactive, globalUnlentProtectedConcurrent: 1, globalUnlentProtectedInFlightTokens: 8_192 },
        // A class with no slot held back carries no concurrency reserve at all.
        batch: { ...batch, globalUnlentProtectedInFlightTokens: 4_096 },
      },
      admissionClassDemandPolicy: {
        enabled: true, reportStaleAfterMs: 5_000, idleAfterMs: 2_000,
        restoration: { admissionSlots: { releaseMechanism: "lease_safe_handoff", sloMs: 15_000 }, upstreamCapacity: { releaseMechanism: "unlent_floor", sloMs: 15_000 } },
      },
    });
    const scaled = vllmPoolDefinition("vllm-moflux", 9_000, { lending: true, policy: admission8 });
    assert.deepEqual([scaled.globalMaxConcurrent, scaled.grantTtlMs, scaled.admissionClassLimits.interactive], [8, 9_000,
      { ...interactive, globalProtectedConcurrent: 6, globalMaxConcurrent: 8, globalUnlentProtectedConcurrent: 2, globalUnlentProtectedInFlightTokens: 8_192 }]);
  });

  test("refuses a pool without a lending flag or a whole positive lease", () => {
    assert.throws(() => vllmPoolDefinition("p", 15_000, {}), { message: "vllmPoolDefinition requires an explicit lending flag" });
    for (const ttl of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => vllmPoolDefinition("p", ttl, { lending: true }), { message: "vllmPoolDefinition requires a positive integer grant TTL" });
    }
  });

  test("refuses a reserve that is not a whole part of the floor it is carved from", () => {
    const withReserve = (unlentProtectedConcurrent: VllmPolicy["unlentProtectedConcurrent"], unlentProtectedTokens = VLLM_POLICY.unlentProtectedTokens) =>
      () => vllmPoolDefinition("vllm-moflux", 15_000, { lending: true, policy: { ...VLLM_POLICY, unlentProtectedConcurrent, unlentProtectedTokens } });
    for (const slots of [4, -1, 1.5]) {
      assert.throws(withReserve({ interactive: slots, batch: 0 }), { message: "vllm-moflux.interactive.globalUnlentProtectedConcurrent is invalid" });
    }
    assert.throws(withReserve({ interactive: 1, batch: 2 }), { message: "vllm-moflux.batch.globalUnlentProtectedConcurrent is invalid" });
    assert.equal(withReserve({ interactive: 3, batch: 1 })().admissionClassLimits.batch.globalUnlentProtectedInFlightTokens, 4_096);
    assert.throws(withReserve({ interactive: 1, batch: 0 }, { interactive: 0, batch: 4_096 }),
      { message: "vllm-moflux.interactive.globalUnlentProtectedInFlightTokens must be positive when restoration.upstreamCapacity uses unlent_floor" });
    assert.throws(withReserve({ interactive: 1, batch: 0 }, { interactive: 8_192, batch: 16_385 }),
      { message: "vllm-moflux.batch.globalUnlentProtectedInFlightTokens (16385) cannot exceed the protected token floor it is carved from (16384)" });
    // A static pool never looks at the reserves.
    assert.equal(vllmPoolDefinition("vllm-static", 15_000, { lending: false, policy: { ...VLLM_POLICY, unlentProtectedConcurrent: { interactive: 9, batch: 9 } } }).name, "vllm-static");
  });
});

describe("what a run is sampled and held to", () => {
  test("Metal is sampled four times more slowly than CUDA, with longer timeouts", () => {
    assert.deepEqual(vllmSamplingForBackend("nvidia"),
      { vllmIntervalMs: 250, vllmTimeoutMs: 3_000, managedIntervalMs: 250, managedTimeoutMs: 3_000, platformIntervalMs: 1_000, platformTimeoutMs: 5_000 });
    assert.deepEqual(vllmSamplingForBackend("metal"),
      { vllmIntervalMs: 1_000, vllmTimeoutMs: 8_000, managedIntervalMs: 1_000, managedTimeoutMs: 8_000, platformIntervalMs: 5_000, platformTimeoutMs: 15_000 });
    assert.ok(Object.isFrozen(vllmSamplingForBackend("metal")));
    assert.throws(() => vllmSamplingForBackend("cpu"), { message: 'unknown vLLM sampling backend "cpu"' });
  });

  test("each backend has its memory setting, and Metal its host-pressure limits", () => {
    assert.deepEqual(VLLM_GPU_MEMORY_UTILIZATION, { nvidia: 0.85, metal: 0.4 });
    assert.deepEqual([vllmGpuMemoryUtilizationForBackend("nvidia"), vllmGpuMemoryUtilizationForBackend("metal")], [0.85, 0.4]);
    assert.throws(() => vllmGpuMemoryUtilizationForBackend("cpu"), { message: 'unknown vLLM memory backend "cpu"' });
    assert.deepEqual(VLLM_METAL_HOST_PRESSURE_LIMITS, { maxSwapoutMiBPerArm: 256, maxCriticalPressureSamples: 0 });
    assert.deepEqual(VLLM_KV_PRESSURE_THRESHOLDS, { minPeakKvCacheUsage: 0.9 });
    assert.ok(Object.isFrozen(VLLM_GPU_MEMORY_UTILIZATION) && Object.isFrozen(VLLM_METAL_HOST_PRESSURE_LIMITS) && Object.isFrozen(VLLM_KV_PRESSURE_THRESHOLDS));
  });
});
