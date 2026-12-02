/**
 * openai-overload-calibration-lib.ts — the calibration mode of the OpenAI
 * overload experiment: what a calibration may ask for, what it plans to send
 * and spend, how a stage's requests are sent, what counts as pressure, and
 * the summary a calibration writes.
 *
 * A sustained calibration offers a fixed rate for a fixed time per stage,
 * after a baseline sampled on its own. The legacy burst calibration is in
 * openai-overload-burst-lib.ts.
 */
import { performance } from "node:perf_hooks";
import {
  OPENAI_OVERLOAD_MAX_REQUESTS,
  OPENAI_OVERLOAD_SWEEP_NAME,
  conservativeCallCostUsd,
  summarizeRecords,
} from "./openai-overload-lib.ts";
import type { ProviderCall } from "./openai-overload-provider-lib.ts";
import {
  CALIBRATION_RESPONSE_PLACEHOLDER,
  calibrationSampleRequest,
  recoveryProbeSampleRequest,
  summarizeRateLimitHeadroom,
} from "./openai-overload-recovery-lib.ts";
import type {
  BudgetContext,
  OverloadRecordsSummary,
  OverloadRequest,
  RateLimitIsolation,
  RecoveryGate,
  RequestRecord,
} from "../types/openai.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The rates of a calibration's stages, as given on the command line. */
export function parseCsvPositiveNumbers(value: string, field: string): number[] {
  const parsed = String(value)
    .split(",")
    .map((entry) => Number(entry.trim()));
  if (parsed.length === 0 || parsed.some((entry) => !Number.isFinite(entry) || entry <= 0)) {
    throw new Error(`${field} must be a comma-separated list of positive numbers`);
  }
  return parsed;
}

/** Why a set of calibration records cannot be read as pressure: a failure that is not overload makes the stage say nothing about it. */
export function calibrationInvalidReasons(summary: Pick<OverloadRecordsSummary, "providerOtherFailures" | "gatewayFailures">): string[] {
  const reasons = [];
  if (summary.providerOtherFailures > 0) reasons.push("provider_non_overload_failure");
  if (summary.gatewayFailures > 0) reasons.push("unexpected_gateway_failure");
  return reasons;
}

/** The size of a calibration request. */
export interface CalibrationSample {
  inputChars: number;
  maxOutputTokens: number;
}

/** A sustained calibration's settings, in the order its summary records them. */
export interface SustainedCalibrationSettings {
  strategy: string;
  /** The rate each stage offers. */
  rpsSteps: number[];
  stageMs: number;
  baselineRequests: number;
  baselineRps: number;
  /** A stage whose p95 reaches this many times the baseline's is under pressure. */
  latencyFactor: number;
  /** Below this share of the offered rate, a stage's goodput is noted as a diagnostic. It is never pressure by itself. */
  minThroughputRatio: number;
  /** A response that reports this share of a rate limit left, or less, is a low sample. */
  rateLimitHeadroomRatio: number;
  /** This many low samples in a stage are pressure. */
  rateLimitHeadroomSamples: number;
  stopOnPressure: boolean;
}

/** Refuses a sustained calibration whose settings are outside what a run may ask for. */
export function assertSustainedCalibrationOptions({
  rpsSteps, stageMs, baselineRequests, baselineRps, latencyFactor, minThroughputRatio, rateLimitHeadroomRatio, rateLimitHeadroomSamples,
  inputChars, maxOutputTokens,
}: Omit<SustainedCalibrationSettings, "strategy" | "stopOnPressure"> & CalibrationSample): void {
  for (const [field, value, min, max] of [
    ["--calibration-stage-ms", stageMs, 500, 60_000],
    ["--calibration-baseline-requests", baselineRequests, 5, 200],
    ["--calibration-input-chars", inputChars, 64, 20_000],
    ["--calibration-max-output-tokens", maxOutputTokens, 1, 1_024],
    ["--calibration-rate-limit-headroom-samples", rateLimitHeadroomSamples, 1, 100],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${field} must be an integer from ${min} to ${max}`);
    }
  }
  for (const [field, value, min, max] of [
    ["--calibration-baseline-rps", baselineRps, 0.1, 100],
    ["--latency-factor", latencyFactor, 1, 20],
    ["--calibration-min-throughput-ratio", minThroughputRatio, 0.1, 1],
    ["--calibration-rate-limit-headroom-ratio", rateLimitHeadroomRatio, 0, 1],
  ] as const) {
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${field} must be between ${min} and ${max}`);
    }
  }
  if (rpsSteps.some((rps) => rps > 100)) {
    throw new Error("--calibration-rps-steps values must be <= 100 RPS");
  }
}

/** One stage of a sustained calibration: the rate it offers and the requests that makes. */
export interface StagePlan {
  offeredRps: number;
  requestCount: number;
}

/**
 * What a sustained calibration will send and what that can cost at most: the
 * baseline, every stage, and the most probes the recovery gates may use.
 * Refuses a plan over the experiment's request cap.
 */
export function sustainedCalibrationPlan({
  strategy, rpsSteps, stageMs, baselineRequests, inputChars, maxOutputTokens, rateLimitIsolation, model, mode, pricing, maxUsd,
}: Pick<SustainedCalibrationSettings, "strategy" | "rpsSteps" | "stageMs" | "baselineRequests"> & CalibrationSample & BudgetContext & {
  rateLimitIsolation: RateLimitIsolation;
}) {
  const stagePlans = rpsSteps.map((offeredRps) => ({
    offeredRps,
    requestCount: Math.max(1, Math.round(offeredRps * stageMs / 1_000)),
  }));
  const workloadRequests = baselineRequests + stagePlans.reduce((sum, stage) => sum + stage.requestCount, 0);
  const recoveryGateCount = 1 + stagePlans.length;
  const recoveryProbeBudget = recoveryGateCount * rateLimitIsolation.maxProbes;
  const plannedRequests = workloadRequests + recoveryProbeBudget;
  if (plannedRequests > OPENAI_OVERLOAD_MAX_REQUESTS) {
    throw new Error(`calibration plans up to ${plannedRequests} requests including recovery probes; hard cap is ${OPENAI_OVERLOAD_MAX_REQUESTS}`);
  }

  const sampleRequest = calibrationSampleRequest({ inputChars, maxOutputTokens });
  const recoverySample = recoveryProbeSampleRequest();
  const worstCaseUsd = workloadRequests * conservativeCallCostUsd({
    prompt: sampleRequest.prompt,
    maxOutputTokens,
    pricing,
  }) + recoveryProbeBudget * conservativeCallCostUsd({
    prompt: recoverySample.prompt,
    maxOutputTokens: recoverySample.maxOutputTokens,
    pricing,
  });
  const budget = {
    model,
    mode,
    strategy,
    plannedRequests,
    workloadRequests,
    recoveryProbeBudget,
    pricingUsdPerMillionTokens: pricing,
    worstCaseUsd: +worstCaseUsd.toFixed(6),
    hardRunCapUsd: maxUsd,
  };
  return { stagePlans, sampleRequest, worstCaseUsd, budget };
}

/** The budget a sustained calibration prints before it starts and records in its summary. */
export type SustainedBudget = ReturnType<typeof sustainedCalibrationPlan>["budget"];

/** One paced stage: its requests' records, how long it ran with its last responses, and their summary. */
export interface PacedStage {
  elapsedMs: number;
  records: RequestRecord[];
  summary: OverloadRecordsSummary;
}

/** A baseline's summary that a stage's latencies can be compared with. */
export type UsableBaseline = OverloadRecordsSummary & { ttftMs: { p95: number }; latencyMs: { p95: number } };

/** Refuses a baseline that failed for a reason other than overload, or that has too few successes to compare a stage with. */
export function assertUsableBaseline(summary: OverloadRecordsSummary): asserts summary is UsableBaseline {
  const baselineInvalidReasons = calibrationInvalidReasons(summary);
  if (baselineInvalidReasons.length > 0) {
    throw new Error(
      `Calibration baseline is invalid (${baselineInvalidReasons.join(",")}); fix provider/configuration errors before probing overload.`,
    );
  }
  if (summary.success < 5 || summary.ttftMs.p95 === null || summary.latencyMs.p95 === null) {
    throw new Error("Calibration baseline did not produce enough successful latency samples");
  }
}

/**
 * Reads one stage of a sustained calibration against the baseline: the
 * reasons it counts as pressure, the reasons it cannot be read at all, and
 * the line the runner prints for it.
 */
export function judgeSustainedStage({
  stage, startGate, result, baseline, latencyFactor, minThroughputRatio, rateLimitHeadroomRatio, rateLimitHeadroomSamples,
}: Pick<SustainedCalibrationSettings, "latencyFactor" | "minThroughputRatio" | "rateLimitHeadroomRatio" | "rateLimitHeadroomSamples"> & {
  stage: StagePlan;
  /** The recovery gate the stage started behind. */
  startGate: RecoveryGate;
  result: PacedStage;
  baseline: UsableBaseline;
}) {
  const summary = result.summary;
  const invalid = calibrationInvalidReasons(summary);
  const headroom = summarizeRateLimitHeadroom(result.records, {
    thresholdRatio: rateLimitHeadroomRatio,
  });
  // summarizeRecords() uses the full stage wall clock, including the final drain tail.
  // That makes this ratio useful as a diagnostic, but it must not be used to
  // infer provider saturation: a healthy fixed-duration stage can fall below
  // the threshold simply because the last in-flight requests finish after
  // the offering window closes.
  const achievedGoodputRatio = stage.offeredRps > 0
    ? +(summary.goodputRps / stage.offeredRps).toFixed(4)
    : null;
  const throughputDiagnosticWarnings = [];
  if (
    invalid.length === 0 &&
    achievedGoodputRatio !== null &&
    achievedGoodputRatio < minThroughputRatio
  ) {
    throughputDiagnosticWarnings.push("drain_inclusive_goodput_below_threshold");
  }
  const reasons = [];

  if (summary.provider429s > 0) reasons.push("provider_429");
  if (summary.provider5xx > 0) reasons.push("provider_5xx");
  if (summary.transportFailures > 0) reasons.push("transport_failure");
  if (
    summary.ttftMs.p95 !== null &&
    summary.ttftMs.p95 >= baseline.ttftMs.p95 * latencyFactor
  ) {
    reasons.push("ttft_inflation");
  }
  if (
    summary.latencyMs.p95 !== null &&
    summary.latencyMs.p95 >= baseline.latencyMs.p95 * latencyFactor
  ) {
    reasons.push("latency_inflation");
  }
  if (
    headroom.lowRequestSamples >= rateLimitHeadroomSamples ||
    headroom.lowTokenSamples >= rateLimitHeadroomSamples
  ) {
    reasons.push("rate_limit_headroom");
  }

  const pressured = reasons.length > 0;
  const step = {
    offeredRps: stage.offeredRps,
    requestCount: stage.requestCount,
    startHeadroom: startGate.startHeadroom,
    recoveryProbes: startGate.probes,
    recoveryWaitedMs: startGate.waitedMs,
    elapsedMs: result.elapsedMs,
    achievedGoodputRatio,
    drainInclusiveGoodputRatio: achievedGoodputRatio,
    ...summary,
    rateLimitHeadroom: headroom,
    pressureReasons: reasons,
    throughputDiagnosticWarnings,
    invalidReasons: invalid,
  };
  const line =
    `calibration ${stage.offeredRps} RPS: success=${summary.success}/${summary.offered}, ` +
      `goodput=${summary.goodputRps} RPS (drain-inclusive ratio=${achievedGoodputRatio}), provider429=${summary.provider429s}, ` +
      `ttftP95=${summary.ttftMs.p95 ?? "n/a"}ms` +
      (invalid.length > 0 ? ` INVALID(${invalid.join(",")})` : "") +
      (pressured ? ` PRESSURE(${reasons.join(",")})` : "") +
      (throughputDiagnosticWarnings.length > 0 ? ` DIAGNOSTIC(${throughputDiagnosticWarnings.join(",")})` : "");
  return { step, line };
}

/** One stage's entry in a sustained calibration's summary. */
export type SustainedStep = ReturnType<typeof judgeSustainedStage>["step"];

/** The summary of a sustained calibration that could not start, because the provider's rate limits did not recover for the baseline. */
export function calibrationNotStarted({ generatedAt, model, budget, settings, rateLimitIsolation, recoveryGates, baselineStartGate }: {
  generatedAt: string;
  model: string;
  budget: SustainedBudget;
  settings: SustainedCalibrationSettings;
  rateLimitIsolation: RateLimitIsolation;
  recoveryGates: RecoveryGate[];
  baselineStartGate: RecoveryGate;
}) {
  const {
    strategy, rpsSteps, stageMs, baselineRequests, baselineRps, latencyFactor, minThroughputRatio, rateLimitHeadroomRatio, rateLimitHeadroomSamples, stopOnPressure,
  } = settings;
  return {
    schemaVersion: 1,
    benchmark: OPENAI_OVERLOAD_SWEEP_NAME,
    generatedAt,
    mode: "calibrate",
    purpose: "Bounded sustained direct-provider calibration for selecting a later matched overload workload.",
    runtime: { model },
    budget: {
      ...budget,
      measuredSuccessfulUsageCostUsd: baselineStartGate.measuredSuccessfulUsageCostUsd,
      note: "Measured cost includes recovery probes plus successful workload responses with final usage; the pre-run guard reserves the maximum configured recovery probes.",
    },
    calibration: {
      strategy, rpsSteps, stageMs, baselineRequests, baselineRps, latencyFactor, minThroughputRatio,
      throughputRatioRole: "diagnostic_only_drain_inclusive", rateLimitHeadroomRatio, rateLimitHeadroomSamples, stopOnPressure,
      baseline: null, pressureDetected: false, pressureStepRps: null, invalidCalibration: true,
      invalidReasons: [`rate_limit_recovery_failed:${baselineStartGate.failureReason}`], results: [],
      rateLimitIsolation: { ...rateLimitIsolation, passed: false, gates: recoveryGates },
      note: "Calibration did not start because provider rate-limit headroom could not be restored to the required starting threshold.",
    },
  };
}

/** The summary of a sustained calibration that ran its baseline: every stage it reached, and what they showed. */
export function sustainedCalibrationSummary({
  generatedAt, model, budget, settings, rateLimitIsolation, recoveryGates, baselineStartGate, baseline, stepResults,
  pressureDetected, pressureStepRps, invalidCalibration, invalidReasons,
}: {
  generatedAt: string;
  model: string;
  budget: SustainedBudget;
  settings: SustainedCalibrationSettings;
  rateLimitIsolation: RateLimitIsolation;
  /** The baseline's gate, then one per stage that was reached. */
  recoveryGates: RecoveryGate[];
  baselineStartGate: RecoveryGate;
  baseline: PacedStage;
  stepResults: SustainedStep[];
  pressureDetected: boolean;
  /** The rate of the last stage that showed pressure. */
  pressureStepRps: number | null;
  invalidCalibration: boolean;
  invalidReasons: string[];
}) {
  const {
    strategy, rpsSteps, stageMs, baselineRequests, baselineRps, latencyFactor, minThroughputRatio, rateLimitHeadroomRatio, rateLimitHeadroomSamples, stopOnPressure,
  } = settings;
  const recoveryMeasuredUsd = recoveryGates
    .reduce((sum, gate) => sum + Number(gate.measuredSuccessfulUsageCostUsd ?? 0), 0);
  const actualMeasuredUsd = +(recoveryMeasuredUsd + baseline.summary.measuredSuccessfulUsageCostUsd + stepResults
    .reduce((sum, step) => sum + step.measuredSuccessfulUsageCostUsd, 0))
    .toFixed(8);
  return {
    schemaVersion: 1,
    benchmark: OPENAI_OVERLOAD_SWEEP_NAME,
    generatedAt,
    mode: "calibrate",
    purpose: "Bounded sustained direct-provider calibration for selecting a later matched overload workload.",
    runtime: { model },
    budget: {
      ...budget,
      measuredSuccessfulUsageCostUsd: actualMeasuredUsd,
      note: "Measured cost includes recovery probes plus successful workload responses with final usage; the pre-run guard reserves the maximum configured recovery probes.",
    },
    calibration: {
      strategy,
      rpsSteps,
      stageMs,
      baselineRequests,
      baselineRps,
      latencyFactor,
      minThroughputRatio,
      throughputRatioRole: "diagnostic_only_drain_inclusive",
      rateLimitHeadroomRatio,
      rateLimitHeadroomSamples,
      stopOnPressure,
      baseline: {
        startHeadroom: baselineStartGate.startHeadroom,
        recoveryProbes: baselineStartGate.probes,
        recoveryWaitedMs: baselineStartGate.waitedMs,
        elapsedMs: baseline.elapsedMs,
        ...baseline.summary,
        rateLimitHeadroom: summarizeRateLimitHeadroom(baseline.records, {
          thresholdRatio: rateLimitHeadroomRatio,
        }),
      },
      rateLimitIsolation: {
        ...rateLimitIsolation,
        passed: recoveryGates.length === 1 + stepResults.length && recoveryGates.every((gate) => gate.passed),
        gates: recoveryGates,
      },
      pressureDetected,
      pressureStepRps,
      invalidCalibration,
      invalidReasons: [...new Set(invalidReasons)],
      note: invalidCalibration
        ? "Calibration stopped because non-overload provider failures invalidate pressure inference."
        : pressureDetected
          ? "Use the first pressure RPS as a starting point for a later mixed-workload compare load; calibration itself is not arm-comparison evidence."
          : "No configured sustained-pressure criterion fired. Increase only after reviewing measured spend and provider/account limits.",
      results: stepResults,
    },
  };
}

/** The sender of a sustained calibration's traffic. Every request goes straight to the provider at `directUrl`. */
export function pacedStageSender({ providerRequest, directUrl }: {
  providerRequest: (call: ProviderCall) => Promise<RequestRecord>;
  directUrl: string;
}) {
  /** Offers `offeredRps` for `requestCount` requests on a fixed schedule, and waits for every response. */
  async function runPacedCalibrationStage({ offeredRps, requestCount, sampleRequest, stageLabel }: StagePlan & {
    sampleRequest: OverloadRequest;
    /** What the stage's request ids start with. */
    stageLabel: string;
  }): Promise<PacedStage> {
    const intervalMs = 1_000 / offeredRps;
    const stageStarted = performance.now();
    const promises = Array.from({ length: requestCount }, async (_, index) => {
      const scheduledOffsetMs = index * intervalMs;
      const target = stageStarted + scheduledOffsetMs;
      const waitMs = target - performance.now();
      if (waitMs > 0) await sleep(waitMs);
      const dispatchDelayMs = Math.max(0, performance.now() - target);
      const requestId = `${stageLabel}-${String(index + 1).padStart(5, "0")}`;
      const request = {
        ...sampleRequest,
        requestId,
        prompt: sampleRequest.prompt.replace(CALIBRATION_RESPONSE_PLACEHOLDER, `${requestId}-ok`),
      };
      return providerRequest({
        arm: "direct",
        request,
        url: directUrl,
        identityToken: null,
        run: 1,
        scheduledOffsetMs,
        dispatchDelayMs,
      });
    });
    const records = await Promise.all(promises);
    const elapsedMs = +(performance.now() - stageStarted).toFixed(2);
    return {
      elapsedMs,
      records,
      summary: summarizeRecords(records, elapsedMs),
    };
  }

  return runPacedCalibrationStage;
}
