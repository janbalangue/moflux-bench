import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { VLLM_METAL_LONG_CONTEXT_WORKLOAD, VLLM_METAL_WORKLOAD, VLLM_WORKLOAD } from "../demo/vllm-contention-lib.ts";
import { VLLM_METAL_POLICY, vllmPolicyForBackend } from "../demo/vllm-policy-lib.ts";
import { gate, vllmSeedProof } from "../demo/vllm-proof-lib.ts";
import type { SavedVllmTelemetry, VllmArmClass, VllmArmResult, VllmRuntimeIdentity } from "../types/vllm.ts";
import { ARM_IDS, seedArms, seedEvidence } from "./vllm-support.ts";

type Arms = Record<string, VllmArmResult>;
type Evidence = ReturnType<typeof seedEvidence>;
type Options = Omit<NonNullable<Parameters<typeof vllmSeedProof>[0]>, "arms" | "evidence">;

const failed = (proof: ReturnType<typeof vllmSeedProof>) => proof.failed.map((entry) => entry.gate);
const gateOf = (proof: ReturnType<typeof vllmSeedProof>, name: string) => proof.gates.find((entry) => entry.gate === name);
const patchArm = (arms: Arms, id: string, change: VllmArmResult) => { arms[id] = { ...arms[id], ...change }; };
const patchVllm = (arms: Arms, id: string, change: SavedVllmTelemetry) => patchArm(arms, id, { vllm: { ...arms[id].vllm, ...change } });
const patchIdentity = (arms: Arms, id: string, change: VllmRuntimeIdentity) => patchArm(arms, id, { runtimeIdentity: { ...arms[id].runtimeIdentity, ...change } });
const patchClass = (arms: Arms, id: string, name: "interactive" | "batch", change: VllmArmClass) =>
  patchArm(arms, id, { classes: { ...arms[id].classes, [name]: { ...arms[id].classes?.[name], ...change } } });

/** The gates a valid CUDA seed fails once `change` has been made to it. */
function cuda(change: (arms: Arms, evidence: Evidence) => void = () => {}, options: Options = {}) {
  const arms = seedArms("nvidia", VLLM_WORKLOAD);
  const evidence = seedEvidence();
  change(arms, evidence);
  return vllmSeedProof({ arms, evidence, ...options });
}
/** The same for a Metal seed, on the balanced workload unless another is given. */
function metal(change: (arms: Arms, evidence: Evidence) => void = () => {}, workload = VLLM_METAL_WORKLOAD, options: Options = {}) {
  const arms = seedArms("metal", workload);
  const evidence = seedEvidence();
  change(arms, evidence);
  return vllmSeedProof({ arms, evidence, backend: "metal", workload, policy: VLLM_METAL_POLICY, ...options });
}

const CUDA_GATES = ["allArmsPresent", "identicalTrace", "generatorHeadroom", "vllmMetricsComplete", "successfulInferenceObserved", "vllmRequestMetricsActive",
  "gpuTelemetryPresent", "telemetryIntegrity", "managedSamplerIntegrity", "concurrencyAdmissionExercised", "managedGrantContinuity", "contentionExercised",
  "interactiveSloSignal", "runtimeIdentityStable", "runtimeConfigurationObserved", "gpuDeviceSelection", "schedulerPolicies", "noEngineOrTransportErrors",
  "nativeUnlentFloor", "controlPlaneEvidence", "allocatorUnlentReserve", "handoffSafety", "restorationEpisodeEvidence"];

describe("a gate", () => {
  test("records what was observed against what was needed, and passes only on a true", () => {
    const passed = gate("queueSeen", true, 3, ">=1", "a queue must form");
    assert.deepEqual(passed, { gate: "queueSeen", passed: true, observed: 3, threshold: ">=1", reason: "a queue must form" });
    assert.ok(Object.isFrozen(passed));
    assert.equal(gate("queueSeen", false, 0, ">=1", "a queue must form").passed, false);
  });
});

describe("vllmSeedProof on a CUDA seed", () => {
  test("a seed whose four arms ran the same trace on the same engine, completely sampled, is valid", () => {
    const proof = cuda();
    assert.deepEqual([proof.valid, proof.passed, proof.failed], [true, true, []]);
    assert.deepEqual(proof.gates.map((entry) => entry.gate), CUDA_GATES);
    assert.ok(proof.gates.every((entry) => entry.passed === true && Object.isFrozen(entry)) && Object.isFrozen(proof));
    assert.deepEqual(proof.gates[0], { gate: "allArmsPresent", passed: true, observed: ARM_IDS, threshold: ARM_IDS, reason: "all four arms must complete" });
    // Every success has to carry exactly the workload's fixed completion length, with prompt usage reported.
    assert.deepEqual(gateOf(proof, "successfulInferenceObserved")?.observed, Object.fromEntries(ARM_IDS.map((id) =>
      [id, { successes: 2, completionTokens: 896, expectedCompletionTokens: 896, promptTokens: 64, promptTokenReports: 2 }])));
    const none = { ranges: [], snapshots: [] };
    assert.deepEqual(gateOf(proof, "concurrencyAdmissionExercised"), {
      gate: "concurrencyAdmissionExercised", passed: true, threshold: "concurrencyLimited>0 and budgetLimited=0",
      observed: { concurrencyLimited: 6, budgetLimited: 0, budgetRejectionEvidence: { static: { interactive: none, batch: none }, moflux: { interactive: none, batch: none } } },
      reason: "the 3/1 concurrency treatment must bind without turning into a token-budget experiment",
    });
    assert.equal(gateOf(proof, "allocatorUnlentReserve")?.threshold, ">=1 concurrent and >=12288 tokens withheld");
    assert.equal(gateOf(proof, "nativeUnlentFloor")?.reason, "the one-slot allocation-enforced reserve must never disappear from a usable grant");
    assert.deepEqual(gateOf(proof, "schedulerPolicies")?.threshold, { "vllm-fcfs": "fcfs", "vllm-priority": "priority", static: "priority", moflux: "priority" });
  });

  test("the arms have to share one trace, an unsaturated generator and complete engine metrics", () => {
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "moflux", { trace: { hash: "another" } }))), ["identicalTrace"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "static", { trace: null }))), ["identicalTrace"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "vllm-fcfs", { generatorSaturated: 2 }))), ["generatorHeadroom"]);
    assert.deepEqual(failed(cuda((arms) => patchVllm(arms, "static", { missingRequiredMetrics: ["queue"] }))), ["vllmMetricsComplete"]);
    assert.deepEqual(failed(cuda((arms) => patchVllm(arms, "static", { sampleCount: 0 }))), ["vllmMetricsComplete"]);
    assert.deepEqual(failed(cuda((arms) => patchVllm(arms, "vllm-priority", { histograms: { ttft: { count: 2 }, e2e: { count: 0 } } }))), ["vllmRequestMetricsActive"]);
    // An arm that never reported its metrics is missing all of the required ones.
    const unsampled = cuda((arms) => patchArm(arms, "moflux", { vllm: null }));
    assert.deepEqual(failed(unsampled), ["vllmMetricsComplete", "vllmRequestMetricsActive", "telemetryIntegrity"]);
    assert.equal(Array.isArray(gateOf(unsampled, "vllmMetricsComplete")?.observed), false);
  });

  test("a success counts only with its generated tokens and its prompt usage", () => {
    assert.deepEqual(failed(cuda((arms) => patchClass(arms, "moflux", "batch", { completionTokens: 769 }))), ["successfulInferenceObserved"]);
    assert.deepEqual(failed(cuda((arms) => patchClass(arms, "static", "interactive", { promptTokenReports: 0 }))), ["successfulInferenceObserved"]);
    assert.deepEqual(failed(cuda((arms) => { patchClass(arms, "static", "interactive", { promptTokens: 0 }); patchClass(arms, "static", "batch", { promptTokens: 0 }); })),
      ["successfulInferenceObserved"]);
    // An arm with no class results completed nothing. The other direct arm still gives the SLO signal.
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "vllm-fcfs", { classes: null }))), ["successfulInferenceObserved"]);
  });

  test("the GPU and both samplers have to have been read without a gap", () => {
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "static", { gpu: { sampleCount: 0, errors: [] } }))), ["gpuTelemetryPresent"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "static", { gpu: { sampleCount: 2, errors: ["nvidia-smi timed out"] } }))), ["telemetryIntegrity"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "static", { gpu: null }))), ["gpuTelemetryPresent", "telemetryIntegrity"]);
    assert.deepEqual(failed(cuda((arms) => patchVllm(arms, "vllm-fcfs", { scrapeErrors: ["scrape 3 failed"] }))), ["telemetryIntegrity"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "static", { managedSampleErrors: ["stats timed out"] }))), ["managedSamplerIntegrity"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "moflux", { managedSampleCount: 0 }))), ["managedSamplerIntegrity"]);
  });

  test("the treatment has to bind on concurrency, with a live grant, while a direct arm queues", () => {
    const tokenBound = cuda((arms) => {
      patchArm(arms, "moflux", { bindingConstraint: { interactive: { budgetLimited: 1, concurrencyLimited: 1 }, batch: { budgetLimited: 0, concurrencyLimited: 2 } } });
      patchClass(arms, "moflux", "interactive", {
        rejectionDetails: [{ reason: "budget_limit" }, { reason: "budget_limit", grantUnavailable: true }, { reason: "concurrency_limit" }, null],
        budgetRejectionSnapshots: [{ requestId: "r-1" }],
      });
    });
    assert.deepEqual(failed(tokenBound), ["concurrencyAdmissionExercised"]);
    assert.deepEqual(gateOf(tokenBound, "concurrencyAdmissionExercised")?.observed, { concurrencyLimited: 6, budgetLimited: 1, budgetRejectionEvidence: {
      static: { interactive: { ranges: [], snapshots: [] }, batch: { ranges: [], snapshots: [] } },
      moflux: { interactive: { ranges: [{ reason: "budget_limit" }], snapshots: [{ requestId: "r-1" }] }, batch: { ranges: [], snapshots: [] } },
    } });
    const unbound = { interactive: { budgetLimited: 0, concurrencyLimited: 0 }, batch: { budgetLimited: 0, concurrencyLimited: 0 } };
    assert.deepEqual(failed(cuda((arms) => { patchArm(arms, "static", { bindingConstraint: unbound }); patchArm(arms, "moflux", { bindingConstraint: null }); })),
      ["concurrencyAdmissionExercised"]);
    const gap = cuda((arms) => patchClass(arms, "moflux", "batch", { grantUnavailableRejections: 2, grantUnavailableSnapshots: [{ requestId: "r-9" }] }));
    assert.deepEqual(failed(gap), ["managedGrantContinuity"]);
    assert.deepEqual(gateOf(gap, "managedGrantContinuity")?.observed, { grantUnavailable: 2, byArm: {
      static: { interactive: { count: 0, snapshots: [] }, batch: { count: 0, snapshots: [] } },
      moflux: { interactive: { count: 0, snapshots: [] }, batch: { count: 2, snapshots: [{ requestId: "r-9" }] } },
    } });
    const idle = (arms: Arms) => ["vllm-fcfs", "vllm-priority"].forEach((id) => patchVllm(arms, id, { gauges: { waiting: { max: 0 } } }));
    assert.deepEqual(failed(cuda(idle)), ["contentionExercised"]);
    assert.deepEqual(failed(cuda((arms) => ["vllm-fcfs", "vllm-priority"].forEach((id) =>
      patchClass(arms, id, "interactive", { windows: { contention: { sloGoodputRps: 0 }, borrow: { goodputRps: 0 } } })))), ["interactiveSloSignal"]);
  });

  test("only the scheduling policy may differ between the arms' engines, and each setting has to be the pinned one", () => {
    assert.deepEqual(failed(cuda((arms) => patchIdentity(arms, "moflux", { engineVersion: "0.18.1" }))), ["runtimeIdentityStable"]);
    assert.deepEqual(failed(cuda((arms) => patchArm(arms, "moflux", { runtimeIdentity: null }))),
      ["runtimeIdentityStable", "runtimeConfigurationObserved", "gpuDeviceSelection", "schedulerPolicies"]);
    const all = (change: VllmRuntimeIdentity) => (arms: Arms) => ARM_IDS.forEach((id) => patchIdentity(arms, id, change));
    for (const change of [{ modelRevision: "main" }, { servedModel: "other" }, { maxNumSeqs: 8 }, { maxModelLen: 8192 }, { prefixCaching: true }, { imageId: "" },
      { gpuUuid: null }, { engineVersion: "" }, { model: 5 }, { backend: "metal" }, { gpuMemoryUtilization: 0.9 }, { blockSize: 16 }]) {
      assert.deepEqual(failed(cuda(all(change))), ["runtimeConfigurationObserved"], JSON.stringify(change));
    }
    // The memory setting is compared with the one the run was started with, when the run says.
    assert.deepEqual(failed(cuda(all({ gpuMemoryUtilization: 0.9 }), { gpuMemoryUtilization: 0.9 })), []);
    assert.deepEqual(failed(cuda((arms) => patchIdentity(arms, "static", { gpuSelectionMatches: false }))), ["gpuDeviceSelection"]);
    assert.deepEqual(failed(cuda((arms) => patchIdentity(arms, "vllm-fcfs", { schedulingPolicy: "priority" }))), ["schedulerPolicies"]);
  });

  test("an engine fault or a torn stream is not an outcome of the admission policy", () => {
    for (const change of [{ serverErrors: 1 }, { requestErrors: 2 }, { tornStreams: 1 }]) {
      assert.deepEqual(failed(cuda((arms) => patchClass(arms, "static", "batch", change))), ["noEngineOrTransportErrors"]);
    }
    const faulty = cuda((arms) => patchClass(arms, "static", "batch", { serverErrors: 3, serverErrorCauses: { oom: 3 } }));
    assert.deepEqual(gateOf(faulty, "noEngineOrTransportErrors")?.observed, {
      ...Object.fromEntries(ARM_IDS.map((id) => [id, { serverErrors: 0, serverErrorCauses: { interactive: {}, batch: {} }, requestErrors: 0, tornStreams: 0 }])),
      static: { serverErrors: 3, serverErrorCauses: { interactive: {}, batch: { oom: 3 } }, requestErrors: 0, tornStreams: 0 },
    });
  });

  test("the controller's own record has to agree with what was sampled", () => {
    assert.deepEqual(failed(cuda((_arms, evidence) => { evidence.moflux.recovery = { ...evidence.moflux.recovery, nativeUnlentConcurrentBreaches: 1 }; })), ["nativeUnlentFloor"]);
    assert.deepEqual(failed(cuda((_arms, evidence) => { evidence.moflux.controlPlane = null; })),
      ["controlPlaneEvidence", "allocatorUnlentReserve", "handoffSafety", "restorationEpisodeEvidence"]);
    const controlPlane = (change: NonNullable<Evidence["moflux"]["controlPlane"]>) => (_arms: Arms, evidence: Evidence) => {
      evidence.moflux.controlPlane = { ...evidence.moflux.controlPlane, ...change };
    };
    assert.deepEqual(failed(cuda(controlPlane({ unlentGauges: { concurrencyStatus: "measured", totalUnlentConcurrent: 1, totalUnlentTokens: 12_287 } }))), ["allocatorUnlentReserve"]);
    assert.deepEqual(failed(cuda(controlPlane({ unlentGauges: { concurrencyStatus: "not-instrumented", totalUnlentConcurrent: 1, totalUnlentTokens: 12_288 } }))), ["allocatorUnlentReserve"]);
    assert.deepEqual(failed(cuda(controlPlane({ handoff: { proofComplete: true, unsafeHandoffs: 1 } }))), ["handoffSafety"]);
    assert.deepEqual(failed(cuda(controlPlane({ handoff: { proofComplete: false, unsafeHandoffs: 0 } }))), ["handoffSafety"]);
    assert.deepEqual(failed(cuda(controlPlane({ latchfloEpisodes: { status: "measured", episodes: 0 } }))), ["restorationEpisodeEvidence"]);
    assert.deepEqual(failed(cuda(controlPlane({ latchfloEpisodes: { status: "not-instrumented", episodes: 2 } }))), ["restorationEpisodeEvidence"]);
  });

  test("the two gates about the sampled recovery are asked only when there is one, and when a restoration was needed", () => {
    const notNeeded = cuda((_arms, evidence) => { evidence.moflux.recovery = { ...evidence.moflux.recovery, restorationRequired: false }; evidence.moflux.controlPlane = { ...evidence.moflux.controlPlane, latchfloEpisodes: null }; });
    assert.deepEqual([notNeeded.valid, notNeeded.gates.map((entry) => entry.gate)], [true, CUDA_GATES.slice(0, -1)]);
    const unsampled = cuda((_arms, evidence) => { evidence.moflux.recovery = null; });
    assert.deepEqual([unsampled.valid, unsampled.gates.length, unsampled.gates.some((entry) => entry.gate === "nativeUnlentFloor")], [true, 21, false]);
  });

  test("a reserve of two slots, or a boundary of eight, is what the gates then ask for and name", () => {
    const twoSlots = cuda(() => {}, { policy: vllmPolicyForBackend("nvidia", "unlent-concurrency-2") });
    assert.deepEqual(failed(twoSlots), ["allocatorUnlentReserve"]);
    assert.equal(gateOf(twoSlots, "allocatorUnlentReserve")?.threshold, ">=2 concurrent and >=12288 tokens withheld");
    assert.equal(gateOf(twoSlots, "nativeUnlentFloor")?.reason, "the two-slot allocation-enforced reserve must never disappear from a usable grant");
    const boundary = cuda((_arms, evidence) => { evidence.moflux.controlPlane = { ...evidence.moflux.controlPlane, unlentGauges: { concurrencyStatus: "measured", totalUnlentConcurrent: 2, totalUnlentTokens: 12_288 } }; },
      { policy: vllmPolicyForBackend("nvidia", "admission-8-unlent-2") });
    assert.deepEqual(failed(boundary), []);
    assert.equal(gateOf(boundary, "concurrencyAdmissionExercised")?.reason, "the 6/2 concurrency treatment must bind without turning into a token-budget experiment");
    assert.ok(gateOf(boundary, "managedGrantContinuity")?.reason.endsWith("not the 6/2 treatment"));
  });

  test("a seed with an arm missing, or with no arms at all, fails without throwing, and an unknown backend is refused", () => {
    const { moflux: _dropped, ...three } = seedArms("nvidia", VLLM_WORKLOAD);
    assert.deepEqual(failed(vllmSeedProof({ arms: three, evidence: seedEvidence() })), ["allArmsPresent", "identicalTrace", "generatorHeadroom", "vllmMetricsComplete",
      "successfulInferenceObserved", "vllmRequestMetricsActive", "gpuTelemetryPresent", "telemetryIntegrity", "managedSamplerIntegrity", "runtimeIdentityStable",
      "runtimeConfigurationObserved", "gpuDeviceSelection", "schedulerPolicies"]);
    const empty = vllmSeedProof();
    assert.deepEqual([empty.valid, empty.passed, empty.gates.length, empty.failed.length], [false, false, 21, 19]);
    // Only the two gates that count failures pass, because nothing ran to fail.
    assert.deepEqual(empty.gates.filter((entry) => entry.passed).map((entry) => entry.gate), ["managedGrantContinuity", "noEngineOrTransportErrors"]);
    assert.throws(() => vllmSeedProof({ backend: "cpu" }), { message: 'unknown vLLM proof backend "cpu"' });
  });
});

describe("vllmSeedProof on a Metal seed", () => {
  const METAL_GATES = CUDA_GATES.map((name) => (name === "gpuTelemetryPresent" ? "hostProcessTelemetryPresent" : name === "gpuDeviceSelection" ? "applePlatformIdentity" : name));
  METAL_GATES.splice(METAL_GATES.indexOf("telemetryIntegrity") + 1, 0, "hostMemoryHeadroom");

  test("the process tree and the host's memory headroom stand in for the GPU", () => {
    const proof = metal();
    assert.deepEqual([proof.valid, proof.gates.map((entry) => entry.gate)], [true, METAL_GATES]);
    assert.deepEqual(gateOf(proof, "hostMemoryHeadroom"), {
      gate: "hostMemoryHeadroom", passed: true,
      observed: Object.fromEntries(ARM_IDS.map((id) => [id, { samples: 5, errors: [], worstPressure: "normal", criticalSamples: 0, swapoutMiB: 0, minFreeMiB: 512 }])),
      threshold: "per arm: pressure samples present and error-free, critical <= 0, swap-out <= 256 MiB",
      reason: "a swapping host degrades Docker networking, control-plane requests, and engine latency together; that is host contention, not an arm effect",
    });
    assert.equal(gateOf(proof, "runtimeIdentityStable")?.threshold, "same vLLM/plugin/model/Mac/capacity");
  });

  test("a host that swapped, hit critical pressure or was not sampled is not valid evidence", () => {
    const pressure = seedArms("metal", VLLM_METAL_WORKLOAD).moflux.hostPressure;
    const withPressure = (change: VllmArmResult["hostPressure"]) => failed(metal((arms) => patchArm(arms, "moflux", { hostPressure: change === null ? null : { ...pressure, ...change } })));
    assert.deepEqual(withPressure({ swapoutMiBDuringArm: 257 }), ["hostMemoryHeadroom"]);
    assert.deepEqual(withPressure({ swapoutMiBDuringArm: 256 }), []);
    assert.deepEqual(withPressure({ pressureSamples: { critical: 1 } }), ["hostMemoryHeadroom"]);
    assert.deepEqual(withPressure({ errors: ["vm_stat failed"] }), ["hostMemoryHeadroom"]);
    assert.deepEqual(withPressure({ sampleCount: 0 }), ["hostMemoryHeadroom"]);
    assert.deepEqual(withPressure({ swapoutMiBDuringArm: null }), ["hostMemoryHeadroom"]);
    assert.deepEqual(withPressure(null), ["hostMemoryHeadroom"]);
    assert.deepEqual(failed(metal((arms) => patchArm(arms, "static", { hostProcess: { sampleCount: 0, errors: [] } }))), ["hostProcessTelemetryPresent"]);
    assert.deepEqual(failed(metal((arms) => patchArm(arms, "static", { hostProcess: { sampleCount: 3, errors: ["ps failed"] } }))), ["telemetryIntegrity"]);
  });

  test("every arm has to have run natively on Apple Silicon, with the plugin and the platform observed", () => {
    const all = (change: VllmRuntimeIdentity) => (arms: Arms) => ARM_IDS.forEach((id) => patchIdentity(arms, id, change));
    assert.deepEqual(failed(metal(all({ arch: "x86_64" }))), ["runtimeConfigurationObserved", "applePlatformIdentity"]);
    assert.deepEqual(failed(metal(all({ platform: "linux" }))), ["runtimeConfigurationObserved", "applePlatformIdentity"]);
    for (const change of [{ pagedAttention: false }, { pluginVersion: "" }, { appleChip: null }, { systemMemoryBytes: 0 }, { macosVersion: "" }, { gpuMemoryUtilization: 0.85 }]) {
      assert.deepEqual(failed(metal(all(change))), ["runtimeConfigurationObserved"], JSON.stringify(change));
    }
    assert.deepEqual(failed(metal((arms) => patchIdentity(arms, "moflux", { macosVersion: "15.7" }))), ["runtimeIdentityStable"]);
  });

  test("a workload that pins the KV pool adds two gates: the pool the engine built, and a direct arm that filled it", () => {
    const proof = metal(() => {}, VLLM_METAL_LONG_CONTEXT_WORKLOAD);
    const names = proof.gates.map((entry) => entry.gate);
    assert.deepEqual([proof.valid, names.length, names.slice(names.indexOf("noEngineOrTransportErrors") + 1, names.indexOf("nativeUnlentFloor"))],
      [true, 26, ["kvPoolPinned", "kvPressureExercised"]]);
    assert.equal(gateOf(proof, "kvPoolPinned")?.threshold, "320 blocks of 16 tokens in every arm");
    assert.deepEqual(gateOf(proof, "kvPressureExercised")?.observed, { "vllm-fcfs": 0.97, "vllm-priority": 0.97 });
    assert.deepEqual(failed(metal((arms) => patchVllm(arms, "static", { cacheConfig: { numGpuBlocks: 300, blockSize: 16 } }), VLLM_METAL_LONG_CONTEXT_WORKLOAD)), ["kvPoolPinned"]);
    assert.deepEqual(failed(metal((arms) => patchVllm(arms, "static", { cacheConfig: null }), VLLM_METAL_LONG_CONTEXT_WORKLOAD)), ["kvPoolPinned"]);
    const halfFull = (arms: Arms) => ["vllm-fcfs", "vllm-priority"].forEach((id) => patchVllm(arms, id, { gauges: { waiting: { max: 3 }, kvCacheUsage: { max: 0.89 } } }));
    assert.deepEqual(failed(metal(halfFull, VLLM_METAL_LONG_CONTEXT_WORKLOAD)), ["kvPressureExercised"]);
    // A seed recorded on the balanced workload is not a seed of the long-context one.
    const balanced = vllmSeedProof({ arms: seedArms("metal", VLLM_METAL_WORKLOAD), evidence: seedEvidence(), backend: "metal", workload: VLLM_METAL_LONG_CONTEXT_WORKLOAD, policy: VLLM_METAL_POLICY });
    assert.deepEqual(failed(balanced), ["successfulInferenceObserved", "runtimeConfigurationObserved", "kvPoolPinned"]);
  });
});
