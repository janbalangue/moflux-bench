/** Shared builders for the vLLM proof unit tests: a seed whose four arms are valid evidence, on CUDA or on Metal. */
import type { VllmArmClass, VllmArmResult, VllmRuntimeIdentity, VllmSeedEvidence, VllmWorkload } from "../types/vllm.ts";

export const ARM_IDS = ["vllm-fcfs", "vllm-priority", "static", "moflux"];
const managed = (id: string) => id === "static" || id === "moflux";
const direct = (id: string) => id.startsWith("vllm-");

const MODEL = { model: "Qwen/Qwen2.5-1.5B-Instruct", modelRevision: "0123456789012345678901234567890123456789", servedModel: "moflux-vllm" };

/** The engine an arm ran on in a CUDA run. Only the scheduling policy differs between arms. */
export function cudaIdentity(id: string): VllmRuntimeIdentity {
  return {
    backend: "nvidia", imageId: "sha256:4f2a", engineVersion: "0.18.0", ...MODEL, gpuUuid: "GPU-abc", maxNumSeqs: 4, maxModelLen: 4096,
    gpuMemoryUtilization: 0.85, prefixCaching: false, containerGpuDeviceIds: ["0"], gpuSelectionMatches: true,
    schedulingPolicy: id === "vllm-fcfs" ? "fcfs" : "priority",
  };
}

/** The engine an arm ran on in a native Metal run, with the workload's pinned KV pool when it has one. */
export function metalIdentity(id: string, engine?: VllmWorkload["engine"]): VllmRuntimeIdentity {
  return {
    backend: "metal", engineVersion: "0.29.0", pluginVersion: "0.29.0", ...MODEL, appleChip: "Apple M4 Max", systemMemoryBytes: 68_719_476_736,
    platform: "darwin", arch: "arm64", macosVersion: "15.6.1", maxNumSeqs: 4, maxModelLen: 4096, gpuMemoryUtilization: 0.4, prefixCaching: false,
    pagedAttention: true, schedulingPolicy: id === "vllm-fcfs" ? "fcfs" : "priority",
    ...(engine ? { blockSize: engine.blockSize, kvCacheBlocks: engine.kvCacheBlocks } : {}),
  };
}

/** One class that completed one request of exactly the workload's fixed length. */
export function classResult(sloGoodputRps: number, borrowGoodputRps: number, completionTokens: number): VllmArmClass {
  return {
    success: 1, completionTokens, promptTokens: 32, promptTokenReports: 1, serverErrors: 0, requestErrors: 0, tornStreams: 0,
    windows: { contention: { sloGoodputRps, ttftP95Ms: 500 }, borrow: { goodputRps: borrowGoodputRps } },
  };
}

/**
 * The four arms of a valid seed. The direct arms queued, the managed arms
 * refused on concurrency only, priority beat FCFS on interactive goodput, and
 * MoFlux completed more borrow-phase batch work than the static partition.
 */
export function seedArms(backend: "nvidia" | "metal", workload: Pick<VllmWorkload, "interactiveMaxTokens" | "batchMaxTokens" | "engine">): Record<string, VllmArmResult> {
  return Object.fromEntries(ARM_IDS.map((id): [string, VllmArmResult] => [id, {
    trace: { hash: "trace" },
    generatorSaturated: 0,
    runtimeIdentity: backend === "metal" ? metalIdentity(id, workload.engine) : cudaIdentity(id),
    vllm: {
      missingRequiredMetrics: [], sampleCount: 2, scrapeErrors: [],
      gauges: { waiting: { max: direct(id) ? 3 : 0 }, kvCacheUsage: { max: direct(id) ? 0.97 : 0.6 } },
      histograms: { ttft: { count: 2 }, e2e: { count: 2 } },
      phases: { contention: { waiting: { max: direct(id) ? 3 : 1 } } },
      ...(workload.engine ? { cacheConfig: { numGpuBlocks: workload.engine.kvCacheBlocks, blockSize: workload.engine.blockSize } } : {}),
    },
    ...(backend === "metal"
      ? { gpu: null, hostProcess: { sampleCount: 2, errors: [] },
          hostPressure: { sampleCount: 5, errors: [], worstPressure: "normal", pressureSamples: { critical: 0 }, swapoutMiBDuringArm: 0, freeMiB: { min: 512 } } }
      : { gpu: { sampleCount: 2, errors: [] } }),
    managedSampleCount: managed(id) ? 2 : 0,
    managedSampleErrors: [],
    bindingConstraint: {
      interactive: { budgetLimited: 0, concurrencyLimited: managed(id) ? 1 : 0 },
      batch: { budgetLimited: 0, concurrencyLimited: managed(id) ? 2 : 0 },
    },
    classes: {
      interactive: classResult(id === "vllm-fcfs" ? 1 : 1.2, 0, workload.interactiveMaxTokens),
      batch: classResult(0, id === "moflux" ? 0.3 : id === "static" ? 0.1 : 0.2, workload.batchMaxTokens),
    },
  }]));
}

/** What the controller recorded about the MoFlux arm, and how its floor was seen to come back. */
export function seedEvidence(): { moflux: NonNullable<VllmSeedEvidence["moflux"]> } {
  return { moflux: {
    recovery: { lendingObserved: true, restorationRequired: true, floorWithinSlo: true, nativeUnlentConcurrentBreaches: 0 },
    controlPlane: {
      unlentGauges: { concurrencyStatus: "measured", totalUnlentConcurrent: 1, totalUnlentTokens: 12_288 },
      handoff: { proofComplete: true, unsafeHandoffs: 0 },
      latchfloEpisodes: { status: "measured", episodes: 1 },
    },
  } };
}
