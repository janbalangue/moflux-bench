/**
 * The admission policy of the vLLM experiment's managed arms: the named policy
 * profiles, the policy each backend runs, the Latchflo pool that carries it,
 * and the sampling cadence and host limits a run is held to.
 */

import { buildRestorationContract, validateUnlentSlice } from "./restoration-contract-lib.ts";
import {
  VLLM_MAX_NUM_SEQS,
  VLLM_METAL_LONG_CONTEXT_SWEEP_NAME,
  VLLM_METAL_SWEEP_NAME,
  VLLM_SWEEP_NAME,
  vllmArm,
} from "./vllm-contention-lib.ts";
import type { VllmClassLimits, VllmPolicy, VllmWorkload } from "../types/vllm.ts";

/** A named reserve for the MoFlux arm's interactive floor. */
export interface VllmPolicyProfile {
  /** How many of the protected interactive slots are never lent. */
  interactiveUnlentConcurrent: number;
  /** Multiplies every admission concurrency of the published policy. Left out, it is 1. */
  admissionScale?: number;
  /** The workloads the profile is registered for, or null for any. */
  workloads: readonly string[] | null;
  /** What the profile adds to the name of the sweep its results go to. */
  sweepSuffix: string;
}

/** One class's limits in a pool definition. A lending pool adds the part of the floor that is never lent. */
export type VllmPoolClassLimits = Readonly<VllmClassLimits> & {
  globalUnlentProtectedConcurrent?: number;
  globalUnlentProtectedInFlightTokens?: number;
};

const COUNT_WORDS = Object.freeze(["no", "one", "two", "three", "four"]);

/** Size of the natively unlent interactive reserve, in words ("one-slot"). */
export function unlentReserveLabel(policy: Pick<VllmPolicy, "unlentProtectedConcurrent">): string {
  return `${COUNT_WORDS[policy.unlentProtectedConcurrent.interactive]}-slot`;
}

/** The managed arms' protected interactive/batch concurrency floors ("3/1"). */
export function partitionLabel(policy: Pick<VllmPolicy, "classes">): string {
  return `${policy.classes.interactive.globalProtectedConcurrent}/` +
    `${policy.classes.batch.globalProtectedConcurrent}`;
}

/** An arm's description under a policy; the lending arm states how many slots it may lend. */
export function vllmArmDescription(id: string, policy: Readonly<VllmPolicy> = VLLM_POLICY): string {
  const arm = vllmArm(id);
  if (!arm.managed) return arm.summary;
  const partition = partitionLabel(policy);
  if (!arm.lending) {
    const boundary = policy.physical.maxConcurrent > VLLM_MAX_NUM_SEQS
      ? `, admitting up to ${policy.physical.maxConcurrent} requests against max_num_seqs=${VLLM_MAX_NUM_SEQS},`
      : "";
    return `fixed ${partition} protected admission partition${boundary} in front of vLLM priority scheduling`;
  }
  const lendable = policy.classes.interactive.globalProtectedConcurrent -
    policy.unlentProtectedConcurrent.interactive;
  return `the same ${partition} partition, with ${COUNT_WORDS[lendable]} idle interactive ` +
    `slot${lendable === 1 ? "" : "s"} lendable and restored`;
}

/**
 * Named reserves for the MoFlux arm's interactive floor. Each name fixes the
 * reserve, so a profile name in a saved result identifies exactly one policy.
 * A new reserve gets a new name rather than a changed one.
 *
 * `unlent-concurrency-1` is the published policy: one of the three protected
 * interactive slots is never lent, so two are lendable. `unlent-concurrency-2`
 * lends only one and keeps two unborrowable. It asks whether the one-slot
 * reserve is too small for the long-context repeat, which failed H2, so it is
 * registered for that workload only and writes its own corpus.
 *
 * `admission-8-unlent-2` is the preregistered looser admission boundary
 * (demo/ADMISSION-BOUNDARY.md). `admissionScale` multiplies every admission
 * concurrency of the published policy against the same engine: 8 admitted
 * requests against `max_num_seqs=4`, floors of 6/2, and two of the six
 * interactive slots never lent. Profiles without it keep a scale of 1.
 */
export const VLLM_POLICY_PROFILES: Readonly<Record<string, Readonly<VllmPolicyProfile>>> = Object.freeze({
  "unlent-concurrency-1": Object.freeze({
    interactiveUnlentConcurrent: 1,
    workloads: null,
    sweepSuffix: "",
  }),
  "unlent-concurrency-2": Object.freeze({
    interactiveUnlentConcurrent: 2,
    workloads: Object.freeze(["metal-long-context-v1"]),
    sweepSuffix: "-unlent-concurrency-2",
  }),
  "admission-8-unlent-2": Object.freeze({
    interactiveUnlentConcurrent: 2,
    admissionScale: 2,
    workloads: Object.freeze(["metal-long-context-v1"]),
    sweepSuffix: "-admission-8-unlent-2",
  }),
});
export const VLLM_DEFAULT_POLICY_PROFILE = "unlent-concurrency-1";

/** A named policy profile, which must be registered for the selected workload. */
export function vllmPolicyProfileByName(
  name: string,
  workload: Pick<VllmWorkload, "profile"> | null | undefined,
): Readonly<VllmPolicyProfile> {
  if (!Object.hasOwn(VLLM_POLICY_PROFILES, name)) {
    throw new Error(
      `--policy-profile must be one of ${Object.keys(VLLM_POLICY_PROFILES).join(", ")}, got ${JSON.stringify(name)}`,
    );
  }
  const profile = VLLM_POLICY_PROFILES[name];
  // A missing workload is looked up like any other name, and is in no list.
  const workloads: readonly (string | undefined)[] | null = profile.workloads;
  if (workloads !== null && !workloads.includes(workload?.profile)) {
    throw new Error(
      `policy profile ${name} runs only with --workload=${workloads.join(",")}, ` +
        `not ${workload?.profile ?? "the default"}`,
    );
  }
  return profile;
}

/** Where a run's results go. A pinned KV pool, or a different reserve, is its own corpus. */
export function vllmSweepNameFor(
  backend: string,
  workload: Pick<VllmWorkload, "profile" | "engine"> | null | undefined,
  policyProfile: string = VLLM_DEFAULT_POLICY_PROFILE,
): string {
  const suffix = vllmPolicyProfileByName(policyProfile, workload).sweepSuffix;
  if (backend === "nvidia") return `${VLLM_SWEEP_NAME}${suffix}`;
  return `${workload?.engine?.kvCacheBlocks ? VLLM_METAL_LONG_CONTEXT_SWEEP_NAME : VLLM_METAL_SWEEP_NAME}${suffix}`;
}

/** Validity threshold for a workload that exists to pressure the KV cache. */
export const VLLM_KV_PRESSURE_THRESHOLDS = Object.freeze({
  minPeakKvCacheUsage: 0.9,
});

const VLLM_NVIDIA_SAMPLING = Object.freeze({
  vllmIntervalMs: 250,
  vllmTimeoutMs: 3_000,
  managedIntervalMs: 250,
  managedTimeoutMs: 3_000,
  platformIntervalMs: 1_000,
  platformTimeoutMs: 5_000,
});

const VLLM_METAL_SAMPLING = Object.freeze({
  vllmIntervalMs: 1_000,
  vllmTimeoutMs: 8_000,
  managedIntervalMs: 1_000,
  managedTimeoutMs: 8_000,
  platformIntervalMs: 5_000,
  platformTimeoutMs: 15_000,
});

export function vllmSamplingForBackend(backend: unknown) {
  if (backend === "nvidia") return VLLM_NVIDIA_SAMPLING;
  if (backend === "metal") return VLLM_METAL_SAMPLING;
  throw new Error(`unknown vLLM sampling backend ${JSON.stringify(backend)}`);
}

const VLLM_PROTECTED_TOKEN_FLOORS = Object.freeze({
  interactive: 49_152,
  batch: 16_384,
});

function makeVllmPolicy(tokenBudget: number, profile: string = VLLM_DEFAULT_POLICY_PROFILE): Readonly<VllmPolicy> {
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 65_536) {
    throw new Error("vLLM token budget must preserve the registered 65,536-token floors");
  }
  if (!Object.hasOwn(VLLM_POLICY_PROFILES, profile)) {
    throw new Error(`unknown vLLM policy profile ${JSON.stringify(profile)}`);
  }
  const { interactiveUnlentConcurrent, admissionScale = 1 } = VLLM_POLICY_PROFILES[profile];
  if (!Number.isSafeInteger(admissionScale) || admissionScale < 1) {
    throw new Error(`vLLM policy profile ${profile} needs a positive integer admission scale`);
  }
  const admissionConcurrent = VLLM_MAX_NUM_SEQS * admissionScale;
  return Object.freeze({
    profile,
    physical: Object.freeze({
      maxConcurrent: admissionConcurrent,
      tokenBudget,
      minimumGrantMaxConcurrent: 1,
      minimumGrantTokenBudget: 4_096,
    }),
    classes: Object.freeze({
      interactive: Object.freeze({
        globalProtectedConcurrent: 3 * admissionScale,
        globalMaxConcurrent: admissionConcurrent,
        globalProtectedInFlightTokens: VLLM_PROTECTED_TOKEN_FLOORS.interactive,
        globalMaxInFlightTokens: tokenBudget,
      }),
      batch: Object.freeze({
        globalProtectedConcurrent: 1 * admissionScale,
        globalMaxConcurrent: admissionConcurrent,
        globalProtectedInFlightTokens: VLLM_PROTECTED_TOKEN_FLOORS.batch,
        globalMaxInFlightTokens: tokenBudget,
      }),
    }),
    unlentProtectedConcurrent: Object.freeze({ interactive: interactiveUnlentConcurrent, batch: 0 }),
    unlentProtectedTokens: Object.freeze({ interactive: 8_192, batch: 4_096 }),
    lending: Object.freeze({
      grantTtlMs: 15_000,
      enrollmentTtlMs: 3_000,
      reportStaleAfterMs: 5_000,
      idleAfterMs: 2_000,
      restorationSloMs: 15_000,
      postRunObserveMs: 5_000,
    }),
  });
}

/** CUDA retains the preregistered envelope used by `nvidia-decode-heavy-v1`. */
export const VLLM_NVIDIA_POLICY = makeVllmPolicy(65_536);

/**
 * Metal uses the same 65,536-token envelope as CUDA. Four slots of at most 256
 * tokens cannot exhaust it, so a Metal `budget_limit` refusal is either a real
 * validity failure or, with a zero capacity envelope, Tyr's fail-closed state
 * between Latchflo grants. A larger ceiling would hide neither.
 */
export const VLLM_METAL_POLICY = makeVllmPolicy(65_536);

/**
 * vLLM `--gpu-memory-utilization` per backend.
 *
 * CUDA keeps its preregistered 0.85 of dedicated GPU memory. On Apple Silicon,
 * vLLM Metal budgets KV cache as this fraction of the unified-memory Metal
 * working-set limit, minus model weights and overhead, so it competes directly
 * with macOS and the Docker VM running Tyr and Latchflo. The workload can hold
 * at most maxNumSeqs x maxModelLen = 16,384 KV tokens, about 450 MiB for
 * Qwen2.5-1.5B (28 layers x 2 x 2 KV heads x 128 dims x 2 bytes per token).
 * At 0.4 on a 16 GB M1 that still leaves about three times that KV capacity
 * after roughly 3.6 GB of weights and overhead, without the multi-gigabyte
 * reservation that forces the host to swap.
 */
export const VLLM_GPU_MEMORY_UTILIZATION = Object.freeze({ nvidia: 0.85, metal: 0.4 });

export function vllmGpuMemoryUtilizationForBackend(backend: string): number {
  const byBackend: Readonly<Record<string, number | undefined>> = VLLM_GPU_MEMORY_UTILIZATION;
  const value = byBackend[backend];
  if (value === undefined) throw new Error(`unknown vLLM memory backend ${JSON.stringify(backend)}`);
  return value;
}

/**
 * A Metal seed is valid only if the host kept memory headroom in every arm.
 * vLLM, macOS, and the Docker VM share unified memory; once the host swaps,
 * Docker-to-host connections, control-plane requests, and engine latency all
 * degrade together, and later arms degrade more. That is host contention, not
 * an arm effect. A healthy arm swaps out almost nothing; 256 MiB tolerates
 * incidental background paging while failing a host that is thrashing.
 */
export const VLLM_METAL_HOST_PRESSURE_LIMITS = Object.freeze({
  maxSwapoutMiBPerArm: 256,
  maxCriticalPressureSamples: 0,
});

/** Backward-compatible policy name for the canonical NVIDIA experiment. */
export const VLLM_POLICY = VLLM_NVIDIA_POLICY;

export function vllmPolicyForBackend(backend: unknown, profile: string = VLLM_DEFAULT_POLICY_PROFILE): Readonly<VllmPolicy> {
  const base = backend === "nvidia" ? VLLM_NVIDIA_POLICY : backend === "metal" ? VLLM_METAL_POLICY : null;
  if (base === null) throw new Error(`unknown vLLM policy backend ${JSON.stringify(backend)}`);
  return profile === base.profile ? base : makeVllmPolicy(base.physical.tokenBudget, profile);
}

/** Nominal managed-arm grant in the shape shared analysis helpers consume. */
export function vllmNominalClassGrant(policy: Pick<VllmPolicy, "classes"> = VLLM_POLICY) {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(policy.classes).map(([admissionClass, limits]) => [
        admissionClass,
        Object.freeze({
          protectedConcurrent: limits.globalProtectedConcurrent,
          maxConcurrent: limits.globalMaxConcurrent,
          protectedInFlightTokens: limits.globalProtectedInFlightTokens,
          maxInFlightTokens: limits.globalMaxInFlightTokens,
        }),
      ]),
    ),
  );
}

export function vllmPoolDefinition(name: string, grantTtlMs: number, { lending, policy = VLLM_POLICY }: {
  /** Must be given. It is optional in the type so that leaving it out is refused with a message. */
  lending?: boolean;
  policy?: Readonly<VllmPolicy>;
}) {
  if (typeof lending !== "boolean") {
    throw new Error("vllmPoolDefinition requires an explicit lending flag");
  }
  if (!Number.isSafeInteger(grantTtlMs) || grantTtlMs < 1) {
    throw new Error("vllmPoolDefinition requires a positive integer grant TTL");
  }
  const restoration = lending
    ? buildRestorationContract({
        tokenAware: true,
        upstreamMechanism: "unlent_floor",
        admissionSlotSloMs: policy.lending.restorationSloMs,
        upstreamTokenSloMs: policy.lending.restorationSloMs,
      })
    : undefined;
  const admissionClassLimits = Object.fromEntries(
    Object.entries(policy.classes).map(([admissionClass, limits]): [string, VllmPoolClassLimits] => {
      if (!lending) return [admissionClass, limits];
      // The class is a name read from the policy, so its two reserves are looked up by name.
      const unlentTokensByClass: Readonly<Record<string, number | undefined>> = policy.unlentProtectedTokens;
      const unlentTokens = unlentTokensByClass[admissionClass];
      validateUnlentSlice({
        label: `${name}.${admissionClass}.globalUnlentProtectedInFlightTokens`,
        unlentTokens,
        protectedTokens: limits.globalProtectedInFlightTokens,
        contract: restoration,
        lendingEnabled: true,
      });
      const unlentConcurrentByClass: Readonly<Record<string, number | undefined>> = policy.unlentProtectedConcurrent;
      const unlentConcurrent = unlentConcurrentByClass[admissionClass] ?? 0;
      if (!Number.isSafeInteger(unlentConcurrent) || unlentConcurrent < 0 ||
          unlentConcurrent > limits.globalProtectedConcurrent) {
        throw new Error(`${name}.${admissionClass}.globalUnlentProtectedConcurrent is invalid`);
      }
      return [
        admissionClass,
        {
          ...limits,
          ...(unlentConcurrent > 0 ? { globalUnlentProtectedConcurrent: unlentConcurrent } : {}),
          globalUnlentProtectedInFlightTokens: unlentTokens,
        },
      ];
    }),
  );
  return Object.freeze({
    name,
    globalMaxConcurrent: policy.physical.maxConcurrent,
    minimumGrantMaxConcurrent: policy.physical.minimumGrantMaxConcurrent,
    maxQueuePerAgent: 0,
    globalTokenBudget: policy.physical.tokenBudget,
    minimumGrantTokenBudget: policy.physical.minimumGrantTokenBudget,
    globalHighPriorityReserve: 0,
    safetyReservePercent: 0,
    grantTtlMs,
    admissionClassLimits,
    ...(lending
      ? {
          admissionClassDemandPolicy: {
            enabled: true,
            reportStaleAfterMs: policy.lending.reportStaleAfterMs,
            idleAfterMs: policy.lending.idleAfterMs,
            restoration,
          },
        }
      : {}),
  });
}
