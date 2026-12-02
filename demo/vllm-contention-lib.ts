/**
 * The vLLM contention experiment's fixed configuration: its arms, the
 * workloads it can replay, the order arms run in, the thresholds its
 * hypotheses are judged by, and what its evidence does not show.
 *
 * Nothing in this module or the ones beside it starts Docker or touches
 * evidence, which keeps their decisions fixture-testable without a GPU.
 * `vllm-policy-lib.ts` has the managed arms' admission policy,
 * `vllm-telemetry-lib.ts` and `vllm-host-telemetry-lib.ts` read what a run
 * sampled, and `vllm-proof-lib.ts` and `vllm-sweep-proof-lib.ts` decide what a
 * seed and a sweep prove.
 */

import { dig, isRecord } from "../load/json-lib.ts";
import type { VllmArm, VllmWorkload } from "../types/vllm.ts";

export const VLLM_SWEEP_NAME = "vllm-contention";
export const VLLM_METAL_SWEEP_NAME = "vllm-metal-contention";
/** Separate corpus: a pinned KV pool changes what the Metal run measures. */
export const VLLM_METAL_LONG_CONTEXT_SWEEP_NAME = "vllm-metal-long-context";
export const VLLM_ENDPOINT = "/v1/chat/completions";
export const VLLM_PORT = 18000;
export const VLLM_LATCHFLO_PORT = 18086;
export const VLLM_IDENTITY_PORT = 9012;
export const VLLM_MAX_NUM_SEQS = 4;
export const VLLM_PUBLICATION_SEED_COUNT = 5;
export const VLLM_WARMUP_REQUESTS_PER_CLASS = 5;
export const VLLM_METAL_RUNTIME_PROBE_PREFIX = "MOFLUX_VLLM_METAL_RUNTIME_JSON=";

export const VLLM_ARMS: readonly Readonly<VllmArm>[] = Object.freeze([
  Object.freeze({
    id: "vllm-fcfs",
    managed: false,
    lending: false,
    pool: null,
    port: VLLM_PORT,
    schedulingPolicy: "fcfs",
    requestPriorities: false,
    summary: "direct vLLM with its default first-come-first-served scheduler",
  }),
  Object.freeze({
    id: "vllm-priority",
    managed: false,
    lending: false,
    pool: null,
    port: VLLM_PORT,
    schedulingPolicy: "priority",
    requestPriorities: true,
    summary: "direct vLLM priority scheduling; interactive=0 and batch=10",
  }),
  Object.freeze({
    id: "static",
    managed: true,
    lending: false,
    pool: "vllm-static",
    port: 18125,
    schedulingPolicy: "priority",
    requestPriorities: true,
    summary: "fixed 3/1 protected admission partition in front of vLLM priority scheduling",
  }),
  Object.freeze({
    id: "moflux",
    managed: true,
    lending: true,
    pool: "vllm-moflux",
    port: 18126,
    schedulingPolicy: "priority",
    requestPriorities: true,
    summary: "the same 3/1 partition, with two idle interactive slots lendable and restored",
  }),
]);
export const VLLM_ARM_IDS: readonly string[] = Object.freeze(VLLM_ARMS.map(({ id }) => id));

export function vllmArm(id: string): Readonly<VllmArm> {
  const arm = VLLM_ARMS.find((candidate) => candidate.id === id);
  if (!arm) throw new Error(`unknown vLLM contention arm ${JSON.stringify(id)}`);
  return arm;
}

/**
 * Backend-specific fields for a fixed-output OpenAI request.
 *
 * vLLM Metal 0.29.0 rejects `min_tokens` because that sampling control depends
 * on a logits processor the plugin does not implement. With no explicit stop
 * sequence, `ignore_eos` still makes `max_tokens` the terminal bound. CUDA vLLM
 * keeps the stronger, redundant `min_tokens=max_tokens` spelling.
 */
export function vllmFixedOutputFields(backend: string, maxTokens: number) {
  if (!["nvidia", "metal"].includes(backend)) {
    throw new Error(`unknown vLLM backend ${JSON.stringify(backend)}`);
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
    throw new Error("fixed-output maxTokens must be a positive integer");
  }
  return Object.freeze({
    ignore_eos: true,
    ...(backend === "nvidia" ? { min_tokens: maxTokens } : {}),
  });
}

/** Bind a local vLLM API key to its option in one argv token.
 *
 * A base64url secret may begin with `-`. Passing that value as the token after
 * `--api-key` lets argparse reinterpret it as another option and report that
 * `--api-key` has no argument. The equals form is unambiguous for every key.
 */
export function vllmApiKeyArgument(apiKey: unknown): string {
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    throw new Error("vLLM API key must be a non-empty string");
  }
  return `--api-key=${apiKey}`;
}

/**
 * Extract the machine-readable record from a native Python probe. Importing
 * vLLM can write informational log lines to stdout, so the whole stream is not
 * itself a JSON document.
 */
export function parseMetalRuntimeProbeOutput(output: unknown): Readonly<Record<string, unknown>> {
  const text = String(output ?? "");
  const firstMarker = text.indexOf(VLLM_METAL_RUNTIME_PROBE_PREFIX);
  if (firstMarker < 0) {
    throw new Error("native vLLM runtime probe did not emit its marked JSON record");
  }
  if (firstMarker !== text.lastIndexOf(VLLM_METAL_RUNTIME_PROBE_PREFIX)) {
    throw new Error("native vLLM runtime probe emitted more than one marked JSON record");
  }
  const payload = text
    .slice(firstMarker + VLLM_METAL_RUNTIME_PROBE_PREFIX.length)
    .split(/\r?\n/u, 1)[0]
    .trim();
  try {
    const parsed: unknown = JSON.parse(payload);
    if (!isRecord(parsed) || Array.isArray(parsed)) {
      throw new TypeError("record must be a JSON object");
    }
    return Object.freeze(parsed);
  } catch (error) {
    throw new Error(`native vLLM runtime probe emitted invalid marked JSON: ${dig(error, "message")}`);
  }
}

/**
 * Decode-heavy CUDA workload. Rates intentionally exceed a four-sequence
 * 1.5B model on common single GPUs; the validity gate still requires observed
 * queueing, so a faster GPU produces an inconclusive result rather than a
 * fabricated contention result.
 */
export const VLLM_NVIDIA_WORKLOAD: Readonly<VllmWorkload> = Object.freeze({
  profile: "nvidia-decode-heavy-v1",
  durationMs: 105_000,
  interactiveRps: 1,
  interactiveStartMs: 0,
  interactiveDurationMs: 25_000,
  interactiveInputChars: 400,
  interactiveMaxTokens: 128,
  batchStartMs: 25_000,
  batchDurationMs: 60_000,
  batchRps: 6,
  batchInputChars: 1_600,
  batchMaxTokens: 768,
  interactiveResumeStartMs: 60_000,
  interactiveResumeDurationMs: 25_000,
  interactiveResumeRps: 4,
  maxAttempts: 1,
  backoffBaseMs: 500,
  sizeDistribution: "uniform",
  interactiveSizeSigma: 0,
  batchSizeSigma: 0,
  inFlightCeiling: 3_000,
  windowMs: 105_000,
  temperature: 0,
  drainIdleMs: 90_000,
  drainMaxMs: 180_000,
  interactivePriority: 0,
  batchPriority: 10,
  forceOutputLength: true,
});

/**
 * Apple-Silicon workload for the same mechanism question, not the same raw
 * throughput envelope. Replaying the CUDA trace on an M1 made one 768-token
 * batch request run for roughly three minutes, built queues above 400, and
 * starved the evidence collectors. Shorter fixed generations retain direct-arm
 * queueing and the 3/1 borrow/restoration transition while keeping the trace
 * within the service envelope of the slowest supported Apple-Silicon host.
 * Metal and CUDA remain separate corpora and are never compared numerically.
 */
export const VLLM_METAL_WORKLOAD: Readonly<VllmWorkload> = Object.freeze({
  profile: "metal-balanced-v1",
  durationMs: 105_000,
  interactiveRps: 0.25,
  interactiveStartMs: 0,
  interactiveDurationMs: 25_000,
  interactiveInputChars: 400,
  interactiveMaxTokens: 16,
  batchStartMs: 25_000,
  batchDurationMs: 60_000,
  batchRps: 0.75,
  batchInputChars: 800,
  batchMaxTokens: 32,
  interactiveResumeStartMs: 60_000,
  interactiveResumeDurationMs: 25_000,
  interactiveResumeRps: 0.5,
  maxAttempts: 1,
  backoffBaseMs: 500,
  sizeDistribution: "uniform",
  interactiveSizeSigma: 0,
  batchSizeSigma: 0,
  inFlightCeiling: 256,
  windowMs: 105_000,
  temperature: 0,
  drainIdleMs: 90_000,
  drainMaxMs: 180_000,
  interactivePriority: 0,
  batchPriority: 10,
  forceOutputLength: true,
});

/**
 * Apple-Silicon workload for KV-cache pressure: does protected capacity that
 * Tyr has restored also have engine KV room, or do borrowed requests still
 * hold it?
 *
 * `metal-balanced-v1` never pressures KV: four tiny requests use about 1,000
 * tokens of a pool the 0.4 memory setting sizes at roughly 30,000. This profile
 * pins the scheduler's pool with `--num-gpu-blocks-override` instead of tuning
 * the memory fraction, which is host-specific and would push a 16 GB Mac into
 * swap. vLLM Metal still allocates its physical cache from the memory setting;
 * the override caps what the scheduler may use, which is where admission
 * waits and preemption happen. `--block-size` is pinned so a block count means
 * a fixed number of tokens.
 *
 * Sizes come from probes on an M1 with 16 GB (vLLM and vllm-metal 0.29.0, Qwen2.5-1.5B,
 * priority scheduling). A batch request is 7,100 characters, which the chat template turns into
 * 1,607 prompt tokens, plus 64 output tokens: 105 blocks. Three of them take
 * 315 of a 320-block (5,120-token) pool, which still holds one
 * 4,096-token request. With three batch requests resident, KV reached 100%,
 * the engine queued two requests and preempted one, and interactive TTFT rose
 * from 0.35s alone to 1.2-3.3s while staying inside the 5s SLO. Each batch
 * request took about 20s at three-way concurrency, so 0.15 req/s of batch
 * keeps roughly three outstanding without outrunning the 105s trace and drain.
 * Arrivals are random per seed. Seeds 1-5 each place 3-6 batch arrivals in the
 * 20s before demand returns, which offers an opportunity for overlap, not proof of residency at 60s.
 * Seed 7 places none there, so the single-seed script uses seed 3.
 * Interactive traffic is identical to `metal-balanced-v1`.
 */
export const VLLM_METAL_LONG_CONTEXT_WORKLOAD: Readonly<VllmWorkload> = Object.freeze({
  ...VLLM_METAL_WORKLOAD,
  profile: "metal-long-context-v1",
  batchRps: 0.15,
  batchInputChars: 7_100,
  batchMaxTokens: 64,
  engine: Object.freeze({ blockSize: 16, kvCacheBlocks: 320 }),
});

/** Every registered workload, keyed by profile, with the backend it runs on. */
export const VLLM_WORKLOAD_PROFILES: Readonly<Record<string, Readonly<{ backend: string; workload: Readonly<VllmWorkload> }> | undefined>> = Object.freeze({
  [VLLM_NVIDIA_WORKLOAD.profile]: Object.freeze({ backend: "nvidia", workload: VLLM_NVIDIA_WORKLOAD }),
  [VLLM_METAL_WORKLOAD.profile]: Object.freeze({ backend: "metal", workload: VLLM_METAL_WORKLOAD }),
  [VLLM_METAL_LONG_CONTEXT_WORKLOAD.profile]: Object.freeze({
    backend: "metal",
    workload: VLLM_METAL_LONG_CONTEXT_WORKLOAD,
  }),
});

/** Backward-compatible name for the canonical CUDA profile. */
export const VLLM_WORKLOAD = VLLM_NVIDIA_WORKLOAD;

export function vllmWorkloadForBackend(backend: unknown): Readonly<VllmWorkload> {
  if (backend === "nvidia") return VLLM_NVIDIA_WORKLOAD;
  if (backend === "metal") return VLLM_METAL_WORKLOAD;
  throw new Error(`unknown vLLM workload backend ${JSON.stringify(backend)}`);
}

/** A named workload, which must belong to the requested backend. */
export function vllmWorkloadByProfile(profile: string, backend: string): Readonly<VllmWorkload> {
  const entry = VLLM_WORKLOAD_PROFILES[profile];
  if (!entry) {
    throw new Error(
      `--workload must be one of ${Object.keys(VLLM_WORKLOAD_PROFILES).join(", ")}, got ${JSON.stringify(profile)}`,
    );
  }
  if (entry.backend !== backend) {
    throw new Error(`workload ${profile} runs on --backend=${entry.backend}, not ${backend}`);
  }
  return entry.workload;
}

export const VLLM_HYPOTHESIS_THRESHOLDS = Object.freeze({
  interactiveSloTtftMaxMs: 5_000,
  interactiveSloLatencyMaxMs: 30_000,
  priorityGoodputDeltaMinRps: 0,
  mofluxPriorityNonInferiorityRps: -0.04,
  batchBorrowGoodputDeltaMinRps: 0.02,
  minimumSeedsWithLending: 3,
  minimumSeedsWithRestoration: 3,
  requiredQueuePeak: 1,
});

export const VLLM_EVIDENCE_LIMITS = Object.freeze({
  measuredLayer:
    "Client outcomes, Tyr admission state, vLLM production metrics, and host GPU telemetry " +
    "from one single-GPU vLLM process.",
  causality:
    "The experiment can associate outcomes with configured arms and observed state; it does not " +
    "prove that any single scheduler counter caused an individual request latency.",
  gpuReclamation:
    "not-claimed: MoFlux prevents or delays admission. It does not reclaim GPU work already " +
    "accepted by vLLM, and a restored Tyr grant is not GPU reclamation.",
  kvCacheReclamation:
    "not-claimed: KV-cache utilization and vLLM preemptions are observed. No MoFlux component " +
    "evicts or reclaims vLLM KV blocks.",
  schedulerPreemption:
    "vLLM preemptions are reported as an engine counter, not attributed to MoFlux and not " +
    "treated as protected-capacity restoration.",
  generalization:
    "none beyond the recorded GPU, image digest, model revision, engine arguments, and workload.",
});

export const VLLM_METAL_EVIDENCE_LIMITS = Object.freeze({
  measuredLayer:
    "Client outcomes, Tyr admission state, vLLM production metrics, and host process CPU/RSS " +
    "from one native vLLM Metal process on Apple Silicon.",
  causality: VLLM_EVIDENCE_LIMITS.causality,
  gpuReclamation: VLLM_EVIDENCE_LIMITS.gpuReclamation,
  kvCacheReclamation: VLLM_EVIDENCE_LIMITS.kvCacheReclamation,
  schedulerPreemption: VLLM_EVIDENCE_LIMITS.schedulerPreemption,
  platformBoundary:
    "Apple unified memory and Metal are not NVIDIA CUDA. These results are a separate companion " +
    "corpus and must not be pooled with or substituted for vllm-contention results.",
  generalization:
    "none beyond the recorded Mac chip, system memory, macOS release, vLLM/vllm-metal versions, " +
    "model revision, engine arguments, and workload.",
});

export function armOrderForSeedIndex(index: number, arms: readonly string[] = VLLM_ARM_IDS): readonly string[] {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error("armOrderForSeedIndex requires a non-negative integer index");
  }
  const list = [...arms];
  if (list.length === 0) throw new Error("armOrderForSeedIndex requires at least one arm");
  const rotation = index % list.length;
  const cycle = Math.floor(index / list.length);
  const rotated = [...list.slice(rotation), ...list.slice(0, rotation)];
  return Object.freeze(cycle % 2 === 1 ? rotated.reverse() : rotated);
}

export function armOrderPlan<Seed>(seeds: readonly Seed[], arms: readonly string[] = VLLM_ARM_IDS) {
  return Object.freeze(
    seeds.map((seed, index) => Object.freeze({ seed, order: armOrderForSeedIndex(index, arms) })),
  );
}

export function armOrderIsCounterbalanced(
  plan: readonly { order: readonly string[] }[],
  arms: readonly string[] = VLLM_ARM_IDS,
): boolean {
  if (plan.length < arms.length) return false;
  return arms.every((arm) =>
    arms.every((_, position) => plan.some(({ order }) => order[position] === arm)),
  );
}
