/**
 * Whether one seed of the vLLM experiment is valid evidence: every arm ran the
 * same trace on the same engine, the telemetry is complete, the treatment was
 * exercised, and the controller's own record agrees with what was sampled.
 *
 * `vllm-sweep-proof-lib.ts` compares the arms of a seed and judges the
 * hypotheses across seeds.
 */

import {
  VLLM_ARM_IDS,
  VLLM_HYPOTHESIS_THRESHOLDS,
  VLLM_MAX_NUM_SEQS,
  VLLM_WORKLOAD,
  vllmArm,
} from "./vllm-contention-lib.ts";
import {
  VLLM_KV_PRESSURE_THRESHOLDS,
  VLLM_METAL_HOST_PRESSURE_LIMITS,
  VLLM_POLICY,
  partitionLabel,
  unlentReserveLabel,
  vllmGpuMemoryUtilizationForBackend,
} from "./vllm-policy-lib.ts";
import { REQUIRED_VLLM_METRICS, observed } from "./vllm-telemetry-lib.ts";
import type {
  ProofGate,
  VllmArmClass,
  VllmArmResult,
  VllmPolicy,
  VllmRuntimeIdentity,
  VllmSeedEvidence,
  VllmWorkload,
} from "../types/vllm.ts";

/** `Array.isArray` as a guard that keeps the element type of a list that cannot be written to. */
const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);

export function gate(name: string, passed: boolean, observedValue: unknown, threshold: unknown, reason: string): Readonly<ProofGate> {
  return Object.freeze({ gate: name, passed: passed === true, observed: observedValue, threshold, reason });
}

export function vllmSeedProof({
  arms = {},
  evidence = {},
  backend = "nvidia",
  workload = VLLM_WORKLOAD,
  policy = VLLM_POLICY,
  gpuMemoryUtilization,
}: {
  /** Each arm's result, by arm. */
  arms?: Record<string, VllmArmResult | null | undefined>;
  evidence?: VllmSeedEvidence | null;
  backend?: string;
  workload?: Pick<VllmWorkload, "interactiveMaxTokens" | "batchMaxTokens" | "engine">;
  policy?: Pick<VllmPolicy, "classes" | "unlentProtectedConcurrent" | "unlentProtectedTokens">;
  /** The memory setting the engine was started with. Left out, it is the backend's registered one. */
  gpuMemoryUtilization?: number | null;
} = {}) {
  if (!["nvidia", "metal"].includes(backend)) {
    throw new Error(`unknown vLLM proof backend ${JSON.stringify(backend)}`);
  }
  const metal = backend === "metal";
  const expectedGpuMemoryUtilization =
    gpuMemoryUtilization ?? vllmGpuMemoryUtilizationForBackend(backend);
  const gates: ProofGate[] = [];
  gates.push(gate(
    "allArmsPresent",
    VLLM_ARM_IDS.every((id) => arms[id]),
    Object.keys(arms),
    VLLM_ARM_IDS,
    "all four arms must complete",
  ));
  const hashes = VLLM_ARM_IDS.map((id) => arms[id]?.trace?.hash).filter(Boolean);
  gates.push(gate(
    "identicalTrace",
    hashes.length === VLLM_ARM_IDS.length && new Set(hashes).size === 1,
    hashes,
    "one hash",
    "every arm must replay the same immutable request trace",
  ));
  gates.push(gate(
    "generatorHeadroom",
    VLLM_ARM_IDS.every((id) => Number(arms[id]?.generatorSaturated ?? 1) === 0),
    Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, arms[id]?.generatorSaturated ?? null])),
    0,
    "a saturated load generator invalidates the run",
  ));
  const missing = Object.fromEntries(
    VLLM_ARM_IDS.map((id) => [id, arms[id]?.vllm?.missingRequiredMetrics ?? REQUIRED_VLLM_METRICS]),
  );
  gates.push(gate(
    "vllmMetricsComplete",
    VLLM_ARM_IDS.every((id) =>
      isList(missing[id]) &&
      missing[id].length === 0 &&
      Number(arms[id]?.vllm?.sampleCount ?? 0) > 0),
    missing,
    "no missing required metrics",
    "queue, occupancy, KV, preemption, and timing claims require their engine metrics",
  ));
  const inferenceActivity = Object.fromEntries(VLLM_ARM_IDS.map((id) => {
    const interactive: VllmArmClass = arms[id]?.classes?.interactive ?? {};
    const batch: VllmArmClass = arms[id]?.classes?.batch ?? {};
    return [id, {
      successes: Number(interactive.success ?? 0) + Number(batch.success ?? 0),
      completionTokens:
        Number(interactive.completionTokens ?? 0) + Number(batch.completionTokens ?? 0),
      expectedCompletionTokens:
        Number(interactive.success ?? 0) * workload.interactiveMaxTokens +
        Number(batch.success ?? 0) * workload.batchMaxTokens,
      promptTokens: Number(interactive.promptTokens ?? 0) + Number(batch.promptTokens ?? 0),
      promptTokenReports:
        Number(interactive.promptTokenReports ?? 0) + Number(batch.promptTokenReports ?? 0),
    }];
  }));
  gates.push(gate(
    "successfulInferenceObserved",
    VLLM_ARM_IDS.every((id) => {
      const observed = inferenceActivity[id];
      return observed.successes > 0 &&
        observed.completionTokens === observed.expectedCompletionTokens &&
        observed.promptTokens > 0 &&
        observed.promptTokenReports === observed.successes;
    }),
    inferenceActivity,
    "exact fixed completion tokens plus prompt usage for every success in every arm",
    "HTTP or stream completion without generated-token evidence is not successful inference",
  ));
  const requestMetricActivity = Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, {
    ttftCount: arms[id]?.vllm?.histograms?.ttft?.count ?? null,
    e2eCount: arms[id]?.vllm?.histograms?.e2e?.count ?? null,
  }]));
  gates.push(gate(
    "vllmRequestMetricsActive",
    VLLM_ARM_IDS.every((id) =>
      Number(requestMetricActivity[id].ttftCount ?? 0) > 0 &&
      Number(requestMetricActivity[id].e2eCount ?? 0) > 0),
    requestMetricActivity,
    "positive measured TTFT and end-to-end histogram counts per arm",
    "metric names alone do not prove that vLLM executed any measured request",
  ));
  gates.push(gate(
    metal ? "hostProcessTelemetryPresent" : "gpuTelemetryPresent",
    VLLM_ARM_IDS.every((id) =>
      Number((metal ? arms[id]?.hostProcess : arms[id]?.gpu)?.sampleCount ?? 0) > 0),
    Object.fromEntries(VLLM_ARM_IDS.map((id) => [
      id,
      (metal ? arms[id]?.hostProcess : arms[id]?.gpu)?.sampleCount ?? 0,
    ])),
    ">0 per arm",
    metal
      ? "a native Metal experiment must record the vLLM process tree and its host pressure"
      : "a GPU-backed experiment must record the GPU it used and its pressure",
  ));
  gates.push(gate(
    "telemetryIntegrity",
    VLLM_ARM_IDS.every((id) =>
      (arms[id]?.vllm?.scrapeErrors?.length ?? 1) === 0 &&
      ((metal ? arms[id]?.hostProcess : arms[id]?.gpu)?.errors?.length ?? 1) === 0),
    Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, {
      vllmScrapeErrors: arms[id]?.vllm?.scrapeErrors ?? null,
      platformSampleErrors: (metal ? arms[id]?.hostProcess : arms[id]?.gpu)?.errors ?? null,
    }])),
    "zero scrape/sample errors",
    "missing intervals can hide the short queue, KV, or restoration transition under test",
  ));
  if (metal) {
    const limits = VLLM_METAL_HOST_PRESSURE_LIMITS;
    const byArm = Object.fromEntries(VLLM_ARM_IDS.map((id) => {
      const pressure = arms[id]?.hostPressure;
      return [id, {
        samples: pressure?.sampleCount ?? 0,
        errors: pressure?.errors ?? null,
        worstPressure: pressure?.worstPressure ?? null,
        criticalSamples: pressure?.pressureSamples?.critical ?? null,
        swapoutMiB: pressure?.swapoutMiBDuringArm ?? null,
        minFreeMiB: pressure?.freeMiB?.min ?? null,
      }];
    }));
    gates.push(gate(
      "hostMemoryHeadroom",
      Object.values(byArm).every((arm) =>
        arm.samples > 0 &&
        Array.isArray(arm.errors) && arm.errors.length === 0 &&
        arm.criticalSamples !== null && arm.criticalSamples <= limits.maxCriticalPressureSamples &&
        arm.swapoutMiB !== null && arm.swapoutMiB <= limits.maxSwapoutMiBPerArm),
      byArm,
      `per arm: pressure samples present and error-free, critical <= ${limits.maxCriticalPressureSamples}, ` +
        `swap-out <= ${limits.maxSwapoutMiBPerArm} MiB`,
      "a swapping host degrades Docker networking, control-plane requests, and engine latency together; that is host contention, not an arm effect",
    ));
  }
  gates.push(gate(
    "managedSamplerIntegrity",
    ["static", "moflux"].every((id) =>
      Number(arms[id]?.managedSampleCount ?? 0) > 0 &&
      (arms[id]?.managedSampleErrors?.length ?? 1) === 0),
    Object.fromEntries(["static", "moflux"].map((id) => [id, {
      samples: arms[id]?.managedSampleCount ?? 0,
      errors: arms[id]?.managedSampleErrors ?? null,
    }])),
    "at least one sample and zero errors per managed arm",
    "admission restoration cannot be reconstructed through gaps in Tyr/controller sampling",
  ));
  const managedConstraints = ["static", "moflux"].flatMap((id) =>
    ["interactive", "batch"].map((cls) => arms[id]?.bindingConstraint?.[cls] ?? {}));
  const budgetLimited = managedConstraints.reduce(
    (sum, value) => sum + Number(value?.budgetLimited ?? 0),
    0,
  );
  const concurrencyLimited = managedConstraints.reduce(
    (sum, value) => sum + Number(value?.concurrencyLimited ?? 0),
    0,
  );
  const budgetRejectionEvidence = Object.fromEntries(
    ["static", "moflux"].map((id) => [
      id,
      Object.fromEntries(["interactive", "batch"].map((admissionClass) => [
        admissionClass,
        {
          ranges: (isList(arms[id]?.classes?.[admissionClass]?.rejectionDetails)
            ? arms[id].classes[admissionClass].rejectionDetails
            : []
          ).filter((detail) => detail?.reason === "budget_limit" && detail?.grantUnavailable !== true),
          snapshots: isList(
            arms[id]?.classes?.[admissionClass]?.budgetRejectionSnapshots,
          )
            ? arms[id].classes[admissionClass].budgetRejectionSnapshots
            : [],
        },
      ])),
    ]),
  );
  gates.push(gate(
    "concurrencyAdmissionExercised",
    concurrencyLimited > 0 && budgetLimited === 0,
    { concurrencyLimited, budgetLimited, budgetRejectionEvidence },
    "concurrencyLimited>0 and budgetLimited=0",
    `the ${partitionLabel(policy)} concurrency treatment must bind without turning into a token-budget experiment`,
  ));
  // Tyr reports these as budget_limit or concurrency_limit, but they were made
  // with a zero capacity envelope: the arm had no live Latchflo grant.
  const grantUnavailable = Object.fromEntries(["static", "moflux"].map((id) => [
    id,
    Object.fromEntries(["interactive", "batch"].map((admissionClass) => [admissionClass, {
      count: Number(arms[id]?.classes?.[admissionClass]?.grantUnavailableRejections ?? 0),
      snapshots: isList(arms[id]?.classes?.[admissionClass]?.grantUnavailableSnapshots)
        ? arms[id].classes[admissionClass].grantUnavailableSnapshots
        : [],
    }])),
  ]));
  const grantUnavailableTotal = Object.values(grantUnavailable)
    .flatMap((byClass) => Object.values(byClass))
    .reduce((sum, entry) => sum + entry.count, 0);
  gates.push(gate(
    "managedGrantContinuity",
    grantUnavailableTotal === 0,
    { grantUnavailable: grantUnavailableTotal, byArm: grantUnavailable },
    "0 refusals with a zero capacity envelope",
    `a managed arm that refuses work because it holds no live grant is measuring a control-plane gap, not the ${partitionLabel(policy)} treatment`,
  ));
  const queuePeak = Math.max(
    0,
    ...["vllm-fcfs", "vllm-priority"].map((id) => Number(arms[id]?.vllm?.gauges?.waiting?.max ?? 0)),
  );
  gates.push(gate(
    "contentionExercised",
    queuePeak >= VLLM_HYPOTHESIS_THRESHOLDS.requiredQueuePeak,
    queuePeak,
    `>=${VLLM_HYPOTHESIS_THRESHOLDS.requiredQueuePeak}`,
    "at least one direct arm must show a non-empty vLLM waiting queue",
  ));
  const directSloGoodput = Object.fromEntries(
    ["vllm-fcfs", "vllm-priority"].map((id) => [
      id,
      observed(arms[id]?.classes?.interactive?.windows?.contention?.sloGoodputRps),
    ]),
  );
  gates.push(gate(
    "interactiveSloSignal",
    Object.values(directSloGoodput).some((value) => value !== null && value > 0),
    directSloGoodput,
    ">0 req/s in at least one direct arm",
    "an all-zero direct comparison cannot support priority or non-inferiority claims",
  ));
  const identities = VLLM_ARM_IDS.map((id) => arms[id]?.runtimeIdentity)
    .filter((identity): identity is VllmRuntimeIdentity => Boolean(identity));
  const identityKeys = identities.map((value) => JSON.stringify(metal
    ? {
        backend: value.backend,
        engineVersion: value.engineVersion,
        pluginVersion: value.pluginVersion,
        model: value.model,
        modelRevision: value.modelRevision,
        servedModel: value.servedModel,
        appleChip: value.appleChip,
        systemMemoryBytes: value.systemMemoryBytes,
        platform: value.platform,
        arch: value.arch,
        macosVersion: value.macosVersion,
        maxNumSeqs: value.maxNumSeqs,
        maxModelLen: value.maxModelLen,
        gpuMemoryUtilization: value.gpuMemoryUtilization,
        prefixCaching: value.prefixCaching,
        pagedAttention: value.pagedAttention,
        blockSize: value.blockSize ?? null,
        kvCacheBlocks: value.kvCacheBlocks ?? null,
      }
    : {
        backend: value.backend,
        imageId: value.imageId,
        engineVersion: value.engineVersion,
        model: value.model,
        modelRevision: value.modelRevision,
        servedModel: value.servedModel,
        gpuUuid: value.gpuUuid,
        maxNumSeqs: value.maxNumSeqs,
        maxModelLen: value.maxModelLen,
        gpuMemoryUtilization: value.gpuMemoryUtilization,
        prefixCaching: value.prefixCaching,
      }));
  gates.push(gate(
    "runtimeIdentityStable",
    identities.length === VLLM_ARM_IDS.length && new Set(identityKeys).size === 1,
    identities,
    metal ? "same vLLM/plugin/model/Mac/capacity" : "same image/model/GPU/capacity",
    "only the declared scheduling/admission policy may vary",
  ));
  gates.push(gate(
    "runtimeConfigurationObserved",
    identities.length === VLLM_ARM_IDS.length && identities.every((value) =>
      value.backend === backend &&
      (!metal || (
        typeof value.pluginVersion === "string" && value.pluginVersion.length > 0 &&
        typeof value.appleChip === "string" && value.appleChip.length > 0 &&
        Number(value.systemMemoryBytes) > 0 &&
        value.platform === "darwin" && value.arch === "arm64" &&
        typeof value.macosVersion === "string" && value.macosVersion.length > 0 &&
        value.pagedAttention === true
      )) &&
      (metal || (typeof value.imageId === "string" && value.imageId.length > 0)) &&
      typeof value.engineVersion === "string" && value.engineVersion.length > 0 &&
      typeof value.model === "string" && value.model.length > 0 &&
      /^[0-9a-f]{40,64}$/iu.test(String(value.modelRevision ?? "")) &&
      value.servedModel === "moflux-vllm" &&
      (metal || (typeof value.gpuUuid === "string" && value.gpuUuid.length > 0)) &&
      value.maxNumSeqs === VLLM_MAX_NUM_SEQS &&
      value.maxModelLen === 4_096 &&
      value.gpuMemoryUtilization === expectedGpuMemoryUtilization &&
      (value.blockSize ?? null) === (workload.engine?.blockSize ?? null) &&
      (value.kvCacheBlocks ?? null) === (workload.engine?.kvCacheBlocks ?? null) &&
      value.prefixCaching === false),
    identities,
    metal
      ? "observed vLLM/plugin/model commit/Apple platform and pinned engine arguments"
      : "observed image/version/model commit/GPU and pinned engine arguments",
    "a stable null or silently changed setting is not a controlled runtime",
  ));
  gates.push(metal
    ? gate(
        "applePlatformIdentity",
        VLLM_ARM_IDS.every((id) =>
          arms[id]?.runtimeIdentity?.platform === "darwin" &&
          arms[id]?.runtimeIdentity?.arch === "arm64"),
        Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, {
          platform: arms[id]?.runtimeIdentity?.platform ?? null,
          arch: arms[id]?.runtimeIdentity?.arch ?? null,
        }])),
        "darwin/arm64 for every arm",
        "Metal evidence is invalid unless every arm ran natively on Apple Silicon",
      )
    : gate(
        "gpuDeviceSelection",
        VLLM_ARM_IDS.every((id) => arms[id]?.runtimeIdentity?.gpuSelectionMatches === true),
        Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, arms[id]?.runtimeIdentity?.containerGpuDeviceIds ?? []])),
        "selected host GPU requested by every container",
        "GPU telemetry is invalid if Docker assigned a different device",
      ));
  gates.push(gate(
    "schedulerPolicies",
    VLLM_ARM_IDS.every((id) => arms[id]?.runtimeIdentity?.schedulingPolicy === vllmArm(id).schedulingPolicy),
    Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, arms[id]?.runtimeIdentity?.schedulingPolicy ?? null])),
    Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, vllmArm(id).schedulingPolicy])),
    "FCFS is isolated to its control arm; all other arms use vLLM priority scheduling",
  ));
  gates.push(gate(
    "noEngineOrTransportErrors",
    VLLM_ARM_IDS.every((id) =>
      ["interactive", "batch"].every((cls) =>
        Number(arms[id]?.classes?.[cls]?.serverErrors ?? 0) === 0 &&
        Number(arms[id]?.classes?.[cls]?.requestErrors ?? 0) === 0 &&
        Number(arms[id]?.classes?.[cls]?.tornStreams ?? 0) === 0)),
    Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, {
      serverErrors: ["interactive", "batch"].reduce((sum, cls) => sum + Number(arms[id]?.classes?.[cls]?.serverErrors ?? 0), 0),
      serverErrorCauses: Object.fromEntries(["interactive", "batch"].map((cls) => [
        cls,
        arms[id]?.classes?.[cls]?.serverErrorCauses ?? {},
      ])),
      requestErrors: ["interactive", "batch"].reduce((sum, cls) => sum + Number(arms[id]?.classes?.[cls]?.requestErrors ?? 0), 0),
      tornStreams: ["interactive", "batch"].reduce((sum, cls) => sum + Number(arms[id]?.classes?.[cls]?.tornStreams ?? 0), 0),
    }])),
    0,
    "engine faults and torn streams are not admission-policy outcomes",
  ));
  // The pinned pool, under a name the checks below can close over.
  const engine = workload.engine;
  if (engine?.kvCacheBlocks) {
    const pools = Object.fromEntries(VLLM_ARM_IDS.map((id) => [id, arms[id]?.vllm?.cacheConfig ?? null]));
    gates.push(gate(
      "kvPoolPinned",
      VLLM_ARM_IDS.every((id) =>
        pools[id]?.numGpuBlocks === engine.kvCacheBlocks &&
        pools[id]?.blockSize === engine.blockSize),
      pools,
      `${engine.kvCacheBlocks} blocks of ${engine.blockSize} tokens in every arm`,
      "the scheduler's KV pool must be the pinned one, read from the engine, not assumed from the command line",
    ));
    const kvPeaks = Object.fromEntries(
      ["vllm-fcfs", "vllm-priority"].map((id) => [id, observed(arms[id]?.vllm?.gauges?.kvCacheUsage?.max)]),
    );
    gates.push(gate(
      "kvPressureExercised",
      Object.values(kvPeaks).some((value) =>
        value !== null && value >= VLLM_KV_PRESSURE_THRESHOLDS.minPeakKvCacheUsage),
      kvPeaks,
      `peak KV usage >= ${VLLM_KV_PRESSURE_THRESHOLDS.minPeakKvCacheUsage} in at least one direct arm`,
      "a KV-pressure workload that never filled the pool did not test what it exists to test",
    ));
  }
  if (evidence?.moflux?.recovery) {
    gates.push(gate(
      "nativeUnlentFloor",
      evidence.moflux.recovery.nativeUnlentConcurrentBreaches === 0,
      evidence.moflux.recovery.nativeUnlentConcurrentBreaches,
      0,
      `the ${unlentReserveLabel(policy)} allocation-enforced reserve must never disappear from a usable grant`,
    ));
  }
  const controlPlane = evidence?.moflux?.controlPlane ?? null;
  gates.push(gate(
    "controlPlaneEvidence",
    controlPlane !== null,
    controlPlane === null ? "missing" : "present",
    "present",
    "restoration and unlent-floor claims require controller-side evidence",
  ));
  const requiredUnlentTokens = Object.values(policy.unlentProtectedTokens)
    .reduce((sum, value) => sum + Number(value), 0);
  const requiredUnlentConcurrent = Object.values(policy.unlentProtectedConcurrent)
    .reduce((sum, value) => sum + Number(value), 0);
  gates.push(gate(
    "allocatorUnlentReserve",
    controlPlane?.unlentGauges?.concurrencyStatus === "measured" &&
      Number(controlPlane?.unlentGauges?.totalUnlentConcurrent ?? 0) >= requiredUnlentConcurrent &&
      Number(controlPlane?.unlentGauges?.totalUnlentTokens ?? 0) >= requiredUnlentTokens,
    controlPlane?.unlentGauges ?? null,
    `>=${requiredUnlentConcurrent} concurrent and >=${requiredUnlentTokens} tokens withheld`,
    "the allocator's gauges, not the submitted policy, must confirm the native reserve",
  ));
  gates.push(gate(
    "handoffSafety",
    controlPlane?.handoff?.proofComplete === true &&
      Number(controlPlane?.handoff?.unsafeHandoffs ?? 1) === 0,
    controlPlane?.handoff ?? null,
    "complete bounded event window and zero unsafe handoffs",
    "a grant must not move before required drain acknowledgements",
  ));
  if (evidence?.moflux?.recovery?.restorationRequired === true) {
    gates.push(gate(
      "restorationEpisodeEvidence",
      controlPlane?.latchfloEpisodes?.status === "measured" &&
        Number(controlPlane?.latchfloEpisodes?.episodes ?? 0) > 0,
      controlPlane?.latchfloEpisodes ?? null,
      ">0 measured per-resource episodes",
      "sampled grant recovery must agree with Latchflo's per-resource restoration record",
    ));
  }
  const failed = gates.filter(({ passed }) => !passed);
  return Object.freeze({ valid: failed.length === 0, passed: failed.length === 0, gates, failed });
}
