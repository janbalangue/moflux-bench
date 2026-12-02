/**
 * openai-overload-burst-lib.ts — the legacy burst calibration of the OpenAI
 * overload experiment, kept for backward compatibility: a fixed number of
 * requests at each concurrency, with no baseline of its own and no recovery
 * gate between steps.
 */
import { performance } from "node:perf_hooks";
import {
  OPENAI_OVERLOAD_MAX_REQUESTS,
  OPENAI_OVERLOAD_SWEEP_NAME,
  conservativeCallCostUsd,
} from "./openai-overload-lib.ts";
import type { CalibrationSample } from "./openai-overload-calibration-lib.ts";
import type { ProviderCall } from "./openai-overload-provider-lib.ts";
import { CALIBRATION_RESPONSE_PLACEHOLDER, calibrationSampleRequest } from "./openai-overload-recovery-lib.ts";
import type { BudgetContext, OverloadRecordsSummary, OverloadRequest, RequestRecord } from "../types/openai.ts";

/** The concurrency of each step, as given on the command line. */
export function parseCsvIntegers(value: string, field: string): number[] {
  const parsed = String(value)
    .split(",")
    .map((entry) => Number(entry.trim()));
  if (parsed.length === 0 || parsed.some((entry) => !Number.isSafeInteger(entry) || entry < 1)) {
    throw new Error(`${field} must be a comma-separated list of positive integers`);
  }
  return parsed;
}

/** Refuses a burst calibration whose settings are outside what a run may ask for. */
export function assertBurstCalibrationOptions({ requestsPerWorker, inputChars, maxOutputTokens, latencyFactor }: CalibrationSample & {
  requestsPerWorker: number;
  latencyFactor: number;
}): void {
  for (const [field, value, min, max] of [
    ["--calibration-requests-per-worker", requestsPerWorker, 1, 20],
    ["--calibration-input-chars", inputChars, 64, 20_000],
    ["--calibration-max-output-tokens", maxOutputTokens, 1, 1_024],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${field} must be an integer from ${min} to ${max}`);
    }
  }
  if (!Number.isFinite(latencyFactor) || latencyFactor < 1) {
    throw new Error("--latency-factor must be >= 1");
  }
}

/** What a burst calibration will send and what that can cost at most. Refuses a plan over the experiment's request cap. */
export function burstCalibrationPlan({ steps, requestsPerWorker, inputChars, maxOutputTokens, model, mode, pricing, maxUsd }: CalibrationSample & BudgetContext & {
  /** The concurrency of each step. */
  steps: number[];
  requestsPerWorker: number;
}) {
  const plannedRequests = steps.reduce((sum, concurrency) => sum + concurrency * requestsPerWorker, 0);
  if (plannedRequests > OPENAI_OVERLOAD_MAX_REQUESTS) {
    throw new Error(`calibration plans ${plannedRequests} requests; hard cap is ${OPENAI_OVERLOAD_MAX_REQUESTS}`);
  }
  const sampleRequest = calibrationSampleRequest({ inputChars, maxOutputTokens });
  const worstCaseUsd = steps.reduce(
    (sum, concurrency) => sum + concurrency * requestsPerWorker * conservativeCallCostUsd({
      prompt: sampleRequest.prompt,
      maxOutputTokens,
      pricing,
    }),
    0,
  );
  const budget = {
    model,
    mode,
    strategy: "burst",
    plannedRequests,
    pricingUsdPerMillionTokens: pricing,
    worstCaseUsd: +worstCaseUsd.toFixed(6),
    hardRunCapUsd: maxUsd,
  };
  return { sampleRequest, worstCaseUsd, budget };
}

/** The budget a burst calibration prints before it starts and records in its summary. */
export type BurstBudget = ReturnType<typeof burstCalibrationPlan>["budget"];

/** The sender of a burst calibration's traffic. Every request goes straight to the provider at `directUrl`. */
export function burstStepSender({ providerRequest, directUrl }: {
  providerRequest: (call: ProviderCall) => Promise<RequestRecord>;
  directUrl: string;
}) {
  /** Sends `concurrency` times `requestsPerWorker` requests, `concurrency` at a time: each worker starts its next request as soon as its last one returns. */
  return async function runBurstStep({ concurrency, requestsPerWorker, sampleRequest }: {
    concurrency: number;
    requestsPerWorker: number;
    sampleRequest: OverloadRequest;
  }) {
    let next = 0;
    const count = concurrency * requestsPerWorker;
    const records: RequestRecord[] = [];
    const stepStarted = performance.now();
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = next;
        next += 1;
        if (index >= count) return;
        const request = {
          ...sampleRequest,
          requestId: `c${concurrency}-${String(index + 1).padStart(4, "0")}`,
          prompt: sampleRequest.prompt.replace(CALIBRATION_RESPONSE_PLACEHOLDER, `c${concurrency}-${index + 1}-ok`),
        };
        records.push(await providerRequest({
          arm: "direct",
          request,
          url: directUrl,
          identityToken: null,
          run: 1,
          scheduledOffsetMs: 0,
          dispatchDelayMs: 0,
        }));
      }
    });
    await Promise.all(workers);
    const elapsedMs = performance.now() - stepStarted;
    return { records, elapsedMs };
  };
}

/**
 * Why a burst step counts as pressure. Its p95 time to first token is
 * compared with that of the first step that had one, and never for the first
 * concurrency itself.
 */
export function burstPressureReasons({ summary, baselineP95, concurrency, steps, latencyFactor }: {
  summary: OverloadRecordsSummary;
  baselineP95: number | null;
  concurrency: number;
  steps: readonly number[];
  latencyFactor: number;
}) {
  const reasons = [];
  if (summary.provider429s > 0) reasons.push("provider_429");
  if (summary.provider5xx > 0) reasons.push("provider_5xx");
  if (summary.transportFailures > 0) reasons.push("transport_failure");
  if (
    baselineP95 !== null &&
    summary.ttftMs.p95 !== null &&
    concurrency > steps[0] &&
    summary.ttftMs.p95 >= baselineP95 * latencyFactor
  ) {
    reasons.push("ttft_inflation");
  }
  return reasons;
}

/** One step's entry in a burst calibration's summary. */
export type BurstStep = OverloadRecordsSummary & { concurrency: number; elapsedMs: number; pressureReasons: string[] };

/** The summary of a burst calibration. */
export function burstCalibrationSummary({
  generatedAt, model, budget, steps, requestsPerWorker, latencyFactor, stopOnPressure, baselineP95, pressureDetected, pressureStep, stepResults,
}: {
  generatedAt: string;
  model: string;
  budget: BurstBudget;
  steps: number[];
  requestsPerWorker: number;
  latencyFactor: number;
  stopOnPressure: boolean;
  /** The p95 time to first token of the first step that had one. */
  baselineP95: number | null;
  pressureDetected: boolean;
  /** The concurrency of the last step that showed pressure. */
  pressureStep: number | null;
  stepResults: BurstStep[];
}) {
  const actualMeasuredUsd = +stepResults
    .reduce((sum, step) => sum + step.measuredSuccessfulUsageCostUsd, 0)
    .toFixed(8);
  return {
    schemaVersion: 1,
    benchmark: OPENAI_OVERLOAD_SWEEP_NAME,
    generatedAt,
    mode: "calibrate",
    purpose: "Legacy bounded direct-provider concurrent-burst calibration retained for backward compatibility.",
    runtime: { model },
    budget: {
      ...budget,
      measuredSuccessfulUsageCostUsd: actualMeasuredUsd,
      note: "Measured cost includes only successful responses with final usage; the pre-run guard assumes every planned request reaches maximum usage.",
    },
    calibration: {
      strategy: "burst",
      steps,
      requestsPerWorker,
      latencyFactor,
      stopOnPressure,
      baselineTtftP95Ms: baselineP95,
      pressureDetected,
      pressureStep,
      note: pressureDetected
        ? "Legacy burst calibration found a pressure signal; sustained calibration is preferred for selecting compare load."
        : "Legacy burst calibration found no pressure signal; sustained calibration is preferred before increasing concurrency further.",
      results: stepResults,
    },
  };
}
