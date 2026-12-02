/**
 * openai-overload-compare-lib.ts — the compare mode of the OpenAI overload
 * experiment: which arms and settings a comparison may ask for, what it plans
 * to send and spend, how one arm replays the trace, and the summary that
 * says whether the run is a conclusive comparison.
 */
import { performance } from "node:perf_hooks";
import {
  OPENAI_OVERLOAD_MAX_REQUESTS,
  OPENAI_OVERLOAD_SWEEP_NAME,
  conservativeCallCostUsd,
  conservativeTraceCostUsd,
  generateCompareTrace,
  summarizeArm,
} from "./openai-overload-lib.ts";
import type { CompareTraceOptions } from "./openai-overload-lib.ts";
import type { ProviderCall } from "./openai-overload-provider-lib.ts";
import { recoveryProbeSampleRequest } from "./openai-overload-recovery-lib.ts";
import type {
  BudgetContext,
  CompareTraceEntry,
  OverloadArmSummary,
  RateLimitIsolation,
  RateLimitSnapshot,
  RecoveryGate,
  RequestRecord,
} from "../types/openai.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The arms a comparison runs, in the order given: any of "direct", "static" and "moflux", each once. */
export function parseArms(value: string): string[] {
  const allowed = ["direct", "static", "moflux"];
  const arms = String(value)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (arms.length === 0 || arms.some((arm) => !allowed.includes(arm))) {
    throw new Error(`--arms must contain only ${allowed.join(", ")}`);
  }
  if (new Set(arms).size !== arms.length) throw new Error("--arms must not contain duplicates");
  return arms;
}

/** The workload of a comparison: what the trace of each run is generated from, apart from its seed. */
export type CompareWorkload = Omit<CompareTraceOptions, "seed">;

/** The limits of the two controlled arms. */
export interface ComparePolicy {
  /** The static arm's concurrency cap. */
  staticCap: number;
  /** Tyr's cap, which must equal the static arm's. */
  mofluxMaxConcurrent: number;
  /** The concurrency Tyr keeps for each class. */
  interactiveFloor: number;
  batchFloor: number;
}

/**
 * Refuses a comparison whose settings are outside what a run may ask for.
 * Returns the warnings for settings that are allowed but weaken the
 * experiment.
 */
export function checkCompareOptions({
  runs, seed, durationMs, interactiveRps, batchRps, batchStartMs, batchDurationMs, jitterFraction, interactiveInputChars, batchInputChars,
  interactiveMaxOutputTokens, batchMaxOutputTokens, staticCap, mofluxMaxConcurrent, interactiveFloor, batchFloor, cooldownMs, jwksPort,
}: CompareWorkload & ComparePolicy & {
  runs: number;
  seed: number;
  /** The pause between two arms of a run. */
  cooldownMs: number;
  jwksPort: number;
}): string[] {
  const warnings: string[] = [];
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 10) throw new Error("--runs must be an integer from 1 to 10");
  if (!Number.isSafeInteger(seed) || seed < 1) throw new Error("--seed must be a positive integer");
  if (!Number.isSafeInteger(durationMs) || durationMs < 1_000 || durationMs > 120_000) throw new Error("--duration-ms must be 1000..120000");
  for (const [field, value] of [["--interactive-rps", interactiveRps], ["--batch-rps", batchRps]] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error(`${field} must be between 0 and 100`);
  }
  if (interactiveRps === 0 && batchRps === 0) throw new Error("at least one workload RPS must be > 0");
  if (!Number.isSafeInteger(batchStartMs) || batchStartMs < 0 || batchStartMs >= durationMs) throw new Error("--batch-start-ms must be within the run duration");
  if (!Number.isSafeInteger(batchDurationMs) || batchDurationMs < 1 || batchStartMs + batchDurationMs > durationMs) throw new Error("--batch-duration-ms must fit within the run duration");
  if (!Number.isFinite(jitterFraction) || jitterFraction < 0 || jitterFraction > 0.5) throw new Error("--jitter-fraction must be between 0 and 0.5");
  for (const [field, value, min, max] of [
    ["--interactive-input-chars", interactiveInputChars, 64, 20_000],
    ["--batch-input-chars", batchInputChars, 64, 50_000],
    ["--interactive-max-output-tokens", interactiveMaxOutputTokens, 1, 1_024],
    ["--batch-max-output-tokens", batchMaxOutputTokens, 1, 1_024],
    ["--static-cap", staticCap, 1, 1_000],
    ["--moflux-max-concurrent", mofluxMaxConcurrent, 1, 1_000],
    ["--interactive-floor", interactiveFloor, 0, 1_000],
    ["--batch-floor", batchFloor, 0, 1_000],
    ["--arm-cooldown-ms", cooldownMs, 0, 300_000],
    ["--jwks-port", jwksPort, 1_024, 65_535],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${field} must be an integer from ${min} to ${max}`);
  }
  if (staticCap !== mofluxMaxConcurrent) {
    throw new Error("--static-cap and --moflux-max-concurrent must match for the primary comparison");
  }
  if (interactiveFloor + batchFloor > mofluxMaxConcurrent) {
    throw new Error("interactive and batch protected floors must not exceed --moflux-max-concurrent");
  }
  if (interactiveFloor + batchFloor === mofluxMaxConcurrent) {
    warnings.push(
      "WARNING: protected floors consume all configured concurrency; no shared slots remain for cross-class borrowing.",
    );
  }
  if (interactiveFloor === 0 || batchFloor === 0) {
    warnings.push("WARNING: a zero protected floor weakens the workload-isolation experiment.");
  }
  return warnings;
}

/**
 * What a comparison will send and what that can cost at most: one trace per
 * run, replayed through every arm, and the most probes the recovery gates
 * may use. Refuses a plan over the experiment's request cap.
 */
export function comparePlan({ arms, runs, seed, workload, rateLimitIsolation, model, mode, pricing, maxUsd }: BudgetContext & {
  arms: string[];
  runs: number;
  /** The first run's seed. Each later run uses the next one. */
  seed: number;
  workload: CompareWorkload;
  rateLimitIsolation: RateLimitIsolation;
}) {
  const {
    durationMs, interactiveRps, batchRps, batchStartMs, batchDurationMs, jitterFraction, interactiveInputChars, batchInputChars,
    interactiveMaxOutputTokens, batchMaxOutputTokens,
  } = workload;
  const traces = Array.from({ length: runs }, (_, index) => generateCompareTrace({
    seed: seed + index,
    durationMs,
    interactiveRps,
    batchRps,
    batchStartMs,
    batchDurationMs,
    jitterFraction,
    interactiveInputChars,
    batchInputChars,
    interactiveMaxOutputTokens,
    batchMaxOutputTokens,
  }));
  const workloadRequests = traces.reduce((sum, entry) => sum + entry.trace.length * arms.length, 0);
  const recoveryGateCount = runs * arms.length;
  const recoveryProbeBudget = recoveryGateCount * rateLimitIsolation.maxProbes;
  const plannedRequests = workloadRequests + recoveryProbeBudget;
  if (plannedRequests > OPENAI_OVERLOAD_MAX_REQUESTS) {
    throw new Error(`compare plans up to ${plannedRequests} requests including recovery probes; hard cap is ${OPENAI_OVERLOAD_MAX_REQUESTS}`);
  }
  const recoverySample = recoveryProbeSampleRequest();
  const worstCaseUsd = traces.reduce(
    (sum, entry) => sum + conservativeTraceCostUsd({ trace: entry.trace, armCount: arms.length, runs: 1, pricing }),
    0,
  ) + recoveryProbeBudget * conservativeCallCostUsd({
    prompt: recoverySample.prompt,
    maxOutputTokens: recoverySample.maxOutputTokens,
    pricing,
  });
  const budget = {
    model,
    mode,
    arms,
    runs,
    plannedRequests,
    workloadRequests,
    recoveryProbeBudget,
    pricingUsdPerMillionTokens: pricing,
    worstCaseUsd: +worstCaseUsd.toFixed(6),
    hardRunCapUsd: maxUsd,
  };
  return { traces, worstCaseUsd, budget };
}

/** The budget a comparison prints before it starts and records in its summary. */
export type CompareBudget = ReturnType<typeof comparePlan>["budget"];

/**
 * Replays one run's trace through one arm, each request at its own offset.
 * The direct arm sends every request to the provider. The static arm does
 * too, unless `staticCap` requests are already in flight, in which case the
 * request is turned away here. The MoFlux arm sends every request to Tyr with
 * its class's identity token.
 */
export async function runCompareArm({ arm, trace, runNumber, staticCap, identityTokens, providerRequest, directUrl, mofluxUrl }: {
  arm: string;
  trace: readonly CompareTraceEntry[];
  runNumber: number;
  staticCap: number;
  /** The identity token of each workload class. Only the MoFlux arm reads it. */
  identityTokens: Readonly<Record<string, string>>;
  providerRequest: (call: ProviderCall) => Promise<RequestRecord>;
  directUrl: string;
  mofluxUrl: string;
}) {
  let staticInFlight = 0;
  const armStarted = performance.now();
  const promises = trace.map(async (request): Promise<RequestRecord> => {
    const target = armStarted + request.offsetMs;
    const waitMs = target - performance.now();
    if (waitMs > 0) await sleep(waitMs);
    const dispatchDelayMs = Math.max(0, performance.now() - target);

    if (arm === "static") {
      if (staticInFlight >= staticCap) {
        return {
          run: runNumber,
          arm,
          requestId: request.requestId,
          workloadClass: request.workloadClass,
          scheduledOffsetMs: request.offsetMs,
          dispatchDelayMs: +dispatchDelayMs.toFixed(2),
          ok: false,
          status: 429,
          providerAttempted: false,
          rejectionOrigin: "static_local",
          failureOrigin: null,
          admissionReason: "concurrency_limit",
          admissionClass: null,
          error: "static local concurrency cap",
        };
      }
      staticInFlight += 1;
      try {
        return await providerRequest({
          arm,
          request,
          url: directUrl,
          identityToken: null,
          run: runNumber,
          scheduledOffsetMs: request.offsetMs,
          dispatchDelayMs,
        });
      } finally {
        staticInFlight -= 1;
      }
    }

    return providerRequest({
      arm,
      request,
      url: arm === "direct" ? directUrl : mofluxUrl,
      identityToken: arm === "moflux" ? identityTokens[request.workloadClass] : null,
      run: runNumber,
      scheduledOffsetMs: request.offsetMs,
      dispatchDelayMs,
    });
  });
  const records = await Promise.all(promises);
  const elapsedMs = performance.now() - armStarted;
  return { records, elapsedMs };
}

/** The line the runner prints when an arm has finished. */
export function armLine(arm: string, summary: OverloadArmSummary): string {
  const interactive = summary.classes.interactive;
  const batch = summary.classes.batch;
  return (
    `${arm}: interactive ${interactive.success}/${interactive.offered} ` +
      `(${(interactive.successRate * 100).toFixed(1)}%), batch ${batch.success}/${batch.offered} ` +
      `(${(batch.successRate * 100).toFixed(1)}%), localRejects=${summary.localRejects}, ` +
      `provider429=${summary.provider429s}`
  );
}

/** One arm's part of a run. */
export interface ArmResult {
  /** The fingerprint of the trace the arm replayed. */
  fingerprint: string;
  startHeadroom: RateLimitSnapshot | null;
  recoveryProbes: number;
  recoveryWaitedMs: number;
  elapsedMs: number;
  summary: OverloadArmSummary;
  records: RequestRecord[];
}

/** One run: its trace, the order its arms ran in, and each arm that finished. */
export interface RunResult {
  run: number;
  seed: number;
  fingerprint: string;
  armOrder: string[];
  arms: Record<string, ArmResult>;
}

/** A recovery gate with the run and the arm it stood in front of. */
export type ArmGate = RecoveryGate & { run: number; arm: string };

/**
 * The summary of a comparison, finished or not. An arm that did not run has
 * an empty aggregate. The comparison is conclusive only when the run
 * completed, the direct arm met provider pressure, an arm turned requests
 * away locally, Tyr classified every response as its request's class, and
 * every arm started behind a recovery gate that passed.
 */
export function compareSummary({
  generatedAt, model, tyrVersion, arms, runs, seed, workload, traces, policy, budget, worstCaseUsd, maxUsd, rateLimitIsolation, recoveryGates,
  allRunResults, caughtError, generatedTyrConfig,
}: {
  generatedAt: string;
  model: string;
  tyrVersion: string;
  arms: string[];
  runs: number;
  seed: number;
  workload: CompareWorkload;
  traces: readonly { fingerprint: string }[];
  policy: ComparePolicy;
  budget: CompareBudget;
  /** The plan's conservative cost, before rounding. */
  worstCaseUsd: number;
  maxUsd: number;
  rateLimitIsolation: RateLimitIsolation;
  recoveryGates: ArmGate[];
  allRunResults: RunResult[];
  /** What stopped the run, when something did. */
  caughtError: Error | undefined;
  /** Where the Tyr configuration was written, relative to the repository. Null when the runner did not write one. */
  generatedTyrConfig: string | null;
}) {
  const {
    durationMs, interactiveRps, batchRps, batchStartMs, batchDurationMs, jitterFraction, interactiveInputChars, batchInputChars,
    interactiveMaxOutputTokens, batchMaxOutputTokens,
  } = workload;
  const { staticCap, mofluxMaxConcurrent, interactiveFloor, batchFloor } = policy;
  const aggregateByArm: Record<string, OverloadArmSummary> = {};
  for (const arm of arms) {
    const records = allRunResults.flatMap((run) => run.arms[arm]?.records ?? []);
    const elapsedMs = allRunResults.reduce((sum, run) => sum + (run.arms[arm]?.elapsedMs ?? 0), 0);
    aggregateByArm[arm] = summarizeArm(records, elapsedMs);
  }
  const mofluxClassProof = !arms.includes("moflux") || allRunResults.every((run) =>
    (run.arms.moflux?.records ?? []).every((record) =>
      record.admissionClass === record.workloadClass || record.failureOrigin === "transport" || record.failureOrigin === "moflux_gateway"
    ),
  );
  const directPressure = arms.includes("direct")
    ? aggregateByArm.direct.provider429s > 0 || aggregateByArm.direct.provider5xx > 0 || aggregateByArm.direct.transportFailures > 0
    : false;
  const localContention = arms.some((arm) => aggregateByArm[arm]?.localRejects > 0);
  const expectedRecoveryGates = runs * arms.length;
  const rateLimitIsolationPassed = recoveryGates.length === expectedRecoveryGates && recoveryGates.every((gate) => gate.passed);
  const inconclusiveReasons = [];
  if (arms.includes("direct") && !directPressure) inconclusiveReasons.push("no strict direct-provider overload signal (429, 5xx, or transport failure) was observed");
  if (!localContention) inconclusiveReasons.push("no local admission contention was observed");
  if (!mofluxClassProof) inconclusiveReasons.push("Tyr did not return the expected bounded admission class for every classified response");
  if (!rateLimitIsolationPassed) inconclusiveReasons.push("one or more comparison arms did not begin with verified recovered provider rate-limit headroom");

  const recoveryMeasuredUsd = recoveryGates
    .reduce((sum, gate) => sum + Number(gate.measuredSuccessfulUsageCostUsd ?? 0), 0);
  const measuredSuccessfulUsageCostUsd = +(recoveryMeasuredUsd + Object.values(aggregateByArm)
    .reduce((sum, arm) => sum + arm.measuredSuccessfulUsageCostUsd, 0))
    .toFixed(8);
  const summary = {
    schemaVersion: 1,
    benchmark: OPENAI_OVERLOAD_SWEEP_NAME,
    generatedAt,
    mode: "compare",
    purpose:
      "Matched real-OpenAI mixed-workload comparison of no control, an undifferentiated static cap, and Tyr protected admission classes. Single-node data-plane evidence; it does not exercise Latchflo fleet coordination.",
    runtime: {
      tyr: arms.includes("moflux") ? tyrVersion : null,
      model,
    },
    workload: {
      runs,
      seed,
      durationMs,
      interactiveRps,
      batchRps,
      batchStartMs,
      batchDurationMs,
      jitterFraction,
      interactiveInputChars,
      batchInputChars,
      interactiveMaxOutputTokens,
      batchMaxOutputTokens,
      traceFingerprints: traces.map((entry) => entry.fingerprint),
      retryPolicy: "none",
    },
    policies: {
      static: arms.includes("static") ? { maxConcurrent: staticCap, maxQueue: 0 } : null,
      moflux: arms.includes("moflux") ? {
        maxConcurrent: mofluxMaxConcurrent,
        maxQueue: 0,
        admissionClasses: {
          interactive: { protectedConcurrent: interactiveFloor, maxConcurrent: mofluxMaxConcurrent },
          batch: { protectedConcurrent: batchFloor, maxConcurrent: mofluxMaxConcurrent },
        },
        note: "This first live experiment isolates protected concurrency. It does not enable a Tyr in-flight token budget or Latchflo coordination.",
      } : null,
    },
    budget: {
      ...budget,
      measuredSuccessfulUsageCostUsd,
      note:
        "Measured cost includes recovery probes plus successful workload responses that returned final usage. The conservative pre-run guard reserves the maximum configured recovery probes and assumes every planned request reaches its configured maximum; it does not know account-wide spend.",
    },
    rateLimitIsolation: {
      ...rateLimitIsolation,
      expectedGates: expectedRecoveryGates,
      passed: rateLimitIsolationPassed,
      gates: recoveryGates,
    },
    aggregate: aggregateByArm,
    interpretation: {
      directProviderPressureObserved: directPressure,
      localAdmissionContentionObserved: localContention,
      mofluxAdmissionClassProof: mofluxClassProof,
      rateLimitIsolationPassed,
      conclusiveProviderOverloadComparison:
        caughtError === undefined && directPressure && localContention && mofluxClassProof && rateLimitIsolationPassed,
      inconclusiveReasons,
      warning:
        "Do not claim a provider-overload efficacy result unless conclusiveProviderOverloadComparison is true. A clean run with no direct-provider pressure is compatibility/load evidence, not proof that MoFlux improved behavior under OpenAI overload.",
    },
    runs: allRunResults,
    acceptance: {
      executionCompleted: caughtError === undefined,
      spendGuardPassed: worstCaseUsd <= maxUsd,
      matchedTraceByRun: allRunResults.every((run) =>
        Object.values(run.arms).every((arm) => arm.fingerprint === run.fingerprint),
      ),
      mofluxAdmissionClassProof: mofluxClassProof,
      rateLimitIsolationPassed,
    },
    ...(generatedTyrConfig ? { generatedTyrConfig } : {}),
    ...(caughtError ? { error: caughtError.message } : {}),
  };
  return summary;
}
