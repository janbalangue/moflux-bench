/**
 * Part of demo/verify-vllm-contention.ts: what makes a seed valid evidence, on
 * CUDA and on Metal, and what invalidates one.
 */
import assert from "node:assert/strict";

import { VLLM_ARM_IDS, VLLM_METAL_WORKLOAD, VLLM_WORKLOAD } from "./vllm-contention-lib.ts";
import { VLLM_METAL_POLICY } from "./vllm-policy-lib.ts";
import type { summarizeGpuTelemetry, summarizeHostPressure, summarizeProcessTelemetry } from "./vllm-host-telemetry-lib.ts";
import { vllmSeedProof } from "./vllm-proof-lib.ts";
import type { summarizeManagedRecovery } from "./vllm-sweep-proof-lib.ts";
import { dig } from "../load/json-lib.ts";
import type { ProofGate, VllmArmClass, VllmArmResult, VllmRuntimeIdentity } from "../types/vllm.ts";

/** One class of a fixture arm. Its windows are always there, and a check adds rejection evidence to it. */
type FixtureClass = Omit<VllmArmClass, "rejectionDetails"> & {
  success: number;
  completionTokens: number;
  promptTokens: number;
  promptTokenReports: number;
  serverErrors: number;
  requestErrors: number;
  tornStreams: number;
  windows: { contention: { sloGoodputRps: number; ttftP95Ms: number }; borrow: { goodputRps: number } };
  rejectionDetails?: Record<string, unknown>[];
};

/** One arm of a fixture seed: every part a proof reads is there for a check to change or remove. */
export type FixtureArm = Omit<VllmArmResult, "classes" | "bindingConstraint" | "vllm" | "gpu" | "hostProcess" | "hostPressure" | "runtimeIdentity"> & {
  classes: { interactive: FixtureClass; batch: FixtureClass };
  bindingConstraint: Record<"interactive" | "batch", { budgetLimited: number; concurrencyLimited: number; grantUnavailable?: number }>;
  vllm: {
    missingRequiredMetrics: string[];
    sampleCount: number;
    scrapeErrors: unknown[];
    gauges: { waiting: { max: number }; kvCacheUsage?: { max: number } };
    histograms: { ttft: { count: number }; e2e: { count: number } };
    cacheConfig?: { blockSize: number; numGpuBlocks: number; numGpuBlocksOverride: number | null };
  };
  gpu: ReturnType<typeof summarizeGpuTelemetry> | null;
  hostProcess?: ReturnType<typeof summarizeProcessTelemetry>;
  hostPressure?: ReturnType<typeof summarizeHostPressure>;
  runtimeIdentity: VllmRuntimeIdentity;
};

/** What the later checks take from these: the control-plane evidence, the two valid proofs and the Metal arms. */
export type SeedProofs = ReturnType<typeof checkSeedProofs>;

/** Runs the checks on the summaries the script computed from parsed samples, and on the managed arm's recovery. */
export function checkSeedProofs({ gpu, hostProcess, healthyHostPressure, recovery }: {
  gpu: ReturnType<typeof summarizeGpuTelemetry>;
  hostProcess: ReturnType<typeof summarizeProcessTelemetry>;
  healthyHostPressure: ReturnType<typeof summarizeHostPressure>;
  recovery: ReturnType<typeof summarizeManagedRecovery>;
}) {
  const runtime = {
    backend: "nvidia",
    imageId: "sha256:image",
    model: "Qwen/Qwen2.5-1.5B-Instruct",
    gpuUuid: "GPU-abc",
    maxNumSeqs: 4,
    maxModelLen: 4096,
    modelRevision: "0123456789012345678901234567890123456789",
    servedModel: "moflux-vllm",
    engineVersion: "0.18.0",
    gpuMemoryUtilization: 0.85,
    prefixCaching: false,
    containerGpuDeviceIds: ["0"],
    gpuSelectionMatches: true,
  };
  const cls = (slo: number, borrow: number, completionTokens: number): FixtureClass => ({
    success: 1,
    completionTokens,
    promptTokens: 32,
    promptTokenReports: 1,
    serverErrors: 0,
    requestErrors: 0,
    tornStreams: 0,
    windows: {
      contention: { sloGoodputRps: slo, ttftP95Ms: 500 },
      borrow: { goodputRps: borrow },
    },
  });
  const arms = Object.fromEntries(VLLM_ARM_IDS.map((id): [string, FixtureArm] => [id, {
    trace: { hash: "trace" },
    generatorSaturated: 0,
    runtimeIdentity: { ...runtime, schedulingPolicy: id === "vllm-fcfs" ? "fcfs" : "priority" },
    vllm: {
      missingRequiredMetrics: [],
      sampleCount: 2,
      scrapeErrors: [],
      gauges: { waiting: { max: id.startsWith("vllm-") ? 3 : 0 } },
      histograms: { ttft: { count: 2 }, e2e: { count: 2 } },
    },
    gpu,
    managedSampleCount: ["static", "moflux"].includes(id) ? 2 : 0,
    managedSampleErrors: [],
    bindingConstraint: {
      interactive: { budgetLimited: 0, concurrencyLimited: ["static", "moflux"].includes(id) ? 1 : 0 },
      batch: { budgetLimited: 0, concurrencyLimited: ["static", "moflux"].includes(id) ? 2 : 0 },
    },
    classes: {
      interactive: cls(id === "vllm-fcfs" ? 1 : 1.2, 0, VLLM_WORKLOAD.interactiveMaxTokens),
      batch: cls(
        0,
        id === "moflux" ? 0.3 : id === "static" ? 0.1 : 0.2,
        VLLM_WORKLOAD.batchMaxTokens,
      ),
    },
  }]));
  const controlPlane = {
    unlentGauges: {
      concurrencyStatus: "measured",
      totalUnlentConcurrent: 1,
      totalUnlentTokens: 12_288,
    },
    handoff: { proofComplete: true, unsafeHandoffs: 0 },
    latchfloEpisodes: { status: "measured", episodes: 1 },
  };
  const seedProof = vllmSeedProof({ arms, evidence: { moflux: { recovery, controlPlane } } });
  assert.equal(seedProof.valid, true, JSON.stringify(seedProof.failed));
  const zeroDirectSloArms = structuredClone(arms);
  for (const id of ["vllm-fcfs", "vllm-priority"]) {
    zeroDirectSloArms[id].classes.interactive.windows.contention.sloGoodputRps = 0;
  }
  const zeroDirectSloProof = vllmSeedProof({
    arms: zeroDirectSloArms,
    evidence: { moflux: { recovery, controlPlane } },
  });
  assert.equal(zeroDirectSloProof.valid, false);
  assert.ok(zeroDirectSloProof.failed.some(({ gate }) => gate === "interactiveSloSignal"));
  const tokenBoundArms = structuredClone(arms);
  tokenBoundArms.moflux.bindingConstraint.batch.budgetLimited = 1;
  tokenBoundArms.moflux.classes.batch.rejectionDetails = [{
    pool: "vllm-moflux",
    reason: "budget_limit",
    count: 1,
    requestedMin: 16_385,
    requestedMax: 16_385,
    availableMin: 16_384,
    availableMax: 16_384,
    budgetMin: 65_536,
    budgetMax: 65_536,
  }];
  tokenBoundArms.moflux.classes.batch.budgetRejectionSnapshots = [{
    requestId: "batch-7",
    globalInFlight: 3,
    globalMaxConcurrent: 4,
    tokenBudget: { requested: 16_385, available: 16_384 },
  }];
  const tokenBoundProof = vllmSeedProof({
    arms: tokenBoundArms,
    evidence: { moflux: { recovery, controlPlane } },
  });
  const tokenBoundGate = tokenBoundProof.failed.find(
    ({ gate }) => gate === "concurrencyAdmissionExercised",
  );
  assert.ok(tokenBoundGate);
  assert.equal(dig(tokenBoundGate.observed, "budgetLimited"), 1);
  assert.equal(
    dig(tokenBoundGate.observed, "budgetRejectionEvidence", "moflux", "batch", "ranges", "0", "requestedMax"),
    16_385,
  );
  assert.equal(
    dig(tokenBoundGate.observed, "budgetRejectionEvidence", "moflux", "batch", "snapshots", "0", "globalInFlight"),
    3,
  );
  assert.ok(
    seedProof.gates.some(({ gate, passed }) => gate === "managedGrantContinuity" && passed),
    "a seed without zero-envelope refusals passes grant continuity",
  );
  // Tyr reports budget_limit while holding its even fail-closed revision between
  // Latchflo grants. That is a control-plane gap, so it must invalidate the seed
  // without being counted as token pressure.
  const grantGapArms = structuredClone(arms);
  grantGapArms.static.bindingConstraint.batch.grantUnavailable = 2;
  grantGapArms.static.classes.batch.grantUnavailableRejections = 2;
  grantGapArms.static.classes.batch.grantUnavailableSnapshots = [
    { requestId: "batch-1", reason: "budget_limit", rejectedAtMs: 27_507.2, admissionRevision: 130 },
    { requestId: "batch-2", reason: "budget_limit", rejectedAtMs: 27_710.4, admissionRevision: 130 },
  ];
  grantGapArms.static.classes.batch.rejectionDetails = [{
    pool: "vllm-static",
    reason: "budget_limit",
    grantUnavailable: true,
    count: 2,
    budgetMin: 0,
    budgetMax: 0,
  }];
  const grantGapProof = vllmSeedProof({
    arms: grantGapArms,
    evidence: { moflux: { recovery, controlPlane } },
  });
  assert.equal(grantGapProof.valid, false);
  const grantGapGate = grantGapProof.failed.find(({ gate }) => gate === "managedGrantContinuity");
  assert.ok(grantGapGate);
  assert.equal(dig(grantGapGate.observed, "grantUnavailable"), 2);
  assert.equal(dig(grantGapGate.observed, "byArm", "static", "batch", "snapshots", "0", "admissionRevision"), 130);
  assert.ok(
    !grantGapProof.failed.some(({ gate }) => gate === "concurrencyAdmissionExercised"),
    "zero-envelope refusals are not token pressure",
  );
  const upstreamErrorArms = structuredClone(arms);
  upstreamErrorArms.moflux.classes.interactive.serverErrors = 1;
  upstreamErrorArms.moflux.classes.interactive.serverErrorCauses = { "upstream_error:ECONNRESET": 1 };
  const upstreamErrorGate = vllmSeedProof({
    arms: upstreamErrorArms,
    evidence: { moflux: { recovery, controlPlane } },
  }).failed.find(({ gate }) => gate === "noEngineOrTransportErrors");
  assert.ok(upstreamErrorGate);
  assert.deepEqual(dig(upstreamErrorGate.observed, "moflux", "serverErrorCauses", "interactive"), {
    "upstream_error:ECONNRESET": 1,
  });
  const noInferenceArms = structuredClone(arms);
  for (const arm of Object.values(noInferenceArms)) {
    for (const workload of ["interactive", "batch"] as const) {
      arm.classes[workload].completionTokens = 0;
      arm.classes[workload].promptTokens = 0;
      arm.classes[workload].promptTokenReports = 0;
    }
    arm.vllm.histograms.ttft.count = 0;
    arm.vllm.histograms.e2e.count = 0;
  }
  const noInferenceProof = vllmSeedProof({
    arms: noInferenceArms,
    evidence: { moflux: { recovery, controlPlane } },
  });
  assert.equal(noInferenceProof.valid, false);
  assert.ok(noInferenceProof.failed.some(({ gate }) => gate === "successfulInferenceObserved"));
  assert.ok(noInferenceProof.failed.some(({ gate }) => gate === "vllmRequestMetricsActive"));
  const metalArms = Object.fromEntries(VLLM_ARM_IDS.map((id): [string, FixtureArm] => [id, {
    ...arms[id],
    classes: {
      interactive: {
        ...arms[id].classes.interactive,
        completionTokens: VLLM_METAL_WORKLOAD.interactiveMaxTokens,
      },
      batch: {
        ...arms[id].classes.batch,
        completionTokens: VLLM_METAL_WORKLOAD.batchMaxTokens,
      },
    },
    gpu: null,
    hostProcess,
    hostPressure: healthyHostPressure,
    runtimeIdentity: {
      backend: "metal",
      engineVersion: "0.29.0",
      pluginVersion: "0.29.0",
      model: runtime.model,
      modelRevision: runtime.modelRevision,
      servedModel: runtime.servedModel,
      appleChip: "Apple M4 Max",
      systemMemoryBytes: 68_719_476_736,
      platform: "darwin",
      arch: "arm64",
      macosVersion: "15.6.1",
      maxNumSeqs: 4,
      maxModelLen: 4096,
      gpuMemoryUtilization: 0.4,
      prefixCaching: false,
      pagedAttention: true,
      schedulingPolicy: id === "vllm-fcfs" ? "fcfs" : "priority",
    },
  }]));
  const metalSeedProof = vllmSeedProof({
    arms: metalArms,
    evidence: { moflux: { recovery, controlPlane } },
    backend: "metal",
    workload: VLLM_METAL_WORKLOAD,
    policy: VLLM_METAL_POLICY,
  });
  assert.equal(metalSeedProof.valid, true, JSON.stringify(metalSeedProof.failed));
  assert.ok(metalSeedProof.gates.some(({ gate, passed }) => gate === "hostMemoryHeadroom" && passed));
  const metalProofWith = (mutate: (variant: Record<string, FixtureArm>) => void, options: { gpuMemoryUtilization?: number } = {}) => {
    const variant = structuredClone(metalArms);
    mutate(variant);
    return vllmSeedProof({
      arms: variant,
      evidence: { moflux: { recovery, controlPlane } },
      backend: "metal",
      workload: VLLM_METAL_WORKLOAD,
      policy: VLLM_METAL_POLICY,
      ...options,
    });
  };
  const failedGates = (proof: { failed: readonly ProofGate[] }) => proof.failed.map(({ gate }) => gate);
  // A host that swaps gigabytes during an arm cannot produce arm-effect evidence.
  const thrashing = metalProofWith((variant) => {
    variant.moflux.hostPressure = { ...healthyHostPressure, swapoutMiBDuringArm: 6_000 };
  });
  assert.deepEqual(failedGates(thrashing), ["hostMemoryHeadroom"]);
  assert.equal(
    dig(thrashing.failed[0].observed, "moflux", "swapoutMiB"),
    6_000,
  );
  assert.deepEqual(
    failedGates(metalProofWith((variant) => {
      variant.static.hostPressure = {
        ...healthyHostPressure,
        pressureSamples: { normal: 1, warn: 0, critical: 1, unknown: 0 },
      };
    })),
    ["hostMemoryHeadroom"],
  );
  assert.deepEqual(
    failedGates(metalProofWith((variant) => { delete variant["vllm-fcfs"].hostPressure; })),
    ["hostMemoryHeadroom"],
    "missing pressure evidence fails closed",
  );
  assert.deepEqual(
    failedGates(metalProofWith((variant) => {
      variant["vllm-priority"].hostPressure = { ...healthyHostPressure, errors: ["vm_stat timed out"] };
    })),
    ["hostMemoryHeadroom"],
  );
  assert.ok(
    metalProofWith((variant) => {
      variant.moflux.hostPressure = { ...healthyHostPressure, swapoutMiBDuringArm: 255.9 };
    }).valid,
    "incidental paging under the limit is tolerated",
  );
  // The observed engine memory setting must match the run's declared value.
  const undeclared = metalProofWith((variant) => {
    for (const arm of Object.values(variant)) arm.runtimeIdentity.gpuMemoryUtilization = 0.85;
  });
  assert.deepEqual(failedGates(undeclared), ["runtimeConfigurationObserved"]);
  assert.ok(
    metalProofWith((variant) => {
      for (const arm of Object.values(variant)) arm.runtimeIdentity.gpuMemoryUtilization = 0.85;
    }, { gpuMemoryUtilization: 0.85 }).valid,
    "an explicitly declared override is a controlled runtime",
  );
  const wrongMetalWorkloadProof = vllmSeedProof({
    arms: metalArms,
    evidence: { moflux: { recovery, controlPlane } },
    backend: "metal",
    policy: VLLM_METAL_POLICY,
  });
  assert.equal(wrongMetalWorkloadProof.valid, false);
  assert.ok(
    wrongMetalWorkloadProof.failed.some(({ gate }) => gate === "successfulInferenceObserved"),
  );
  return { controlPlane, seedProof, metalArms, metalSeedProof, failedGates };
}
