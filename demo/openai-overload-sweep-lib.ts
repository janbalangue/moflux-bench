/**
 * openai-overload-sweep-lib.ts — the multi-seed sweep over the matched OpenAI
 * overload comparison.
 *
 * `openai-overload-lib.ts` holds one comparison: its trace, its spend guard,
 * its Tyr configuration and its per-arm summary. This file holds what a sweep
 * of comparisons adds: the order the arms run in for each seed, and the
 * aggregate over the per-seed summaries.
 */

import { OPENAI_OVERLOAD_SWEEP_NAME, summarizeArm } from "./openai-overload-lib.ts";
import type { OverloadArmSummary, OverloadRecord } from "../types/openai.ts";

/** One arm's part of a compare run: every request's outcome, and how long the arm ran. */
interface CompareArmRun {
  records: OverloadRecord[];
  elapsedMs?: number | null;
}

/** The one detailed run that a single-seed compare summary carries. */
interface CompareRun {
  seed?: number;
  fingerprint?: string | null;
  /** The order the arms ran in. An older summary leaves it out, and the order of `arms` stands in. */
  armOrder?: string[] | null;
  arms: Record<string, CompareArmRun>;
}

/**
 * A single-seed compare summary, as `demo/openai-overload.ts` writes it and
 * as far as the sweep reads it. The workload's settings, the runtime and the
 * policies are compared between seeds and copied through, so they are not
 * described further.
 */
export interface CompareSummary {
  mode: string;
  benchmark: string;
  generatedAt?: string;
  runtime?: unknown;
  policies?: unknown;
  workload: {
    runs: number;
    seed: number;
    traceFingerprints?: (string | null)[] | null;
    [setting: string]: unknown;
  };
  runs: CompareRun[];
  /** Each arm's summary over the whole run, by arm. */
  aggregate: Record<string, OverloadArmSummary>;
  acceptance: {
    executionCompleted?: boolean;
    matchedTraceByRun?: boolean;
    [check: string]: unknown;
  };
  interpretation: {
    conclusiveProviderOverloadComparison?: boolean;
    rateLimitIsolationPassed?: boolean;
    directProviderPressureObserved?: boolean;
    localAdmissionContentionObserved?: boolean;
    mofluxAdmissionClassProof?: boolean;
    /** Why the seed is not a conclusive comparison, when it is not. */
    inconclusiveReasons?: string[];
    [finding: string]: unknown;
  };
  budget?: {
    hardRunCapUsd?: unknown;
    plannedRequests?: unknown;
    workloadRequests?: unknown;
    recoveryProbeBudget?: unknown;
    worstCaseUsd?: unknown;
    measuredSuccessfulUsageCostUsd?: unknown;
    pricingUsdPerMillionTokens?: unknown;
  } | null;
  rateLimitIsolation?: {
    targetRatio?: unknown;
    expectedGates?: unknown;
    gates?: object[] | null;
  } | null;
}

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

export const OPENAI_OVERLOAD_MULTI_SWEEP_NAME = "openai-live-overload-sweep";
export const OPENAI_OVERLOAD_MULTI_SWEEP_MAX_SEEDS = 8;
export const OPENAI_OVERLOAD_MULTI_SWEEP_DEFAULT_MAX_USD = 1.50;
export const OPENAI_OVERLOAD_MULTI_SWEEP_MAX_USD = 5.00;
export const OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS = Object.freeze([
  Object.freeze(["direct", "static", "moflux"]),
  Object.freeze(["static", "moflux", "direct"]),
  Object.freeze(["moflux", "direct", "static"]),
  Object.freeze(["direct", "moflux", "static"]),
  Object.freeze(["static", "direct", "moflux"]),
  Object.freeze(["moflux", "static", "direct"]),
]);

export function counterbalancedArmOrderForSeed(seed: number): string[] {
  if (!Number.isSafeInteger(seed) || seed < 1) {
    throw new Error("counterbalanced arm order requires a positive integer seed");
  }
  return [...OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS[(seed - 1) % OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS.length]];
}

function median(values: readonly unknown[]): number | null {
  const finite = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const middle = Math.floor(finite.length / 2);
  const value = finite.length % 2 === 1
    ? finite[middle]
    : (finite[middle - 1] + finite[middle]) / 2;
  return +value.toFixed(4);
}

function spread(values: readonly unknown[]): { samples: number; median: number | null; min: number | null; max: number | null } {
  const finite = values.filter(isFiniteNumber);
  if (finite.length === 0) return { samples: 0, median: null, min: null, max: null };
  return {
    samples: finite.length,
    median: median(finite),
    min: +Math.min(...finite).toFixed(4),
    max: +Math.max(...finite).toFixed(4),
  };
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The settings two seeds must share to count as the same workload. They are compared and copied, never computed with. */
interface WorkloadIdentity {
  durationMs: unknown;
  interactiveRps: unknown;
  batchRps: unknown;
  batchStartMs: unknown;
  batchDurationMs: unknown;
  jitterFraction: unknown;
  interactiveInputChars: unknown;
  batchInputChars: unknown;
  interactiveMaxOutputTokens: unknown;
  batchMaxOutputTokens: unknown;
  retryPolicy: unknown;
}

function compareWorkloadIdentity(summary: CompareSummary): WorkloadIdentity {
  const workload: Record<string, unknown> = summary?.workload ?? {};
  return {
    durationMs: workload.durationMs,
    interactiveRps: workload.interactiveRps,
    batchRps: workload.batchRps,
    batchStartMs: workload.batchStartMs,
    batchDurationMs: workload.batchDurationMs,
    jitterFraction: workload.jitterFraction,
    interactiveInputChars: workload.interactiveInputChars,
    batchInputChars: workload.batchInputChars,
    interactiveMaxOutputTokens: workload.interactiveMaxOutputTokens,
    batchMaxOutputTokens: workload.batchMaxOutputTokens,
    retryPolicy: workload.retryPolicy,
  };
}

function summaryArms(summary: CompareSummary): string[] {
  return Object.keys(summary?.aggregate ?? {});
}

function sameArmSet(left: readonly string[], right: readonly string[]): boolean {
  return sameJson([...left].sort(), [...right].sort());
}

function summaryArmOrder(summary: CompareSummary): string[] {
  const aggregateArms = summaryArms(summary);
  const declared = summary?.runs?.[0]?.armOrder;
  const order = Array.isArray(declared) && declared.length > 0
    ? [...declared]
    : Object.keys(summary?.runs?.[0]?.arms ?? {});
  if (order.length !== aggregateArms.length || new Set(order).size !== order.length || !sameArmSet(order, aggregateArms)) {
    throw new Error(`seed ${summary?.workload?.seed ?? "?"} armOrder does not match aggregate arm set`);
  }
  return order;
}

function armPositionSummary(summaries: readonly CompareSummary[], arms: readonly string[]) {
  const positionCounts = Object.fromEntries(arms.map((arm): [string, number[]] => [arm, Array<number>(arms.length).fill(0)]));
  const schedule = summaries
    .map((summary) => ({ seed: summary.workload.seed, armOrder: summaryArmOrder(summary) }))
    .sort((left, right) => left.seed - right.seed);
  for (const entry of schedule) {
    entry.armOrder.forEach((arm, index) => { positionCounts[arm][index] += 1; });
  }
  const allArmsSeenInEveryPosition = arms.every((arm) => positionCounts[arm].every((count) => count > 0));
  const positionCountSpreadWithinOne = arms.every((arm) => {
    const counts = positionCounts[arm];
    return Math.max(...counts) - Math.min(...counts) <= 1;
  });
  return {
    strategy: "six-permutation-by-seed",
    cycleLength: OPENAI_OVERLOAD_COUNTERBALANCED_ARM_ORDERS.length,
    schedule,
    positionCounts,
    allArmsSeenInEveryPosition,
    positionCountSpreadWithinOne,
    counterbalanced: allArmsSeenInEveryPosition && positionCountSpreadWithinOne,
  };
}

function requireSingleCompareSummary(summary: CompareSummary, index: number): void {
  const label = `summary[${index}]`;
  if (!summary || typeof summary !== "object") throw new Error(`${label} must be an object`);
  if (summary.mode !== "compare") throw new Error(`${label} must have mode=compare`);
  if (summary.benchmark !== OPENAI_OVERLOAD_SWEEP_NAME) {
    throw new Error(`${label} must have benchmark=${OPENAI_OVERLOAD_SWEEP_NAME}`);
  }
  if (summary.workload?.runs !== 1) throw new Error(`${label} must contain exactly one compare run`);
  if (!Number.isSafeInteger(summary.workload?.seed) || summary.workload.seed < 1) {
    throw new Error(`${label} must contain a positive integer workload.seed`);
  }
  if (!Array.isArray(summary.runs) || summary.runs.length !== 1) {
    throw new Error(`${label} must contain exactly one detailed run`);
  }
  if (summary.runs[0]?.seed !== summary.workload.seed) {
    throw new Error(`${label} detailed run seed does not match workload.seed`);
  }
  if (summary.acceptance?.executionCompleted !== true) {
    throw new Error(`${label} did not complete execution`);
  }
  if (summary.acceptance?.matchedTraceByRun !== true) {
    throw new Error(`${label} did not preserve a matched trace across arms`);
  }
  if (summary.interpretation?.conclusiveProviderOverloadComparison !== true) {
    throw new Error(`${label} is not a conclusive provider-overload comparison`);
  }
  if (summary.interpretation?.rateLimitIsolationPassed !== true) {
    throw new Error(`${label} did not pass rate-limit isolation`);
  }
  const arms = summaryArms(summary);
  if (arms.length === 0) throw new Error(`${label} has no aggregate arms`);
  for (const arm of arms) {
    if (!summary.runs[0]?.arms?.[arm] || !Array.isArray(summary.runs[0].arms[arm].records)) {
      throw new Error(`${label} is missing raw records for arm ${arm}`);
    }
  }
}

export function aggregateOpenAiOverloadCompareSummaries(
  summaries: CompareSummary[],
  { sourceFiles = [] }: { sourceFiles?: readonly (string | null | undefined)[] } = {},
) {
  if (!Array.isArray(summaries) || summaries.length === 0) {
    throw new Error("at least one compare summary is required");
  }
  summaries.forEach(requireSingleCompareSummary);

  const first = summaries[0];
  const workloadIdentity = compareWorkloadIdentity(first);
  const arms = summaryArms(first);
  const runtime = first.runtime;
  const policies = first.policies;
  const rateLimitTargetRatio = first.rateLimitIsolation?.targetRatio;

  for (let index = 1; index < summaries.length; index += 1) {
    const summary = summaries[index];
    if (!sameJson(compareWorkloadIdentity(summary), workloadIdentity)) {
      throw new Error(`summary[${index}] workload configuration differs from summary[0]`);
    }
    if (!sameJson(summary.runtime, runtime)) {
      throw new Error(`summary[${index}] runtime differs from summary[0]`);
    }
    if (!sameJson(summary.policies, policies)) {
      throw new Error(`summary[${index}] policies differ from summary[0]`);
    }
    if (!sameArmSet(summaryArms(summary), arms)) {
      throw new Error(`summary[${index}] arm set differs from summary[0]`);
    }
    if (summary.rateLimitIsolation?.targetRatio !== rateLimitTargetRatio) {
      throw new Error(`summary[${index}] rate-limit start target differs from summary[0]`);
    }
  }

  const seeds = summaries.map((summary) => summary.workload.seed);
  if (new Set(seeds).size !== seeds.length) throw new Error("compare sweep contains duplicate seeds");

  const aggregate: Record<string, OverloadArmSummary> = {};
  for (const arm of arms) {
    const records = summaries.flatMap((summary) => summary.runs[0].arms[arm].records);
    const elapsedMs = summaries.reduce(
      (sum, summary) => sum + Number(summary.runs[0].arms[arm].elapsedMs ?? 0),
      0,
    );
    aggregate[arm] = summarizeArm(records, elapsedMs);
  }

  const pairedSeedResults = summaries
    .map((summary) => {
      const direct = summary.aggregate.direct ?? null;
      const staticArm = summary.aggregate.static ?? null;
      const moflux = summary.aggregate.moflux ?? null;
      const staticInteractive = staticArm?.classes?.interactive ?? null;
      const mofluxInteractive = moflux?.classes?.interactive ?? null;
      const staticBatch = staticArm?.classes?.batch ?? null;
      const mofluxBatch = moflux?.classes?.batch ?? null;
      const armOrder = summaryArmOrder(summary);
      return {
        seed: summary.workload.seed,
        traceFingerprint: summary.workload.traceFingerprints?.[0] ?? summary.runs[0].fingerprint ?? null,
        armOrder,
        armPositions: Object.fromEntries(armOrder.map((arm, index) => [arm, index + 1])),
        conclusive: summary.interpretation.conclusiveProviderOverloadComparison === true,
        directProvider429s: direct?.provider429s ?? null,
        staticProvider429s: staticArm?.provider429s ?? null,
        mofluxProvider429s: moflux?.provider429s ?? null,
        directInteractiveSuccessRate: direct?.classes?.interactive?.successRate ?? null,
        staticInteractiveSuccessRate: staticInteractive?.successRate ?? null,
        mofluxInteractiveSuccessRate: mofluxInteractive?.successRate ?? null,
        staticBatchSuccessRate: staticBatch?.successRate ?? null,
        mofluxBatchSuccessRate: mofluxBatch?.successRate ?? null,
        interactiveSuccessAdvantagePp:
          staticInteractive && mofluxInteractive
            ? +((mofluxInteractive.successRate - staticInteractive.successRate) * 100).toFixed(4)
            : null,
        batchSuccessDeltaPp:
          staticBatch && mofluxBatch
            ? +((mofluxBatch.successRate - staticBatch.successRate) * 100).toFixed(4)
            : null,
        overallSuccessDeltaPp:
          staticArm && moflux
            ? +((moflux.successRate - staticArm.successRate) * 100).toFixed(4)
            : null,
        interactiveTtftP95DeltaMs:
          isFiniteNumber(mofluxInteractive?.ttftMs?.p95) && isFiniteNumber(staticInteractive?.ttftMs?.p95)
            ? +(mofluxInteractive.ttftMs.p95 - staticInteractive.ttftMs.p95).toFixed(2)
            : null,
        interactiveLatencyP95DeltaMs:
          isFiniteNumber(mofluxInteractive?.latencyMs?.p95) && isFiniteNumber(staticInteractive?.latencyMs?.p95)
            ? +(mofluxInteractive.latencyMs.p95 - staticInteractive.latencyMs.p95).toFixed(2)
            : null,
      };
    })
    .sort((left, right) => left.seed - right.seed);

  const allConclusive = summaries.every(
    (summary) => summary.interpretation.conclusiveProviderOverloadComparison === true,
  );
  const allRateLimitIsolationPassed = summaries.every(
    (summary) => summary.interpretation.rateLimitIsolationPassed === true,
  );
  const directPressureEverySeed = summaries.every(
    (summary) => summary.interpretation.directProviderPressureObserved === true,
  );
  const localAdmissionContentionEverySeed = summaries.every(
    (summary) => summary.interpretation.localAdmissionContentionObserved === true,
  );
  const mofluxAdmissionClassProofEverySeed = summaries.every(
    (summary) => summary.interpretation.mofluxAdmissionClassProof === true,
  );
  const controlledProvider429FreeEverySeed = summaries.every((summary) =>
    (summary.aggregate.static?.provider429s ?? 0) === 0 &&
    (summary.aggregate.moflux?.provider429s ?? 0) === 0,
  );
  const mofluxInteractiveAdvantageEverySeed = pairedSeedResults.every(
    (entry) => isFiniteNumber(entry.interactiveSuccessAdvantagePp) && entry.interactiveSuccessAdvantagePp > 0,
  );

  const armOrdering = armPositionSummary(summaries, arms);

  const recoveryGates = summaries.flatMap((summary) =>
    (summary.rateLimitIsolation?.gates ?? []).map((gate) => ({
      seed: summary.workload.seed,
      ...gate,
    })),
  );

  const total = (selector: (summary: CompareSummary) => unknown) => +summaries.reduce((sum, summary) => sum + Number(selector(summary) ?? 0), 0).toFixed(8);
  const sourceEntries = summaries
    .map((summary, index) => ({
      seed: summary.workload.seed,
      file: sourceFiles[index] ?? null,
      traceFingerprint: summary.workload.traceFingerprints?.[0] ?? null,
    }))
    .sort((left, right) => left.seed - right.seed);

  return {
    schemaVersion: 1,
    benchmark: OPENAI_OVERLOAD_MULTI_SWEEP_NAME,
    generatedAt: new Date().toISOString(),
    mode: "sweep",
    purpose:
      "Sequential matched real-OpenAI overload comparisons aggregated across independently guarded, rate-limit-isolated seeds. Each seed replays one immutable trace through direct OpenAI, an undifferentiated static cap, and Tyr protected admission classes.",
    runtime,
    workload: {
      ...workloadIdentity,
      seedCount: seeds.length,
      seeds: [...seeds].sort((a, b) => a - b),
      traceFingerprints: sourceEntries.map(({ seed, traceFingerprint }) => ({ seed, traceFingerprint })),
    },
    policies,
    experimentalDesign: {
      armOrdering,
    },
    budget: {
      seedCount: summaries.length,
      perSeedHardRunCapUsd: first.budget?.hardRunCapUsd ?? null,
      totalPlannedRequests: total((summary) => summary.budget?.plannedRequests),
      totalWorkloadRequests: total((summary) => summary.budget?.workloadRequests),
      totalRecoveryProbeBudget: total((summary) => summary.budget?.recoveryProbeBudget),
      totalWorstCaseUsd: total((summary) => summary.budget?.worstCaseUsd),
      measuredSuccessfulUsageCostUsd: total((summary) => summary.budget?.measuredSuccessfulUsageCostUsd),
      pricingUsdPerMillionTokens: first.budget?.pricingUsdPerMillionTokens ?? null,
      note:
        "Every seed was admitted through the original per-invocation request and spend guards before execution. Totals here are aggregate reporting, not a replacement for the per-seed guards.",
    },
    rateLimitIsolation: {
      targetRatio: rateLimitTargetRatio,
      passed: allRateLimitIsolationPassed,
      expectedGates: summaries.reduce((sum, summary) => sum + Number(summary.rateLimitIsolation?.expectedGates ?? 0), 0),
      gates: recoveryGates,
    },
    aggregate,
    pairedSeedResults,
    pairedSummary: {
      interactiveSuccessAdvantagePp: spread(pairedSeedResults.map((entry) => entry.interactiveSuccessAdvantagePp)),
      batchSuccessDeltaPp: spread(pairedSeedResults.map((entry) => entry.batchSuccessDeltaPp)),
      overallSuccessDeltaPp: spread(pairedSeedResults.map((entry) => entry.overallSuccessDeltaPp)),
      interactiveTtftP95DeltaMs: spread(pairedSeedResults.map((entry) => entry.interactiveTtftP95DeltaMs)),
      interactiveLatencyP95DeltaMs: spread(pairedSeedResults.map((entry) => entry.interactiveLatencyP95DeltaMs)),
    },
    validation: {
      allConclusive,
      allRateLimitIsolationPassed,
      directPressureEverySeed,
      localAdmissionContentionEverySeed,
      mofluxAdmissionClassProofEverySeed,
      controlledProvider429FreeEverySeed,
      mofluxInteractiveAdvantageEverySeed,
      counterbalancedArmOrdering: armOrdering.counterbalanced,
      sameWorkloadRuntimePolicies: true,
    },
    interpretation: {
      conclusiveProviderOverloadSweep:
        allConclusive && allRateLimitIsolationPassed && directPressureEverySeed &&
        localAdmissionContentionEverySeed && mofluxAdmissionClassProofEverySeed &&
        armOrdering.counterbalanced,
      warning:
        "Publish workload-priority claims from paired seed behavior and pooled logical outcomes only when the sweep is counterbalanced. The sweep does not exercise Latchflo fleet coordination or Tyr in-flight token-budget admission.",
    },
    seeds: summaries
      .map((summary) => ({
        seed: summary.workload.seed,
        generatedAt: summary.generatedAt,
        traceFingerprint: summary.workload.traceFingerprints?.[0] ?? null,
        armOrder: summaryArmOrder(summary),
        aggregate: summary.aggregate,
        interpretation: summary.interpretation,
        acceptance: summary.acceptance,
      }))
      .sort((left, right) => left.seed - right.seed),
    sources: sourceEntries,
  };
}
