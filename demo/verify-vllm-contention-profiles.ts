/**
 * Part of demo/verify-vllm-contention.ts: the long-context workload with its
 * pinned KV pool, the two policy profiles that run on it, and the sweep proof.
 */
import assert from "node:assert/strict";

import { buildTrace } from "../load/trace-lib.ts";
import { reservationBounds } from "./capacity-lib.ts";
import {
  VLLM_HYPOTHESIS_THRESHOLDS,
  VLLM_METAL_LONG_CONTEXT_SWEEP_NAME,
  VLLM_METAL_LONG_CONTEXT_WORKLOAD,
  VLLM_METAL_SWEEP_NAME,
  VLLM_MAX_NUM_SEQS,
  VLLM_METAL_WORKLOAD,
  VLLM_NVIDIA_WORKLOAD,
  VLLM_WORKLOAD,
  vllmArm,
  vllmWorkloadByProfile,
  vllmWorkloadForBackend,
} from "./vllm-contention-lib.ts";
import {
  VLLM_DEFAULT_POLICY_PROFILE,
  VLLM_KV_PRESSURE_THRESHOLDS,
  VLLM_METAL_POLICY,
  VLLM_NVIDIA_POLICY,
  VLLM_POLICY_PROFILES,
  vllmArmDescription,
  vllmPolicyForBackend,
  vllmPolicyProfileByName,
  vllmPoolDefinition,
  vllmSweepNameFor,
} from "./vllm-policy-lib.ts";
import { snapshotVllmMetrics, summarizeVllmTelemetry } from "./vllm-telemetry-lib.ts";
import { vllmSeedProof } from "./vllm-proof-lib.ts";
import {
  VLLM_ADMISSION_BOUNDARY_CHECK,
  summarizeManagedRecovery,
  vllmAdmissionBoundaryCheck,
  vllmSweepProof,
} from "./vllm-sweep-proof-lib.ts";
import type { FixtureArm, SeedProofs } from "./verify-vllm-contention-proof.ts";
import type { armOrderPlan } from "./vllm-contention-lib.ts";
import type { ProofGate, VllmPolicy } from "../types/vllm.ts";

/** What the engine reports at one instant, as the script's metrics text states it. */
export interface EngineMetrics {
  running: number;
  waiting: number;
  kv: number;
  preemptions: number;
  count: number;
  sum: number;
}

/** One sample of a managed arm, as the script builds the four it summarizes. */
interface ManagedFixtureSample {
  offsetMs: number;
  pool: { maxConcurrent: number };
  classes: Record<"interactive" | "batch", { limits: { protectedConcurrent: number }; inFlight: number }>;
}

/** Runs the checks, given what the script built above them and what the seed-proof checks returned. */
export function checkWorkloadAndPolicyProfiles({ metrics, managedSamples, recovery, order, controlPlane, seedProof, metalArms, metalSeedProof, failedGates }: SeedProofs & {
  /** Builds the engine's metrics text for one instant. */
  metrics: (state: EngineMetrics) => string;
  managedSamples: ManagedFixtureSample[];
  recovery: ReturnType<typeof summarizeManagedRecovery>;
  /** The counterbalanced arm order for seeds 1 to 5. */
  order: ReturnType<typeof armOrderPlan>;
}): void {
  // metal-long-context-v1: a pinned KV pool that three long batch requests nearly fill.
  const longContext = VLLM_METAL_LONG_CONTEXT_WORKLOAD;
  assert.equal(vllmWorkloadForBackend("metal"), VLLM_METAL_WORKLOAD, "the default Metal workload is unchanged");
  assert.equal(VLLM_METAL_WORKLOAD.engine, undefined, "the published Metal profile pins no KV pool");
  assert.equal(vllmWorkloadByProfile("metal-long-context-v1", "metal"), longContext);
  assert.throws(() => vllmWorkloadByProfile("metal-long-context-v1", "nvidia"), /runs on --backend=metal/);
  assert.throws(() => vllmWorkloadByProfile("metal-huge", "metal"), /--workload must be one of/);
  assert.equal(vllmSweepNameFor("metal", longContext), VLLM_METAL_LONG_CONTEXT_SWEEP_NAME);
  assert.equal(vllmSweepNameFor("metal", VLLM_METAL_WORKLOAD), VLLM_METAL_SWEEP_NAME);
  assert.equal(vllmSweepNameFor("nvidia", VLLM_NVIDIA_WORKLOAD), "vllm-contention");
  for (const key of [
    "durationMs", "interactiveRps", "interactiveDurationMs", "interactiveInputChars", "interactiveMaxTokens",
    "interactiveResumeStartMs", "interactiveResumeDurationMs", "interactiveResumeRps",
    "batchStartMs", "batchDurationMs", "maxAttempts", "forceOutputLength",
  ] as const) {
    assert.equal(longContext[key], VLLM_METAL_WORKLOAD[key], `long-context keeps metal-balanced-v1 ${key}`);
  }
  // Pool arithmetic from the 1,607 prompt tokens the M1 probe measured for a
  // 7,100-character batch prompt under Qwen2.5-1.5B's chat template.
  const MEASURED_BATCH_PROMPT_TOKENS = 1_607;
  assert.ok(longContext.engine);
  const { blockSize, kvCacheBlocks } = longContext.engine;
  const blocksPerBatch = Math.ceil((MEASURED_BATCH_PROMPT_TOKENS + longContext.batchMaxTokens) / blockSize);
  assert.ok(kvCacheBlocks * blockSize >= 4_096 + blockSize, "the pool still holds one max-length request");
  assert.ok(3 * blocksPerBatch <= kvCacheBlocks, "three batch requests fit");
  assert.ok(4 * blocksPerBatch > kvCacheBlocks, "four do not, so KV binds before max-num-seqs");
  assert.ok(MEASURED_BATCH_PROMPT_TOKENS + longContext.batchMaxTokens <= 4_096);
  // Tyr's token budget must never bind, or concurrencyAdmissionExercised fails.
  const batchGrant = reservationBounds({
    inputChars: longContext.batchInputChars,
    maxTokens: longContext.batchMaxTokens,
  }).requiredLocalGrant;
  assert.ok(
    4 * batchGrant <= VLLM_METAL_POLICY.classes.batch.globalProtectedInFlightTokens,
    "four batch reservations fit the batch token floor",
  );
  // Offered arrivals provide an opportunity for overlap; they do not establish admitted residency.
  for (const seed of [1, 2, 3, 4, 5]) {
    const beforeReturn = buildTrace({ ...longContext, seed }).entries.filter((entry) =>
      entry.class === "batch" &&
      entry.arrivalMs >= longContext.interactiveResumeStartMs - 20_000 &&
      entry.arrivalMs < longContext.interactiveResumeStartMs).length;
    assert.ok(beforeReturn >= 3, `seed ${seed} has ${beforeReturn} batch arrivals in the 20s before demand returns`);
  }

  // vLLM publishes its cache configuration as labels; the pinned pool is read back from the engine.
  const cachedSnapshot = snapshotVllmMetrics(
    `${metrics({ running: 1, waiting: 0, kv: 0.5, preemptions: 0, count: 2, sum: 1 })}` +
      'vllm:cache_config_info{block_size="16",engine="0",num_gpu_blocks="320",num_gpu_blocks_override="320"} 1.0\n',
  );
  assert.deepEqual(cachedSnapshot.cacheConfig, { blockSize: 16, numGpuBlocks: 320, numGpuBlocksOverride: 320 });
  assert.equal(snapshotVllmMetrics(metrics({ running: 0, waiting: 0, kv: 0, preemptions: 0, count: 1, sum: 1 })).cacheConfig, null);

  // Engine state when protected demand returns, and how long work then waits inside vLLM.
  const returnAt = longContext.interactiveResumeStartMs;
  const engineAt = (kv: number, running: number, waiting: number) => snapshotVllmMetrics(metrics({ running, waiting, kv, preemptions: 0, count: 2, sum: 1 }));
  const returned = summarizeVllmTelemetry({
    workload: longContext,
    start: cachedSnapshot,
    end: cachedSnapshot,
    samples: [
      { atMs: returnAt - 1_000, snapshot: engineAt(0.98, 3, 0) },
      { atMs: returnAt, snapshot: engineAt(0.99, 3, 2) },
      { atMs: returnAt + 2_000, snapshot: engineAt(1, 4, 1) },
      { atMs: returnAt + 4_000, snapshot: engineAt(0.7, 3, 0) },
    ],
  });
  assert.equal(returned.cacheConfig?.numGpuBlocks, 320);
  assert.equal(returned.scheduledReturn.kvCacheUsage, 0.99);
  assert.equal(returned.scheduledReturn.waiting, 2);
  assert.equal(returned.scheduledReturn.firstObservedEmptyQueueDelayMs, 4_000);

  // Seed validity with a pinned pool: the pool must be read back and KV must actually fill.
  const longContextArms = Object.fromEntries(Object.entries(metalArms).map(([id, arm]): [string, FixtureArm] => [id, {
    ...arm,
    classes: {
      interactive: { ...arm.classes.interactive, completionTokens: longContext.interactiveMaxTokens },
      batch: { ...arm.classes.batch, completionTokens: longContext.batchMaxTokens },
    },
    runtimeIdentity: { ...arm.runtimeIdentity, blockSize, kvCacheBlocks },
    vllm: {
      ...arm.vllm,
      cacheConfig: { blockSize, numGpuBlocks: kvCacheBlocks, numGpuBlocksOverride: kvCacheBlocks },
      gauges: { ...arm.vllm.gauges, kvCacheUsage: { max: id.startsWith("vllm-") ? 1 : 0.8 } },
    },
  }]));
  const longContextProofWith = (mutate: (variant: Record<string, FixtureArm>) => void) => {
    const variant = structuredClone(longContextArms);
    mutate(variant);
    return vllmSeedProof({
      arms: variant,
      evidence: { moflux: { recovery, controlPlane } },
      backend: "metal",
      workload: longContext,
      policy: VLLM_METAL_POLICY,
    });
  };
  const longContextProof = longContextProofWith(() => {});
  assert.equal(longContextProof.valid, true, JSON.stringify(longContextProof.failed));
  for (const gate of ["kvPoolPinned", "kvPressureExercised"]) {
    assert.ok(longContextProof.gates.some((entry) => entry.gate === gate && entry.passed), gate);
  }
  assert.ok(
    !metalSeedProof.gates.some(({ gate }) => gate === "kvPoolPinned" || gate === "kvPressureExercised"),
    "an unpinned Metal run has no KV-pressure gates",
  );
  assert.deepEqual(
    failedGates(longContextProofWith((variant) => {
      variant.moflux.vllm.cacheConfig = { blockSize, numGpuBlocks: 1_933, numGpuBlocksOverride: null };
    })),
    ["kvPoolPinned"],
    "an engine that ignored the override is not the pinned pool",
  );
  assert.deepEqual(
    failedGates(longContextProofWith((variant) => { delete variant.static.vllm.cacheConfig; })),
    ["kvPoolPinned"],
    "a missing cache configuration fails closed",
  );
  assert.deepEqual(
    failedGates(longContextProofWith((variant) => {
      for (const id of ["vllm-fcfs", "vllm-priority"]) {
        variant[id].vllm.gauges.kvCacheUsage = { max: VLLM_KV_PRESSURE_THRESHOLDS.minPeakKvCacheUsage - 0.01 };
      }
    })),
    ["kvPressureExercised"],
    "a pressure workload that never filled the pool is inconclusive",
  );
  assert.deepEqual(
    failedGates(longContextProofWith((variant) => {
      for (const arm of Object.values(variant)) delete arm.runtimeIdentity.kvCacheBlocks;
    })),
    ["runtimeConfigurationObserved"],
    "the declared engine pool must match the workload",
  );
  assert.ok(
    failedGates(vllmSeedProof({
      arms: metalArms,
      evidence: { moflux: { recovery, controlPlane } },
      backend: "metal",
      workload: longContext,
      policy: VLLM_METAL_POLICY,
    })).includes("kvPoolPinned"),
    "metal-balanced-v1 evidence cannot pass as a long-context run",
  );

  // unlent-concurrency-2: the same long-context run with one lendable interactive slot, not two.
  assert.equal(VLLM_DEFAULT_POLICY_PROFILE, "unlent-concurrency-1");
  for (const policy of [VLLM_NVIDIA_POLICY, VLLM_METAL_POLICY]) {
    assert.equal(policy.profile, "unlent-concurrency-1", "the published policies keep their profile");
    assert.deepEqual(policy.unlentProtectedConcurrent, { interactive: 1, batch: 0 });
  }
  assert.equal(vllmPolicyForBackend("metal", "unlent-concurrency-1"), VLLM_METAL_POLICY);
  const unlent2Policy = vllmPolicyForBackend("metal", "unlent-concurrency-2");
  assert.equal(unlent2Policy.profile, "unlent-concurrency-2");
  assert.deepEqual(unlent2Policy.unlentProtectedConcurrent, { interactive: 2, batch: 0 });
  {
    const { profile: _a, unlentProtectedConcurrent: _b, ...rest } = unlent2Policy;
    const { profile: _c, unlentProtectedConcurrent: _d, ...published } = VLLM_METAL_POLICY;
    assert.deepEqual(rest, published, "only the unlent interactive reserve differs from the published policy");
  }
  assert.throws(() => vllmPolicyForBackend("metal", "unlent-concurrency-3"), /unknown vLLM policy profile/u);
  assert.equal(vllmPolicyProfileByName("unlent-concurrency-2", longContext), VLLM_POLICY_PROFILES["unlent-concurrency-2"]);
  assert.equal(vllmPolicyProfileByName("unlent-concurrency-1", VLLM_NVIDIA_WORKLOAD).interactiveUnlentConcurrent, 1);
  assert.throws(
    () => vllmPolicyProfileByName("unlent-concurrency-2", VLLM_METAL_WORKLOAD),
    /runs only with --workload=metal-long-context-v1/u,
  );
  assert.throws(() => vllmPolicyProfileByName("toString", longContext), /--policy-profile must be one of/u);
  assert.equal(
    vllmSweepNameFor("metal", longContext, "unlent-concurrency-2"),
    "vllm-metal-long-context-unlent-concurrency-2",
    "a different reserve writes its own corpus",
  );
  assert.equal(vllmSweepNameFor("metal", longContext, "unlent-concurrency-1"), VLLM_METAL_LONG_CONTEXT_SWEEP_NAME);
  assert.throws(() => vllmSweepNameFor("nvidia", VLLM_NVIDIA_WORKLOAD, "unlent-concurrency-2"), /runs only with/u);
  // Latchflo receives the larger reserve on the lending pool only.
  const unlent2Moflux = vllmPoolDefinition("vllm-moflux", 15_000, { lending: true, policy: unlent2Policy });
  const publishedMoflux = vllmPoolDefinition("vllm-moflux", 15_000, { lending: true, policy: VLLM_METAL_POLICY });
  assert.equal(unlent2Moflux.admissionClassLimits.interactive.globalUnlentProtectedConcurrent, 2);
  assert.equal(unlent2Moflux.admissionClassLimits.batch.globalUnlentProtectedConcurrent, undefined);
  assert.deepEqual(
    { ...unlent2Moflux.admissionClassLimits.interactive, globalUnlentProtectedConcurrent: 1 },
    publishedMoflux.admissionClassLimits.interactive,
  );
  assert.deepEqual(unlent2Moflux.admissionClassLimits.batch, publishedMoflux.admissionClassLimits.batch);
  assert.deepEqual(
    vllmPoolDefinition("vllm-static", 15_000, { lending: false, policy: unlent2Policy }),
    vllmPoolDefinition("vllm-static", 15_000, { lending: false, policy: VLLM_METAL_POLICY }),
    "the static arm is unchanged",
  );
  assert.equal(vllmArmDescription("moflux", VLLM_METAL_POLICY), vllmArm("moflux").summary);
  assert.equal(
    vllmArmDescription("moflux", unlent2Policy),
    "the same 3/1 partition, with one idle interactive slot lendable and restored",
  );
  assert.equal(vllmArmDescription("static", unlent2Policy), vllmArm("static").summary);
  // Lending two slots is the published policy and a reserve breach under this one.
  const unlent2Recovery = summarizeManagedRecovery(managedSamples, VLLM_WORKLOAD, {
    benchmarkMarkedActiveAtMs: 60_000,
    restorationWasNeeded: true,
  }, unlent2Policy);
  assert.equal(unlent2Recovery.nativeUnlentConcurrentBreaches, 2);
  const oneSlotLend = managedSamples.map((sample) => sample.classes.interactive.limits.protectedConcurrent === 1
    ? { ...sample, classes: { ...sample.classes, interactive: { ...sample.classes.interactive, limits: { protectedConcurrent: 2 } } } }
    : sample);
  const oneSlotRecovery = summarizeManagedRecovery(oneSlotLend, VLLM_WORKLOAD, {
    benchmarkMarkedActiveAtMs: 60_000,
    restorationWasNeeded: true,
  }, unlent2Policy);
  assert.equal(oneSlotRecovery.lendingObserved, true, "a one-slot lend is still lending");
  assert.equal(oneSlotRecovery.nativeUnlentConcurrentBreaches, 0);
  assert.equal(oneSlotRecovery.floorRestorationLatencyMs, 2_000);
  const unlent2ProofWith = (unlentGauges: typeof controlPlane.unlentGauges, value = oneSlotRecovery) => vllmSeedProof({
    arms: longContextArms,
    evidence: { moflux: { recovery: value, controlPlane: { ...controlPlane, unlentGauges } } },
    backend: "metal",
    workload: longContext,
    policy: unlent2Policy,
  });
  const twoSlotGauges = { ...controlPlane.unlentGauges, totalUnlentConcurrent: 2 };
  const unlent2Proof = unlent2ProofWith(twoSlotGauges);
  assert.equal(unlent2Proof.valid, true, JSON.stringify(unlent2Proof.failed));
  assert.deepEqual(
    failedGates(unlent2ProofWith(controlPlane.unlentGauges)),
    ["allocatorUnlentReserve"],
    "the allocator must confirm both withheld slots, not one",
  );
  assert.deepEqual(failedGates(unlent2ProofWith(twoSlotGauges, unlent2Recovery)), ["nativeUnlentFloor"]);
  const reserveGates = (proof: { gates: readonly ProofGate[] }) => Object.fromEntries(proof.gates
    .filter(({ gate }) => gate === "nativeUnlentFloor" || gate === "allocatorUnlentReserve")
    .map(({ gate, threshold, reason }) => [gate, { threshold, reason }]));
  assert.deepEqual(reserveGates(longContextProof), {
    nativeUnlentFloor: {
      threshold: 0,
      reason: "the one-slot allocation-enforced reserve must never disappear from a usable grant",
    },
    allocatorUnlentReserve: {
      threshold: ">=1 concurrent and >=12288 tokens withheld",
      reason: "the allocator's gauges, not the submitted policy, must confirm the native reserve",
    },
  }, "the published profile's reserve gates are unchanged");
  assert.equal(reserveGates(unlent2Proof).nativeUnlentFloor.reason,
    "the two-slot allocation-enforced reserve must never disappear from a usable grant");
  assert.equal(reserveGates(unlent2Proof).allocatorUnlentReserve.threshold, ">=2 concurrent and >=12288 tokens withheld");
  // Acceptance thresholds are shared; the profile changes none of them.
  assert.deepEqual(VLLM_HYPOTHESIS_THRESHOLDS, {
    interactiveSloTtftMaxMs: 5_000,
    interactiveSloLatencyMaxMs: 30_000,
    priorityGoodputDeltaMinRps: 0,
    mofluxPriorityNonInferiorityRps: -0.04,
    batchBorrowGoodputDeltaMinRps: 0.02,
    minimumSeedsWithLending: 3,
    minimumSeedsWithRestoration: 3,
    requiredQueuePeak: 1,
  });

  // admission-8-unlent-2: every admission concurrency doubled against the same engine.
  const boundary8Policy = vllmPolicyForBackend("metal", "admission-8-unlent-2");
  assert.equal(boundary8Policy.profile, "admission-8-unlent-2");
  assert.equal(boundary8Policy.physical.maxConcurrent, 2 * VLLM_MAX_NUM_SEQS);
  assert.deepEqual(
    Object.fromEntries(Object.entries(boundary8Policy.classes).map(([id, limits]) =>
      [id, [limits.globalProtectedConcurrent, limits.globalMaxConcurrent]])),
    { interactive: [6, 8], batch: [2, 8] },
  );
  assert.deepEqual(boundary8Policy.unlentProtectedConcurrent, { interactive: 2, batch: 0 });
  {
    // Only concurrency changes: tokens, unlent token slices and lease timing stay published.
    const withoutConcurrency = (policy: Readonly<VllmPolicy>) => ({
      ...policy,
      profile: null,
      unlentProtectedConcurrent: null,
      physical: { ...policy.physical, maxConcurrent: null },
      classes: Object.fromEntries(Object.entries(policy.classes).map(([id, limits]) =>
        [id, { ...limits, globalProtectedConcurrent: null, globalMaxConcurrent: null }])),
    });
    assert.deepEqual(withoutConcurrency(boundary8Policy), withoutConcurrency(VLLM_METAL_POLICY));
  }
  assert.equal(
    vllmSweepNameFor("metal", longContext, "admission-8-unlent-2"),
    "vllm-metal-long-context-admission-8-unlent-2",
    "a different admission boundary writes its own corpus",
  );
  assert.throws(
    () => vllmPolicyProfileByName("admission-8-unlent-2", VLLM_METAL_WORKLOAD),
    /runs only with --workload=metal-long-context-v1/u,
  );
  const boundary8Moflux = vllmPoolDefinition("vllm-moflux", 15_000, { lending: true, policy: boundary8Policy });
  assert.equal(boundary8Moflux.globalMaxConcurrent, 8);
  assert.equal(boundary8Moflux.maxQueuePerAgent, 0, "a looser boundary still has no admission queue");
  assert.equal(boundary8Moflux.admissionClassLimits.interactive.globalUnlentProtectedConcurrent, 2);
  assert.equal(boundary8Moflux.admissionClassLimits.batch.globalUnlentProtectedConcurrent, undefined);
  const boundary8Static = vllmPoolDefinition("vllm-static", 15_000, { lending: false, policy: boundary8Policy });
  assert.equal(
    boundary8Static.admissionClassLimits.interactive.globalProtectedConcurrent +
      boundary8Static.admissionClassLimits.batch.globalProtectedConcurrent,
    boundary8Static.globalMaxConcurrent,
    "static floors fill the admission boundary, so the partition stays rigid",
  );
  assert.equal(
    vllmArmDescription("static", boundary8Policy),
    "fixed 6/2 protected admission partition, admitting up to 8 requests against max_num_seqs=4, " +
      "in front of vLLM priority scheduling",
  );
  assert.equal(
    vllmArmDescription("moflux", boundary8Policy),
    "the same 6/2 partition, with four idle interactive slots lendable and restored",
  );
  assert.equal(vllmArmDescription("vllm-priority", boundary8Policy), vllmArm("vllm-priority").summary);
  {
    const reasons = (proof: { gates: readonly ProofGate[] }) => Object.fromEntries(proof.gates
      .filter(({ gate }) => ["concurrencyAdmissionExercised", "nativeUnlentFloor"].includes(gate))
      .map(({ gate, reason }) => [gate, reason]));
    assert.deepEqual(reasons(longContextProof), {
      concurrencyAdmissionExercised:
        "the 3/1 concurrency treatment must bind without turning into a token-budget experiment",
      nativeUnlentFloor: "the one-slot allocation-enforced reserve must never disappear from a usable grant",
    }, "the published profile's gate wording is unchanged");
    const boundary8Proof = vllmSeedProof({
      arms: longContextArms,
      evidence: { moflux: { recovery: oneSlotRecovery, controlPlane: { ...controlPlane, unlentGauges: twoSlotGauges } } },
      backend: "metal",
      workload: longContext,
      policy: boundary8Policy,
    });
    assert.deepEqual(reasons(boundary8Proof), {
      concurrencyAdmissionExercised:
        "the 6/2 concurrency treatment must bind without turning into a token-budget experiment",
      nativeUnlentFloor: "the two-slot allocation-enforced reserve must never disappear from a usable grant",
    });
  }
  // The preregistered manipulation check: a MoFlux contention queue of two in 60% of planned seeds.
  assert.deepEqual(VLLM_ADMISSION_BOUNDARY_CHECK, {
    arm: "moflux",
    phase: "contention",
    minWaitingPeak: 2,
    minSeedShare: 0.6,
  });
  assert.equal(
    vllmAdmissionBoundaryCheck({ rows: [], seeds: [1], policy: VLLM_METAL_POLICY }),
    null,
    "no boundary check where admission equals max_num_seqs",
  );
  {
    const queueRow = (seed: number, moflux: number, stat: number) => ({
      seed,
      arms: {
        moflux: { vllm: { phases: { contention: { waiting: { max: moflux } } } } },
        static: { vllm: { phases: { contention: { waiting: { max: stat } } } } },
      },
    });
    const check = (rows: ReturnType<typeof queueRow>[], seeds: number[]) => vllmAdmissionBoundaryCheck({ rows, seeds, policy: boundary8Policy });
    const sweep = check([queueRow(1, 2, 0), queueRow(2, 3, 1), queueRow(3, 1, 0), queueRow(4, 5, 0)], [1, 2, 3, 4, 5]);
    assert.ok(sweep);
    assert.equal(sweep.requiredSeeds, 3);
    assert.equal(sweep.seedsMeeting, 3);
    assert.equal(sweep.passed, true);
    assert.equal(sweep.metric, "arms.moflux.vllm.phases.contention.waiting.max");
    assert.deepEqual(sweep.bySeed[1], { seed: 2, mofluxWaitingPeak: 3, staticWaitingPeak: 1, met: true });
    assert.deepEqual(sweep.bySeed[4], { seed: 5, mofluxWaitingPeak: null, staticWaitingPeak: null, met: false },
      "a planned seed with no row counts against the check");
    assert.equal(check([1, 2, 3, 4, 5].map((seed) => queueRow(seed, seed <= 2 ? 2 : 1, 0)), [1, 2, 3, 4, 5])?.passed,
      false, "two of five seeds are not enough");
    assert.equal(check([queueRow(3, 2, 0)], [3])?.passed, true, "the one-seed pilot needs its seed");
    assert.equal(check([queueRow(3, 1, 0)], [3])?.passed, false);
  }

  const comparison = {
    priorityGoodputDeltaVsFcfsRps: 0.2,
    mofluxGoodputDeltaVsPriorityRps: 0,
    mofluxBatchBorrowDeltaVsStaticRps: 0.2,
  };
  const sweepProof = vllmSweepProof({
    rows: [1, 2, 3, 4, 5].map((seed) => ({
      seed,
      proof: seedProof,
      comparison,
      evidence: { moflux: { recovery } },
    })),
    armOrder: order,
  });
  assert.equal(sweepProof.status, "pass", JSON.stringify(sweepProof, null, 2));
  const inconclusive = vllmSweepProof({ rows: [], armOrder: [] });
  assert.equal(inconclusive.status, "inconclusive");
}
