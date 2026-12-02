#!/usr/bin/env node
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildTrace } from "../load/trace-lib.ts";
import {
  VLLM_ARM_IDS,
  VLLM_METAL_WORKLOAD,
  VLLM_METAL_RUNTIME_PROBE_PREFIX,
  VLLM_NVIDIA_WORKLOAD,
  VLLM_WORKLOAD,
  armOrderIsCounterbalanced,
  armOrderPlan,
  parseMetalRuntimeProbeOutput,
  vllmApiKeyArgument,
  vllmFixedOutputFields,
  vllmWorkloadForBackend,
} from "./vllm-contention-lib.ts";
import {
  VLLM_GPU_MEMORY_UTILIZATION,
  VLLM_METAL_HOST_PRESSURE_LIMITS,
  VLLM_METAL_POLICY,
  VLLM_NVIDIA_POLICY,
  VLLM_POLICY,
  vllmGpuMemoryUtilizationForBackend,
  vllmNominalClassGrant,
  vllmPolicyForBackend,
  vllmPoolDefinition,
  vllmSamplingForBackend,
} from "./vllm-policy-lib.ts";
import { snapshotVllmMetrics, summarizeVllmTelemetry } from "./vllm-telemetry-lib.ts";
import {
  parseNvidiaSmiRow,
  parseProcessTreeSnapshot,
  summarizeGpuTelemetry,
  summarizeProcessTelemetry,
  summarizeHostPressure,
  parseVmStat,
  parseMemorySysctl,
  parsePmsetTherm,
} from "./vllm-host-telemetry-lib.ts";
import { summarizeManagedRecovery } from "./vllm-sweep-proof-lib.ts";
import { checkSeedProofs } from "./verify-vllm-contention-proof.ts";
import { checkWorkloadAndPolicyProfiles } from "./verify-vllm-contention-profiles.ts";
import type { EngineMetrics } from "./verify-vllm-contention-profiles.ts";
import { checkRunnerAndRequestShape } from "./verify-vllm-contention-runner.ts";

import "./verify-vllm-reporting.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

assert.deepEqual(VLLM_ARM_IDS, ["vllm-fcfs", "vllm-priority", "static", "moflux"]);
assert.equal(VLLM_POLICY.physical.maxConcurrent, 4);
assert.equal(VLLM_POLICY.physical.tokenBudget, 65_536);
assert.equal(VLLM_POLICY, VLLM_NVIDIA_POLICY);
assert.ok(VLLM_POLICY.physical.tokenBudget > 4 * 4_096);
assert.equal(VLLM_METAL_POLICY.physical.tokenBudget, 65_536);
assert.equal(VLLM_METAL_POLICY.physical.tokenBudget, VLLM_NVIDIA_POLICY.physical.tokenBudget);
assert.equal(
  VLLM_METAL_POLICY.physical.tokenBudget -
    VLLM_METAL_POLICY.classes.interactive.globalProtectedInFlightTokens -
    VLLM_METAL_POLICY.classes.batch.globalProtectedInFlightTokens,
  0,
);
assert.equal(VLLM_POLICY.classes.interactive.globalProtectedConcurrent, 3);
assert.equal(VLLM_POLICY.classes.batch.globalProtectedConcurrent, 1);
assert.equal(vllmNominalClassGrant().interactive.protectedInFlightTokens, 49_152);
assert.equal(vllmNominalClassGrant(VLLM_METAL_POLICY).interactive.maxInFlightTokens, 65_536);
assert.equal(vllmPolicyForBackend("nvidia"), VLLM_NVIDIA_POLICY);
assert.equal(vllmPolicyForBackend("metal"), VLLM_METAL_POLICY);
assert.throws(() => vllmPolicyForBackend("other"), /unknown vLLM policy backend/u);
assert.equal(VLLM_WORKLOAD, VLLM_NVIDIA_WORKLOAD);
assert.equal(vllmWorkloadForBackend("nvidia"), VLLM_NVIDIA_WORKLOAD);
assert.equal(vllmWorkloadForBackend("metal"), VLLM_METAL_WORKLOAD);
assert.equal(VLLM_NVIDIA_WORKLOAD.batchMaxTokens, 768);
assert.equal(VLLM_METAL_WORKLOAD.interactiveMaxTokens, 16);
assert.equal(VLLM_METAL_WORKLOAD.batchMaxTokens, 32);
assert.equal(VLLM_METAL_WORKLOAD.batchRps, 0.75);
assert.throws(() => vllmWorkloadForBackend("other"), /unknown vLLM workload backend/u);
assert.deepEqual(vllmSamplingForBackend("metal"), {
  vllmIntervalMs: 1_000,
  vllmTimeoutMs: 8_000,
  managedIntervalMs: 1_000,
  managedTimeoutMs: 8_000,
  platformIntervalMs: 5_000,
  platformTimeoutMs: 15_000,
});
assert.throws(() => vllmSamplingForBackend("other"), /unknown vLLM sampling backend/u);
for (const seed of [1, 2, 3, 4, 5]) {
  const trace = buildTrace({ ...VLLM_METAL_WORKLOAD, seed });
  const initialInteractive = trace.entries.filter(
    (entry) => entry.class === "interactive" &&
      entry.arrivalMs < VLLM_METAL_WORKLOAD.batchStartMs,
  ).length;
  const resumedInteractive = trace.entries.filter(
    (entry) => entry.class === "interactive" &&
      entry.arrivalMs >= VLLM_METAL_WORKLOAD.interactiveResumeStartMs,
  ).length;
  const borrowBatch = trace.entries.filter(
    (entry) => entry.class === "batch" &&
      entry.arrivalMs < VLLM_METAL_WORKLOAD.interactiveResumeStartMs,
  ).length;
  assert.ok(initialInteractive >= 4, `seed ${seed} lacks an interactive baseline`);
  assert.ok(resumedInteractive >= 9, `seed ${seed} lacks protected demand return`);
  assert.ok(borrowBatch >= 20, `seed ${seed} lacks a lending window`);
  assert.ok(trace.entries.length <= 100, `seed ${seed} exceeds the bounded Metal envelope`);
}
assert.deepEqual(vllmFixedOutputFields("nvidia", 16), {
  ignore_eos: true,
  min_tokens: 16,
});
assert.deepEqual(vllmFixedOutputFields("metal", 16), { ignore_eos: true });
assert.throws(() => vllmFixedOutputFields("other", 16), /unknown vLLM backend/u);
assert.equal(vllmApiKeyArgument("-dash-prefixed-secret"), "--api-key=-dash-prefixed-secret");
assert.throws(() => vllmApiKeyArgument(""), /non-empty string/u);

const metalRuntimeProbe = parseMetalRuntimeProbeOutput(
  "INFO 09-21 11:47:22 platform.py:91] registered Metal platform\n" +
  `${VLLM_METAL_RUNTIME_PROBE_PREFIX}{"engineVersion":"0.29.0","pluginVersion":"0.29.0","machine":"arm64"}\n`,
);
assert.deepEqual(metalRuntimeProbe, {
  engineVersion: "0.29.0",
  pluginVersion: "0.29.0",
  machine: "arm64",
});
assert.throws(
  () => parseMetalRuntimeProbeOutput('{"engineVersion":"0.29.0"}'),
  /did not emit its marked JSON record/u,
);
assert.throws(
  () => parseMetalRuntimeProbeOutput(`${VLLM_METAL_RUNTIME_PROBE_PREFIX}not-json\n`),
  /invalid marked JSON/u,
);
assert.throws(
  () => parseMetalRuntimeProbeOutput(
    `${VLLM_METAL_RUNTIME_PROBE_PREFIX}{}\n${VLLM_METAL_RUNTIME_PROBE_PREFIX}{}`,
  ),
  /more than one marked JSON record/u,
);

const staticPool = vllmPoolDefinition("vllm-static", 15_000, { lending: false });
const mofluxPool = vllmPoolDefinition("vllm-moflux", 15_000, { lending: true });
const metalPool = vllmPoolDefinition("vllm-metal", 15_000, {
  lending: true,
  policy: VLLM_METAL_POLICY,
});
assert.equal(staticPool.admissionClassDemandPolicy, undefined);
assert.equal(metalPool.globalTokenBudget, 65_536);
assert.equal(metalPool.admissionClassLimits.interactive.globalProtectedInFlightTokens, 49_152);
assert.equal(metalPool.admissionClassLimits.batch.globalProtectedInFlightTokens, 16_384);
assert.equal(metalPool.admissionClassLimits.interactive.globalMaxInFlightTokens, 65_536);
assert.equal(
  staticPool.admissionClassLimits.interactive.globalUnlentProtectedConcurrent,
  undefined,
);
assert.equal(mofluxPool.admissionClassDemandPolicy?.enabled, true);
assert.equal(
  mofluxPool.admissionClassLimits.interactive.globalUnlentProtectedConcurrent,
  1,
);
assert.equal(mofluxPool.admissionClassLimits.batch.globalMaxConcurrent, 4);
assert.equal(mofluxPool.globalTokenBudget, 65_536);
assert.equal(mofluxPool.admissionClassLimits.interactive.globalUnlentProtectedInFlightTokens, 8_192);
assert.equal(mofluxPool.admissionClassLimits.batch.globalUnlentProtectedInFlightTokens, 4_096);
assert.equal(
  mofluxPool.admissionClassDemandPolicy?.restoration?.upstreamCapacity?.releaseMechanism,
  "unlent_floor",
);
assert.throws(() => vllmPoolDefinition("bad", 0, { lending: true }), /positive integer/u);

const order = armOrderPlan([1, 2, 3, 4, 5]);
assert.equal(armOrderIsCounterbalanced(order), true);
for (const arm of VLLM_ARM_IDS) {
  for (let position = 0; position < VLLM_ARM_IDS.length; position += 1) {
    assert.ok(order.some((entry) => entry.order[position] === arm));
  }
}

function metrics({ running, waiting, kv, preemptions, count, sum }: EngineMetrics) {
  const lines = [
    `vllm:num_requests_running{model_name="moflux-vllm"} ${running}`,
    `vllm:num_requests_waiting{model_name="moflux-vllm"} ${waiting}`,
    `vllm:kv_cache_usage_perc{model_name="moflux-vllm"} ${kv}`,
    `vllm:num_preemptions_total{model_name="moflux-vllm"} ${preemptions}`,
  ];
  for (const base of [
    "time_to_first_token_seconds",
    "inter_token_latency_seconds",
    "request_queue_time_seconds",
    "request_prefill_time_seconds",
    "request_decode_time_seconds",
    "request_inference_time_seconds",
    "e2e_request_latency_seconds",
  ]) {
    lines.push(`vllm:${base}_bucket{model_name="moflux-vllm",le="0.1"} ${count - 1}`);
    lines.push(`vllm:${base}_bucket{model_name="moflux-vllm",le="1"} ${count}`);
    lines.push(`vllm:${base}_bucket{model_name="moflux-vllm",le="+Inf"} ${count}`);
    lines.push(`vllm:${base}_sum{model_name="moflux-vllm"} ${sum}`);
    lines.push(`vllm:${base}_count{model_name="moflux-vllm"} ${count}`);
  }
  return `${lines.join("\n")}\n`;
}

const start = snapshotVllmMetrics(metrics({ running: 0, waiting: 0, kv: 0.1, preemptions: 2, count: 5, sum: 1 }));
const end = snapshotVllmMetrics(metrics({ running: 2, waiting: 3, kv: 0.7, preemptions: 5, count: 9, sum: 3 }));
const vllm = summarizeVllmTelemetry({
  start,
  end,
  samples: [
    { atMs: 0, snapshot: start },
    { atMs: 250, snapshot: end },
  ],
});
assert.deepEqual(vllm.missingRequiredMetrics, []);
assert.equal(vllm.gauges.waiting?.max, 3);
assert.equal(vllm.preemptions.delta, 3);
assert.equal(vllm.histograms.ttft?.count, 4);
assert.equal(vllm.histograms.ttft?.mean, 0.5);
assert.equal(vllm.histograms.ttft?.p95, 0.1);
assert.ok(Object.hasOwn(vllm.phases, "contention"));
assert.ok(Object.hasOwn(vllm.recovery, "queueClearanceMs"));

const gpuRow = parseNvidiaSmiRow("GPU-abc, NVIDIA A100-SXM4-40GB, 87, 12000, 40960, 222.5, 68");
assert.equal(gpuRow.uuid, "GPU-abc");
assert.equal(gpuRow.utilizationGpuPct, 87);
const gpu = summarizeGpuTelemetry([
  { atMs: 0, ...gpuRow },
  { atMs: 1000, ...gpuRow, utilizationGpuPct: 99 },
]);
assert.equal(gpu.sampleCount, 2);
assert.equal(gpu.utilizationGpuPct?.max, 99);

const processTree = parseProcessTreeSnapshot(
  "100 1 12.5 102400\n101 100 75.0 204800\n102 101 2.5 51200\n999 1 99.0 999999\n",
  100,
);
assert.equal(processTree.processCount, 3);
assert.equal(processTree.cpuPct, 90);
assert.equal(processTree.rssMiB, 350);
const hostProcess = summarizeProcessTelemetry([
  { atMs: 0, ...processTree },
  { atMs: 1000, ...processTree, cpuPct: 100, rssMiB: 400 },
]);
assert.equal(hostProcess.sampleCount, 2);
assert.equal(hostProcess.rssMiB?.max, 400);

// Host pressure parsers, from real `vm_stat`, `sysctl`, and `pmset -g therm`
// output on the Apple M1 (16 GiB) development host.
const vmStatText = (swapouts: number, free: number, compressor: number) => `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     ${free}.
Pages active:                                 349011.
Pages inactive:                               346811.
Pages speculative:                              1466.
Pages throttled:                                   0.
Pages wired down:                             167690.
Pages purgeable:                                7722.
"Translation faults":                     7248601833.
Pages occupied by compressor:                 ${compressor}.
Decompressions:                           1041148480.
Compressions:                             1197560900.
Pageins:                                   249608879.
Pageouts:                                    3164157.
Swapins:                                    42055680.
Swapouts:                                   ${swapouts}.
`;
const vmStat = parseVmStat(vmStatText(46304874, 3588, 131419));
assert.equal(vmStat.pageSizeBytes, 16_384);
assert.equal(vmStat.freePages, 3588);
assert.equal(vmStat.compressorPages, 131_419);
assert.equal(vmStat.swapouts, 46_304_874);
assert.throws(() => parseVmStat("Pages free: 1."), /page size/u);
const memory = parseMemorySysctl(
  "kern.memorystatus_vm_pressure_level: 2\nvm.swapusage: total = 7168.00M  used = 5674.56M  free = 1493.44M  (encrypted)\n",
);
assert.deepEqual(memory, {
  pressureLevel: 2,
  pressure: "warn",
  swapTotalMiB: 7168,
  swapUsedMiB: 5674.56,
  swapFreeMiB: 1493.44,
});
const quietTherm = parsePmsetTherm(
  "Note: No thermal warning level has been recorded\nNote: No performance warning level has been recorded\nNote: No CPU power status has been recorded\n",
);
assert.deepEqual(quietTherm, { thermalWarning: false, performanceWarning: false, recordedLines: [] });
const hotTherm = parsePmsetTherm(
  "Thermal warning level: 1\nNote: No performance warning level has been recorded\n",
);
assert.equal(hotTherm.thermalWarning, true);
assert.deepEqual(hotTherm.recordedLines, ["Thermal warning level: 1"]);
const hostPressure = summarizeHostPressure([
  { atMs: 0, vm: vmStat, memory: { ...memory, pressure: "normal", pressureLevel: 1 }, therm: quietTherm },
  { atMs: 5_000, vm: parseVmStat(vmStatText(46_304_874 + 6_400, 1_200, 140_000)), memory, therm: hotTherm },
], ["sysctl timed out"]);
assert.equal(hostPressure.sampleCount, 2);
assert.equal(hostPressure.worstPressure, "warn");
assert.deepEqual(hostPressure.pressureSamples, { normal: 1, warn: 1, critical: 0, unknown: 0 });
assert.equal(hostPressure.pagesDuringArm?.swapouts, 6_400);
assert.equal(hostPressure.swapoutMiBDuringArm, 100, "6,400 x 16 KiB pages = 100 MiB swapped out");
assert.equal(hostPressure.freeMiB?.min, 18.8);
assert.equal(hostPressure.thermalWarningSamples, 1);
assert.deepEqual(hostPressure.thermalRecordedLines, ["Thermal warning level: 1"]);
assert.deepEqual(hostPressure.errors, ["sysctl timed out"]);
assert.equal(summarizeHostPressure([], []).worstPressure, null);
const healthyHostPressure = summarizeHostPressure([
  { atMs: 0, vm: vmStat, memory: { ...memory, pressure: "normal", pressureLevel: 1 }, therm: quietTherm },
  { atMs: 5_000, vm: vmStat, memory: { ...memory, pressure: "normal", pressureLevel: 1 }, therm: quietTherm },
], []);
assert.equal(healthyHostPressure.swapoutMiBDuringArm, 0);

assert.deepEqual(VLLM_GPU_MEMORY_UTILIZATION, { nvidia: 0.85, metal: 0.4 });
assert.equal(vllmGpuMemoryUtilizationForBackend("metal"), 0.4);
assert.throws(() => vllmGpuMemoryUtilizationForBackend("other"), /unknown vLLM memory backend/u);
assert.deepEqual(VLLM_METAL_HOST_PRESSURE_LIMITS, { maxSwapoutMiBPerArm: 256, maxCriticalPressureSamples: 0 });

const managedSamples = [
  { offsetMs: 30_000, pool: { maxConcurrent: 4 }, classes: {
    interactive: { limits: { protectedConcurrent: 1 }, inFlight: 0 },
    batch: { limits: { protectedConcurrent: 3 }, inFlight: 3 },
  } },
  { offsetMs: 60_100, pool: { maxConcurrent: 4 }, classes: {
    interactive: { limits: { protectedConcurrent: 1 }, inFlight: 0 },
    batch: { limits: { protectedConcurrent: 3 }, inFlight: 3 },
  } },
  { offsetMs: 62_000, pool: { maxConcurrent: 4 }, classes: {
    interactive: { limits: { protectedConcurrent: 3 }, inFlight: 1 },
    batch: { limits: { protectedConcurrent: 1 }, inFlight: 2 },
  } },
  { offsetMs: 75_000, pool: { maxConcurrent: 4 }, classes: {
    interactive: { limits: { protectedConcurrent: 3 }, inFlight: 2 },
    batch: { limits: { protectedConcurrent: 1 }, inFlight: 1 },
  } },
];
const recovery = summarizeManagedRecovery(managedSamples, VLLM_WORKLOAD, {
  benchmarkMarkedActiveAtMs: 60_000,
  restorationWasNeeded: true,
});
assert.equal(recovery.lendingObserved, true);
assert.equal(recovery.floorRestorationLatencyMs, 2_000);
assert.equal(recovery.occupancyRestorationLatencyMs, 15_000);
assert.equal(recovery.floorWithinSlo, true);
assert.equal(recovery.nativeUnlentConcurrentBreaches, 0);

// The seed proofs, then the workload and policy profiles, then the runner and the request shape it sends.
const proofs = checkSeedProofs({ gpu, hostProcess, healthyHostPressure, recovery });
checkWorkloadAndPolicyProfiles({ metrics, managedSamples, recovery, order, ...proofs });
await checkRunnerAndRequestShape(ROOT);

console.log("PASS  vLLM experiment policy, telemetry, proof, Compose, and request shape");
