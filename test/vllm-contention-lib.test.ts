import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  VLLM_ARMS,
  VLLM_ARM_IDS,
  VLLM_ENDPOINT,
  VLLM_EVIDENCE_LIMITS,
  VLLM_HYPOTHESIS_THRESHOLDS,
  VLLM_IDENTITY_PORT,
  VLLM_LATCHFLO_PORT,
  VLLM_MAX_NUM_SEQS,
  VLLM_METAL_EVIDENCE_LIMITS,
  VLLM_METAL_LONG_CONTEXT_SWEEP_NAME,
  VLLM_METAL_LONG_CONTEXT_WORKLOAD,
  VLLM_METAL_RUNTIME_PROBE_PREFIX,
  VLLM_METAL_SWEEP_NAME,
  VLLM_METAL_WORKLOAD,
  VLLM_NVIDIA_WORKLOAD,
  VLLM_PORT,
  VLLM_PUBLICATION_SEED_COUNT,
  VLLM_SWEEP_NAME,
  VLLM_WARMUP_REQUESTS_PER_CLASS,
  VLLM_WORKLOAD,
  VLLM_WORKLOAD_PROFILES,
  armOrderForSeedIndex,
  armOrderIsCounterbalanced,
  armOrderPlan,
  parseMetalRuntimeProbeOutput,
  vllmApiKeyArgument,
  vllmArm,
  vllmFixedOutputFields,
  vllmWorkloadByProfile,
  vllmWorkloadForBackend,
} from "../demo/vllm-contention-lib.ts";

describe("the experiment's names and arms", () => {
  test("the sweeps, ports and counts are the published ones", () => {
    assert.deepEqual([VLLM_SWEEP_NAME, VLLM_METAL_SWEEP_NAME, VLLM_METAL_LONG_CONTEXT_SWEEP_NAME],
      ["vllm-contention", "vllm-metal-contention", "vllm-metal-long-context"]);
    assert.deepEqual([VLLM_ENDPOINT, VLLM_PORT, VLLM_LATCHFLO_PORT, VLLM_IDENTITY_PORT], ["/v1/chat/completions", 18000, 18086, 9012]);
    assert.deepEqual([VLLM_MAX_NUM_SEQS, VLLM_PUBLICATION_SEED_COUNT, VLLM_WARMUP_REQUESTS_PER_CLASS], [4, 5, 5]);
    assert.equal(VLLM_METAL_RUNTIME_PROBE_PREFIX, "MOFLUX_VLLM_METAL_RUNTIME_JSON=");
  });

  test("there are two direct arms and two managed ones, and only MoFlux lends", () => {
    assert.deepEqual(VLLM_ARMS, [
      { id: "vllm-fcfs", managed: false, lending: false, pool: null, port: 18000, schedulingPolicy: "fcfs", requestPriorities: false,
        summary: "direct vLLM with its default first-come-first-served scheduler" },
      { id: "vllm-priority", managed: false, lending: false, pool: null, port: 18000, schedulingPolicy: "priority", requestPriorities: true,
        summary: "direct vLLM priority scheduling; interactive=0 and batch=10" },
      { id: "static", managed: true, lending: false, pool: "vllm-static", port: 18125, schedulingPolicy: "priority", requestPriorities: true,
        summary: "fixed 3/1 protected admission partition in front of vLLM priority scheduling" },
      { id: "moflux", managed: true, lending: true, pool: "vllm-moflux", port: 18126, schedulingPolicy: "priority", requestPriorities: true,
        summary: "the same 3/1 partition, with two idle interactive slots lendable and restored" },
    ]);
    assert.deepEqual(VLLM_ARM_IDS, ["vllm-fcfs", "vllm-priority", "static", "moflux"]);
    assert.ok(Object.isFrozen(VLLM_ARMS) && VLLM_ARMS.every((arm) => Object.isFrozen(arm)) && Object.isFrozen(VLLM_ARM_IDS));
  });

  test("an arm is found by its id, and an unknown id is refused", () => {
    assert.equal(vllmArm("moflux"), VLLM_ARMS[3]);
    assert.equal(vllmArm("vllm-fcfs").schedulingPolicy, "fcfs");
    assert.throws(() => vllmArm("redis"), { message: 'unknown vLLM contention arm "redis"' });
    assert.throws(() => vllmArm(""), { message: 'unknown vLLM contention arm ""' });
  });
});

describe("what a request and the engine's command line carry", () => {
  test("a fixed-length generation ignores the end token, and CUDA also sets the minimum", () => {
    assert.deepEqual(vllmFixedOutputFields("nvidia", 128), { ignore_eos: true, min_tokens: 128 });
    assert.deepEqual(vllmFixedOutputFields("metal", 16), { ignore_eos: true });
    assert.ok(Object.isFrozen(vllmFixedOutputFields("metal", 16)));
    assert.throws(() => vllmFixedOutputFields("cpu", 16), { message: 'unknown vLLM backend "cpu"' });
    for (const tokens of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => vllmFixedOutputFields("nvidia", tokens), { message: "fixed-output maxTokens must be a positive integer" });
    }
  });

  test("an API key is bound to its option in one token, so a key that starts with a dash stays a value", () => {
    assert.equal(vllmApiKeyArgument("abc"), "--api-key=abc");
    assert.equal(vllmApiKeyArgument("-starts-with-dash"), "--api-key=-starts-with-dash");
    for (const key of ["", null, undefined, 5]) assert.throws(() => vllmApiKeyArgument(key), { message: "vLLM API key must be a non-empty string" });
  });

  test("the runtime probe's record is the one marked line of its output", () => {
    const P = VLLM_METAL_RUNTIME_PROBE_PREFIX;
    const record = parseMetalRuntimeProbeOutput(`INFO importing vllm\n${P}{"engineVersion":"0.29.0","appleChip":"Apple M1"}\r\nINFO done`);
    assert.deepEqual(record, { engineVersion: "0.29.0", appleChip: "Apple M1" });
    assert.ok(Object.isFrozen(record));
    assert.deepEqual(parseMetalRuntimeProbeOutput(`x ${P}  {"a":{"b":[1]}}  `), { a: { b: [1] } });
    for (const output of ["no marker here", "", null, undefined]) {
      assert.throws(() => parseMetalRuntimeProbeOutput(output), { message: "native vLLM runtime probe did not emit its marked JSON record" });
    }
    assert.throws(() => parseMetalRuntimeProbeOutput(`${P}{"a":1}\n${P}{"a":2}`), { message: "native vLLM runtime probe emitted more than one marked JSON record" });
    for (const value of ["[1,2]", "null", '"text"', "7"]) {
      assert.throws(() => parseMetalRuntimeProbeOutput(`${P}${value}`), { message: "native vLLM runtime probe emitted invalid marked JSON: record must be a JSON object" });
    }
    assert.throws(() => parseMetalRuntimeProbeOutput(`${P}{broken`), /^Error: native vLLM runtime probe emitted invalid marked JSON: \S/);
  });
});

describe("workloads", () => {
  const metal = {
    profile: "metal-balanced-v1", durationMs: 105_000, interactiveRps: 0.25, interactiveStartMs: 0, interactiveDurationMs: 25_000,
    interactiveInputChars: 400, interactiveMaxTokens: 16, batchStartMs: 25_000, batchDurationMs: 60_000, batchRps: 0.75, batchInputChars: 800,
    batchMaxTokens: 32, interactiveResumeStartMs: 60_000, interactiveResumeDurationMs: 25_000, interactiveResumeRps: 0.5, maxAttempts: 1,
    backoffBaseMs: 500, sizeDistribution: "uniform", interactiveSizeSigma: 0, batchSizeSigma: 0, inFlightCeiling: 256, windowMs: 105_000,
    temperature: 0, drainIdleMs: 90_000, drainMaxMs: 180_000, interactivePriority: 0, batchPriority: 10, forceOutputLength: true,
  };

  test("each registered workload is the published trace", () => {
    assert.deepEqual(VLLM_METAL_WORKLOAD, metal);
    assert.deepEqual(VLLM_NVIDIA_WORKLOAD, {
      ...metal, profile: "nvidia-decode-heavy-v1", interactiveRps: 1, interactiveMaxTokens: 128, batchRps: 6, batchInputChars: 1_600, batchMaxTokens: 768,
      interactiveResumeRps: 4, inFlightCeiling: 3_000,
    });
    // The long-context workload differs from the balanced one in its batch class and its pinned KV pool only.
    assert.deepEqual(VLLM_METAL_LONG_CONTEXT_WORKLOAD, {
      ...metal, profile: "metal-long-context-v1", batchRps: 0.15, batchInputChars: 7_100, batchMaxTokens: 64, engine: { blockSize: 16, kvCacheBlocks: 320 },
    });
    assert.equal(VLLM_WORKLOAD, VLLM_NVIDIA_WORKLOAD);
    for (const workload of [VLLM_NVIDIA_WORKLOAD, VLLM_METAL_WORKLOAD, VLLM_METAL_LONG_CONTEXT_WORKLOAD]) assert.ok(Object.isFrozen(workload));
    assert.ok(Object.isFrozen(VLLM_METAL_LONG_CONTEXT_WORKLOAD.engine));
  });

  test("a backend has a default workload, and a named one must belong to the backend asked for", () => {
    assert.deepEqual(Object.keys(VLLM_WORKLOAD_PROFILES), ["nvidia-decode-heavy-v1", "metal-balanced-v1", "metal-long-context-v1"]);
    assert.deepEqual(Object.values(VLLM_WORKLOAD_PROFILES).map((entry) => entry?.backend), ["nvidia", "metal", "metal"]);
    assert.equal(vllmWorkloadForBackend("nvidia"), VLLM_NVIDIA_WORKLOAD);
    assert.equal(vllmWorkloadForBackend("metal"), VLLM_METAL_WORKLOAD);
    assert.throws(() => vllmWorkloadForBackend("cpu"), { message: 'unknown vLLM workload backend "cpu"' });
    assert.equal(vllmWorkloadByProfile("metal-long-context-v1", "metal"), VLLM_METAL_LONG_CONTEXT_WORKLOAD);
    assert.equal(vllmWorkloadByProfile("nvidia-decode-heavy-v1", "nvidia"), VLLM_NVIDIA_WORKLOAD);
    assert.throws(() => vllmWorkloadByProfile("metal-long-context-v1", "nvidia"), { message: "workload metal-long-context-v1 runs on --backend=metal, not nvidia" });
    assert.throws(() => vllmWorkloadByProfile("heavy", "metal"),
      { message: '--workload must be one of nvidia-decode-heavy-v1, metal-balanced-v1, metal-long-context-v1, got "heavy"' });
  });
});

describe("thresholds and what the evidence does not show", () => {
  test("the hypotheses are judged by the preregistered thresholds", () => {
    assert.deepEqual(VLLM_HYPOTHESIS_THRESHOLDS, {
      interactiveSloTtftMaxMs: 5_000, interactiveSloLatencyMaxMs: 30_000, priorityGoodputDeltaMinRps: 0, mofluxPriorityNonInferiorityRps: -0.04,
      batchBorrowGoodputDeltaMinRps: 0.02, minimumSeedsWithLending: 3, minimumSeedsWithRestoration: 3, requiredQueuePeak: 1,
    });
    assert.ok(Object.isFrozen(VLLM_HYPOTHESIS_THRESHOLDS));
  });

  test("neither corpus claims GPU or KV-cache reclamation, and the Metal one is kept apart from CUDA", () => {
    assert.deepEqual(Object.keys(VLLM_EVIDENCE_LIMITS), ["measuredLayer", "causality", "gpuReclamation", "kvCacheReclamation", "schedulerPreemption", "generalization"]);
    assert.deepEqual(Object.keys(VLLM_METAL_EVIDENCE_LIMITS),
      ["measuredLayer", "causality", "gpuReclamation", "kvCacheReclamation", "schedulerPreemption", "platformBoundary", "generalization"]);
    for (const limits of [VLLM_EVIDENCE_LIMITS, VLLM_METAL_EVIDENCE_LIMITS]) {
      assert.ok(limits.gpuReclamation.startsWith("not-claimed: MoFlux prevents or delays admission."));
      assert.ok(limits.kvCacheReclamation.startsWith("not-claimed: KV-cache utilization and vLLM preemptions are observed."));
      assert.ok(Object.isFrozen(limits));
    }
    assert.equal(VLLM_METAL_EVIDENCE_LIMITS.causality, VLLM_EVIDENCE_LIMITS.causality);
    assert.equal(VLLM_METAL_EVIDENCE_LIMITS.platformBoundary,
      "Apple unified memory and Metal are not NVIDIA CUDA. These results are a separate companion corpus and must not be pooled with or substituted for vllm-contention results.");
    assert.ok(VLLM_EVIDENCE_LIMITS.measuredLayer.includes("host GPU telemetry") && VLLM_METAL_EVIDENCE_LIMITS.measuredLayer.includes("host process CPU/RSS"));
  });
});

describe("the order arms run in", () => {
  test("each seed rotates the arms by one, and every second round runs reversed", () => {
    const orders = Array.from({ length: 9 }, (_unused, index) => armOrderForSeedIndex(index).join(" "));
    assert.deepEqual(orders, [
      "vllm-fcfs vllm-priority static moflux", "vllm-priority static moflux vllm-fcfs", "static moflux vllm-fcfs vllm-priority", "moflux vllm-fcfs vllm-priority static",
      "moflux static vllm-priority vllm-fcfs", "vllm-fcfs moflux static vllm-priority", "vllm-priority vllm-fcfs moflux static", "static vllm-priority vllm-fcfs moflux",
      "vllm-fcfs vllm-priority static moflux",
    ]);
    assert.deepEqual(armOrderForSeedIndex(1, ["a", "b", "c"]), ["b", "c", "a"]);
    assert.deepEqual(armOrderForSeedIndex(3, ["a", "b", "c"]), ["c", "b", "a"]);
    assert.ok(Object.isFrozen(armOrderForSeedIndex(0)));
    for (const index of [-1, 1.5, Number.NaN]) assert.throws(() => armOrderForSeedIndex(index), { message: "armOrderForSeedIndex requires a non-negative integer index" });
    assert.throws(() => armOrderForSeedIndex(0, []), { message: "armOrderForSeedIndex requires at least one arm" });
  });

  test("a plan pairs each seed with its order, and is counterbalanced once every arm has run in every position", () => {
    const plan = armOrderPlan([11, 12, 13, 14, 15]);
    assert.deepEqual(plan.map(({ seed, order }) => [seed, order[0]]), [[11, "vllm-fcfs"], [12, "vllm-priority"], [13, "static"], [14, "moflux"], [15, "moflux"]]);
    assert.ok(Object.isFrozen(plan) && plan.every((entry) => Object.isFrozen(entry)));
    assert.equal(armOrderIsCounterbalanced(plan), true);
    assert.equal(armOrderIsCounterbalanced(armOrderPlan([1, 2, 3, 4])), true);
    assert.equal(armOrderIsCounterbalanced(armOrderPlan([1, 2, 3])), false);
    // Four seeds that repeat one order are enough in number and still unbalanced.
    assert.equal(armOrderIsCounterbalanced([1, 2, 3, 4].map((seed) => ({ seed, order: VLLM_ARM_IDS }))), false);
    assert.equal(armOrderIsCounterbalanced(armOrderPlan(["a", "b"], ["x", "y"]), ["x", "y"]), true);
    assert.equal(armOrderIsCounterbalanced([], []), true);
    assert.deepEqual(armOrderPlan([]), []);
  });
});
