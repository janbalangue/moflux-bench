import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import {
  assertSustainedCalibrationOptions,
  assertUsableBaseline,
  calibrationInvalidReasons,
  calibrationNotStarted,
  judgeSustainedStage,
  pacedStageSender,
  parseCsvPositiveNumbers,
  sustainedCalibrationPlan,
  sustainedCalibrationSummary,
} from "../demo/openai-overload-calibration-lib.ts";
import type { PacedStage, SustainedCalibrationSettings, UsableBaseline } from "../demo/openai-overload-calibration-lib.ts";
import { summarizeRecords } from "../demo/openai-overload-lib.ts";
import { calibrationSampleRequest } from "../demo/openai-overload-recovery-lib.ts";
import type { OverloadRecordsSummary, RateLimitHeaders, RequestRecord } from "../types/openai.ts";
import { HEALTHY, PRICING, failedRecord, gateOf, okRecord, rejected429, scriptedSender, summaryOf } from "./openai-overload-support.ts";

// Every expected value, message and printed line here was recorded from the code as it stood in the JavaScript openai-overload script at v0.54.0.

const SETTINGS: SustainedCalibrationSettings = {
  strategy: "sustained", rpsSteps: [10, 20, 30, 40], stageMs: 10_000, baselineRequests: 24, baselineRps: 4, latencyFactor: 2, minThroughputRatio: 0.85,
  rateLimitHeadroomRatio: 0.05, rateLimitHeadroomSamples: 3, stopOnPressure: true,
};
const SAMPLE = { inputChars: 128, maxOutputTokens: 8 };
const ISOLATION = { targetRatio: 0.99, timeoutMs: 120_000, maxProbes: 6 };
const CONTEXT = { model: "gpt-5.6-luna", mode: "calibrate", pricing: PRICING, maxUsd: 0.18 };
const NOTE = "Measured cost includes recovery probes plus successful workload responses with final usage; the pre-run guard reserves the maximum configured recovery probes.";
const PURPOSE = "Bounded sustained direct-provider calibration for selecting a later matched overload workload.";
const BUDGET = sustainedCalibrationPlan({ ...SETTINGS, ...SAMPLE, rateLimitIsolation: ISOLATION, ...CONTEXT }).budget;

/** A baseline to compare with: 25 ms to the first token and 40 ms in all, at the 95th percentile. */
function baselineOf(change: Partial<OverloadRecordsSummary> = {}): UsableBaseline {
  const summary = summaryOf(change);
  assertUsableBaseline(summary);
  return summary;
}
const stageOf = (summary: OverloadRecordsSummary, records: RequestRecord[] = []): PacedStage => ({ elapsedMs: 512.25, records, summary });
const judged = (summary: Partial<OverloadRecordsSummary>, change: Partial<Parameters<typeof judgeSustainedStage>[0]> = {}) => judgeSustainedStage({
  stage: { offeredRps: 20, requestCount: 10 }, startGate: gateOf(), result: stageOf(summaryOf({ goodputRps: 19, ...summary })), baseline: baselineOf(),
  latencyFactor: 2, minThroughputRatio: 0.85, rateLimitHeadroomRatio: 0.05, rateLimitHeadroomSamples: 3, ...change,
});
/** Records that each report `remaining` of 100 requests left. */
const reporting = (...remaining: number[]): RequestRecord[] => remaining.map((left) => {
  const rateLimit: RateLimitHeaders = { ...HEALTHY, remainingRequests: String(left) };
  return { ...okRecord({ arm: "direct", request: calibrationSampleRequest(SAMPLE), url: "", identityToken: null, run: 1, scheduledOffsetMs: 0, dispatchDelayMs: 0 }), rateLimit };
});

describe("parseCsvPositiveNumbers", () => {
  test("reads a list of positive numbers", () => {
    for (const [value, expected] of [["10,20,30,40", [10, 20, 30, 40]], ["2.5", [2.5]], [" 4 , 0.5 ", [4, 0.5]], ["1e3,0x10,007", [1000, 16, 7]]] as const) {
      assert.deepEqual(parseCsvPositiveNumbers(value, "--calibration-rps-steps"), expected);
    }
  });

  test("refuses a list with anything else in it, under the option's name", () => {
    for (const value of ["", "0", "-1", "fast", "1,,2", "1,2,", "Infinity", " "]) {
      assert.throws(() => parseCsvPositiveNumbers(value, "--calibration-rps-steps"), { message: "--calibration-rps-steps must be a comma-separated list of positive numbers" }, JSON.stringify(value));
    }
    assert.throws(() => parseCsvPositiveNumbers("x", "--other"), { message: "--other must be a comma-separated list of positive numbers" });
  });
});

describe("calibrationInvalidReasons", () => {
  test("a failure that is not overload makes a stage unreadable, and so does one from a gateway", () => {
    assert.deepEqual(calibrationInvalidReasons(summaryOf()), []);
    assert.deepEqual(calibrationInvalidReasons(summaryOf({ providerOtherFailures: 1 })), ["provider_non_overload_failure"]);
    assert.deepEqual(calibrationInvalidReasons(summaryOf({ gatewayFailures: 2 })), ["unexpected_gateway_failure"]);
    assert.deepEqual(calibrationInvalidReasons(summaryOf({ providerOtherFailures: 3, gatewayFailures: 1 })), ["provider_non_overload_failure", "unexpected_gateway_failure"]);
  });

  test("overload itself does not", () => {
    assert.deepEqual(calibrationInvalidReasons(summaryOf({ provider429s: 5, provider5xx: 2, transportFailures: 1, failures: 8, success: 2 })), []);
  });
});

describe("assertSustainedCalibrationOptions", () => {
  const check = (change: Partial<SustainedCalibrationSettings & typeof SAMPLE>) => () => assertSustainedCalibrationOptions({ ...SETTINGS, ...SAMPLE, ...change });

  test("accepts the defaults and every limit itself", () => {
    check({})();
    for (const change of [{ stageMs: 500 }, { stageMs: 60_000 }, { baselineRequests: 5 }, { baselineRequests: 200 }, { inputChars: 64 }, { inputChars: 20_000 }, { maxOutputTokens: 1 }, { maxOutputTokens: 1024 },
      { rateLimitHeadroomSamples: 1 }, { rateLimitHeadroomSamples: 100 }, { baselineRps: 0.1 }, { baselineRps: 100 }, { latencyFactor: 1 }, { latencyFactor: 20 }, { minThroughputRatio: 0.1 }, { minThroughputRatio: 1 },
      { rateLimitHeadroomRatio: 0 }, { rateLimitHeadroomRatio: 1 }, { rpsSteps: [100, 0.01] }]) check(change)();
  });

  test("refuses a whole-number setting outside its range, or one that is not whole", () => {
    for (const [field, option, low, high] of [["stageMs", "--calibration-stage-ms", 500, 60_000], ["baselineRequests", "--calibration-baseline-requests", 5, 200],
      ["inputChars", "--calibration-input-chars", 64, 20_000], ["maxOutputTokens", "--calibration-max-output-tokens", 1, 1024],
      ["rateLimitHeadroomSamples", "--calibration-rate-limit-headroom-samples", 1, 100]] as const) {
      for (const value of [low - 1, high + 1, low + 0.5, NaN]) assert.throws(check({ [field]: value }), { message: `${option} must be an integer from ${low} to ${high}` }, `${field} ${value}`);
    }
  });

  test("refuses a rate, a factor or a share outside its range", () => {
    for (const [field, option, low, high] of [["baselineRps", "--calibration-baseline-rps", 0.1, 100], ["latencyFactor", "--latency-factor", 1, 20],
      ["minThroughputRatio", "--calibration-min-throughput-ratio", 0.1, 1], ["rateLimitHeadroomRatio", "--calibration-rate-limit-headroom-ratio", 0, 1]] as const) {
      for (const value of [low - 0.01, high + 0.01, NaN]) assert.throws(check({ [field]: value }), { message: `${option} must be between ${low} and ${high}` }, `${field} ${value}`);
    }
  });

  test("refuses a stage over 100 requests a second, after everything else", () => {
    assert.throws(check({ rpsSteps: [10, 100.5] }), { message: "--calibration-rps-steps values must be <= 100 RPS" });
    assert.throws(check({ rpsSteps: [101], stageMs: 1, latencyFactor: 0 }), { message: "--calibration-stage-ms must be an integer from 500 to 60000" });
    assert.throws(check({ rpsSteps: [101], latencyFactor: 0 }), { message: "--latency-factor must be between 1 and 20" });
  });
});

describe("sustainedCalibrationPlan", () => {
  test("plans the baseline, every stage and the most probes the gates may use", () => {
    const plan = sustainedCalibrationPlan({ ...SETTINGS, ...SAMPLE, rateLimitIsolation: ISOLATION, ...CONTEXT });
    assert.deepEqual(plan.stagePlans, [{ offeredRps: 10, requestCount: 100 }, { offeredRps: 20, requestCount: 200 }, { offeredRps: 30, requestCount: 300 }, { offeredRps: 40, requestCount: 400 }]);
    assert.deepEqual(plan.sampleRequest, calibrationSampleRequest(SAMPLE));
    assert.equal(plan.worstCaseUsd, 0.0908676);
    assert.deepEqual(Object.entries(plan.budget), [
      ["model", "gpt-5.6-luna"], ["mode", "calibrate"], ["strategy", "sustained"], ["plannedRequests", 1054], ["workloadRequests", 1024], ["recoveryProbeBudget", 30],
      ["pricingUsdPerMillionTokens", PRICING], ["worstCaseUsd", 0.090868], ["hardRunCapUsd", 0.18],
    ]);
  });

  test("a stage is at least one request, and a part of one rounds to the nearest", () => {
    const plan = sustainedCalibrationPlan({ ...SETTINGS, rpsSteps: [2.5, 0.4, 7], stageMs: 500, baselineRequests: 5, inputChars: 80, maxOutputTokens: 8, rateLimitIsolation: { ...ISOLATION, maxProbes: 2 }, ...CONTEXT });
    assert.deepEqual(plan.stagePlans, [{ offeredRps: 2.5, requestCount: 1 }, { offeredRps: 0.4, requestCount: 1 }, { offeredRps: 7, requestCount: 4 }]);
    assert.equal(plan.worstCaseUsd, 0.0015162);
    assert.deepEqual(plan.budget, { model: "gpt-5.6-luna", mode: "calibrate", strategy: "sustained", plannedRequests: 19, workloadRequests: 11, recoveryProbeBudget: 8,
      pricingUsdPerMillionTokens: PRICING, worstCaseUsd: 0.001516, hardRunCapUsd: 0.18 });
  });

  test("the budget carries the strategy, the mode, the model and the cap it was given", () => {
    const plan = sustainedCalibrationPlan({ ...SETTINGS, strategy: "named", ...SAMPLE, rateLimitIsolation: ISOLATION, model: "another", mode: "other", pricing: { input: 0, output: 0 }, maxUsd: 1 });
    assert.deepEqual([plan.budget.strategy, plan.budget.model, plan.budget.mode, plan.budget.hardRunCapUsd, plan.budget.worstCaseUsd, plan.worstCaseUsd], ["named", "another", "other", 1, 0, 0]);
  });

  test("refuses a plan over the experiment's request cap, probes included", () => {
    assert.throws(() => sustainedCalibrationPlan({ ...SETTINGS, rpsSteps: [100, 100], ...SAMPLE, rateLimitIsolation: ISOLATION, ...CONTEXT }),
      { message: "calibration plans up to 2042 requests including recovery probes; hard cap is 2000" });
    // 1976 requests and 24 probes are exactly the cap.
    const atTheCap = sustainedCalibrationPlan({ ...SETTINGS, rpsSteps: [97.6, 100], baselineRequests: 0, ...SAMPLE, rateLimitIsolation: { ...ISOLATION, maxProbes: 8 }, ...CONTEXT });
    assert.equal(atTheCap.budget.plannedRequests, 2000);
  });
});

describe("assertUsableBaseline", () => {
  test("accepts a baseline with five successes and both latencies", () => {
    assertUsableBaseline(summaryOf({ success: 5 }));
  });

  test("refuses one that failed for a reason other than overload, naming the reasons", () => {
    assert.throws(() => assertUsableBaseline(summaryOf({ providerOtherFailures: 1 })),
      { message: "Calibration baseline is invalid (provider_non_overload_failure); fix provider/configuration errors before probing overload." });
    assert.throws(() => assertUsableBaseline(summaryOf({ providerOtherFailures: 1, gatewayFailures: 1, success: 0 })),
      { message: "Calibration baseline is invalid (provider_non_overload_failure,unexpected_gateway_failure); fix provider/configuration errors before probing overload." });
  });

  test("refuses one with too few successes or a latency it could not measure", () => {
    for (const change of [{ success: 4 }, { ttftMs: { p50: 20, p95: null } }, { latencyMs: { p50: null, p95: null } }]) {
      assert.throws(() => assertUsableBaseline(summaryOf(change)), { message: "Calibration baseline did not produce enough successful latency samples" });
    }
  });
});

describe("judgeSustainedStage", () => {
  test("a stage like its baseline shows no pressure", () => {
    const { step, line } = judged({});
    assert.deepEqual(Object.keys(step), [
      "offeredRps", "requestCount", "startHeadroom", "recoveryProbes", "recoveryWaitedMs", "elapsedMs", "achievedGoodputRatio", "drainInclusiveGoodputRatio",
      ...Object.keys(summaryOf()), "rateLimitHeadroom", "pressureReasons", "throughputDiagnosticWarnings", "invalidReasons",
    ]);
    assert.deepEqual(step, {
      offeredRps: 20, requestCount: 10, startHeadroom: gateOf().startHeadroom, recoveryProbes: 1, recoveryWaitedMs: 12.5, elapsedMs: 512.25, achievedGoodputRatio: 0.95, drainInclusiveGoodputRatio: 0.95,
      ...summaryOf({ goodputRps: 19 }),
      rateLimitHeadroom: { thresholdRatio: 0.05, requests: { samples: 0, minRatio: null, p10Ratio: null, lowSamples: 0 }, tokens: { samples: 0, minRatio: null, p10Ratio: null, lowSamples: 0 }, lowRequestSamples: 0, lowTokenSamples: 0 },
      pressureReasons: [], throughputDiagnosticWarnings: [], invalidReasons: [],
    });
    assert.equal(line, "calibration 20 RPS: success=10/10, goodput=19 RPS (drain-inclusive ratio=0.95), provider429=0, ttftP95=25ms");
  });

  test("a rejection, a server error and a lost request are each pressure", () => {
    assert.deepEqual(judged({ provider429s: 1 }).step.pressureReasons, ["provider_429"]);
    assert.deepEqual(judged({ provider5xx: 1 }).step.pressureReasons, ["provider_5xx"]);
    assert.deepEqual(judged({ transportFailures: 1 }).step.pressureReasons, ["transport_failure"]);
    const all = judged({ provider429s: 2, provider5xx: 1, transportFailures: 3, success: 4 });
    assert.deepEqual(all.step.pressureReasons, ["provider_429", "provider_5xx", "transport_failure"]);
    assert.equal(all.line, "calibration 20 RPS: success=4/10, goodput=19 RPS (drain-inclusive ratio=0.95), provider429=2, ttftP95=25ms PRESSURE(provider_429,provider_5xx,transport_failure)");
  });

  test("a p95 that reaches the baseline's times the factor is pressure, and one just under it is not", () => {
    assert.deepEqual(judged({ ttftMs: { p50: 20, p95: 50 } }).step.pressureReasons, ["ttft_inflation"]);
    assert.deepEqual(judged({ ttftMs: { p50: 20, p95: 49.99 } }).step.pressureReasons, []);
    assert.deepEqual(judged({ latencyMs: { p50: 30, p95: 80 } }).step.pressureReasons, ["latency_inflation"]);
    assert.deepEqual(judged({ latencyMs: { p50: 30, p95: 79.99 } }).step.pressureReasons, []);
    assert.deepEqual(judged({ ttftMs: { p50: 20, p95: 400 }, latencyMs: { p50: 30, p95: 400 } }).step.pressureReasons, ["ttft_inflation", "latency_inflation"]);
    assert.deepEqual(judged({ ttftMs: { p50: 20, p95: 50 } }, { latencyFactor: 2.01 }).step.pressureReasons, []);
    assert.deepEqual(judged({}, { latencyFactor: 1 }).step.pressureReasons, ["ttft_inflation", "latency_inflation"]);
  });

  test("a stage with no latency to compare shows none, and prints n/a", () => {
    const { step, line } = judged({ success: 0, failures: 10, provider429s: 10, ttftMs: { p50: null, p95: null }, latencyMs: { p50: null, p95: null }, goodputRps: 0 });
    assert.deepEqual([step.pressureReasons, step.throughputDiagnosticWarnings], [["provider_429"], ["drain_inclusive_goodput_below_threshold"]]);
    // The unit follows whatever stands for the value, so a missing one reads "n/ams".
    assert.equal(line, "calibration 20 RPS: success=0/10, goodput=0 RPS (drain-inclusive ratio=0), provider429=10, ttftP95=n/ams PRESSURE(provider_429) DIAGNOSTIC(drain_inclusive_goodput_below_threshold)");
  });

  test("enough responses with a rate limit nearly used up are pressure", () => {
    const low = (records: RequestRecord[], change = {}) => judgeSustainedStage({
      stage: { offeredRps: 20, requestCount: 10 }, startGate: gateOf(), result: stageOf(summaryOf({ goodputRps: 19 }), records), baseline: baselineOf(),
      latencyFactor: 2, minThroughputRatio: 0.85, rateLimitHeadroomRatio: 0.05, rateLimitHeadroomSamples: 3, ...change,
    }).step;
    assert.deepEqual(low(reporting(5, 4, 3, 99)).pressureReasons, ["rate_limit_headroom"]);
    assert.deepEqual(low(reporting(5, 4, 6, 99)).pressureReasons, []);
    assert.deepEqual(low(reporting(5, 4, 6, 99), { rateLimitHeadroomSamples: 2 }).pressureReasons, ["rate_limit_headroom"]);
    assert.deepEqual(low(reporting(60, 99), { rateLimitHeadroomRatio: 0.6, rateLimitHeadroomSamples: 1 }).pressureReasons, ["rate_limit_headroom"]);
    assert.deepEqual(low(reporting(5, 4, 3, 99)).rateLimitHeadroom, {
      thresholdRatio: 0.05, requests: { samples: 4, minRatio: 0.03, p10Ratio: 0.03, lowSamples: 3 }, tokens: { samples: 4, minRatio: 0.9999, p10Ratio: 1, lowSamples: 0 }, lowRequestSamples: 3, lowTokenSamples: 0,
    });
  });

  test("goodput under the threshold is noted as a diagnostic and is never pressure", () => {
    const { step, line } = judged({ goodputRps: 16.98 });
    assert.deepEqual([step.achievedGoodputRatio, step.drainInclusiveGoodputRatio, step.pressureReasons, step.throughputDiagnosticWarnings], [0.849, 0.849, [], ["drain_inclusive_goodput_below_threshold"]]);
    assert.equal(line, "calibration 20 RPS: success=10/10, goodput=16.98 RPS (drain-inclusive ratio=0.849), provider429=0, ttftP95=25ms DIAGNOSTIC(drain_inclusive_goodput_below_threshold)");
    assert.deepEqual(judged({ goodputRps: 17 }).step.throughputDiagnosticWarnings, []);
    assert.deepEqual(judged({ goodputRps: 19.8 }, { minThroughputRatio: 0.99 }).step.throughputDiagnosticWarnings, []);
    assert.deepEqual(judged({ goodputRps: 19.79 }, { minThroughputRatio: 0.99 }).step.throughputDiagnosticWarnings, ["drain_inclusive_goodput_below_threshold"]);
  });

  test("a stage that cannot be read says why, keeps its pressure reasons and gets no diagnostic", () => {
    const { step, line } = judged({ providerOtherFailures: 1, provider429s: 1, goodputRps: 2 });
    assert.deepEqual([step.invalidReasons, step.pressureReasons, step.throughputDiagnosticWarnings], [["provider_non_overload_failure"], ["provider_429"], []]);
    assert.equal(line, "calibration 20 RPS: success=10/10, goodput=2 RPS (drain-inclusive ratio=0.1), provider429=1, ttftP95=25ms INVALID(provider_non_overload_failure) PRESSURE(provider_429)");
  });

  test("a stage that offers nothing has no goodput ratio", () => {
    const { step, line } = judged({}, { stage: { offeredRps: 0, requestCount: 1 } });
    assert.deepEqual([step.achievedGoodputRatio, step.drainInclusiveGoodputRatio, step.throughputDiagnosticWarnings], [null, null, []]);
    assert.equal(line, "calibration 0 RPS: success=10/10, goodput=19 RPS (drain-inclusive ratio=null), provider429=0, ttftP95=25ms");
  });

  test("the gate the stage started behind is recorded with it", () => {
    const startGate = gateOf({ probes: 3, waitedMs: 1234.56, startHeadroom: null });
    const { step } = judged({}, { startGate });
    assert.deepEqual([step.startHeadroom, step.recoveryProbes, step.recoveryWaitedMs], [null, 3, 1234.56]);
  });
});

describe("calibrationNotStarted", () => {
  test("records the gate that failed and that nothing else ran", () => {
    const failed = gateOf({ passed: false, failureReason: "missing_rate_limit_headers", measuredSuccessfulUsageCostUsd: 0.0000176, probes: 2 });
    const summary = calibrationNotStarted({ generatedAt: "2026-12-01T00:00:00.000Z", model: "gpt-5.6-luna", budget: BUDGET, settings: SETTINGS, rateLimitIsolation: ISOLATION, recoveryGates: [failed], baselineStartGate: failed });
    assert.deepEqual(Object.keys(summary), ["schemaVersion", "benchmark", "generatedAt", "mode", "purpose", "runtime", "budget", "calibration"]);
    assert.deepEqual(Object.keys(summary.calibration), [
      "strategy", "rpsSteps", "stageMs", "baselineRequests", "baselineRps", "latencyFactor", "minThroughputRatio", "throughputRatioRole", "rateLimitHeadroomRatio", "rateLimitHeadroomSamples",
      "stopOnPressure", "baseline", "pressureDetected", "pressureStepRps", "invalidCalibration", "invalidReasons", "results", "rateLimitIsolation", "note",
    ]);
    assert.deepEqual(summary, {
      schemaVersion: 1, benchmark: "openai-live-overload", generatedAt: "2026-12-01T00:00:00.000Z", mode: "calibrate", purpose: PURPOSE, runtime: { model: "gpt-5.6-luna" },
      budget: { ...BUDGET, measuredSuccessfulUsageCostUsd: 0.0000176, note: NOTE },
      calibration: {
        strategy: "sustained", rpsSteps: [10, 20, 30, 40], stageMs: 10_000, baselineRequests: 24, baselineRps: 4, latencyFactor: 2, minThroughputRatio: 0.85, throughputRatioRole: "diagnostic_only_drain_inclusive",
        rateLimitHeadroomRatio: 0.05, rateLimitHeadroomSamples: 3, stopOnPressure: true, baseline: null, pressureDetected: false, pressureStepRps: null, invalidCalibration: true,
        invalidReasons: ["rate_limit_recovery_failed:missing_rate_limit_headers"], results: [],
        rateLimitIsolation: { targetRatio: 0.99, timeoutMs: 120_000, maxProbes: 6, passed: false, gates: [failed] },
        note: "Calibration did not start because provider rate-limit headroom could not be restored to the required starting threshold.",
      },
    });
  });
});

describe("sustainedCalibrationSummary", () => {
  const baselineGate = gateOf({ label: "calibration-baseline", probes: 2, waitedMs: 130.5, measuredSuccessfulUsageCostUsd: 0.0000176 });
  const baseline: PacedStage = { elapsedMs: 1234.5, records: reporting(99, 3), summary: summaryOf({ offered: 24, success: 24, measuredSuccessfulUsageCostUsd: 0.0002112 }) };
  const stepOf = (change: Partial<OverloadRecordsSummary> = {}) => judged({ measuredSuccessfulUsageCostUsd: 0.000088, ...change }).step;
  const summarize = (change: Partial<Parameters<typeof sustainedCalibrationSummary>[0]> = {}) => sustainedCalibrationSummary({
    generatedAt: "2026-12-01T00:00:00.000Z", model: "gpt-5.6-luna", budget: BUDGET, settings: SETTINGS, rateLimitIsolation: ISOLATION, recoveryGates: [baselineGate, gateOf(), gateOf()],
    baselineStartGate: baselineGate, baseline, stepResults: [stepOf(), stepOf()], pressureDetected: false, pressureStepRps: null, invalidCalibration: false, invalidReasons: [], ...change,
  });

  test("records the settings, the baseline with its gate, every stage and what the probes and the requests cost", () => {
    const steps = [stepOf(), stepOf({ provider429s: 2 })];
    const summary = summarize({ stepResults: steps, pressureDetected: true, pressureStepRps: 20 });
    assert.deepEqual(Object.keys(summary), ["schemaVersion", "benchmark", "generatedAt", "mode", "purpose", "runtime", "budget", "calibration"]);
    assert.deepEqual(Object.keys(summary.calibration), [
      "strategy", "rpsSteps", "stageMs", "baselineRequests", "baselineRps", "latencyFactor", "minThroughputRatio", "throughputRatioRole", "rateLimitHeadroomRatio", "rateLimitHeadroomSamples",
      "stopOnPressure", "baseline", "rateLimitIsolation", "pressureDetected", "pressureStepRps", "invalidCalibration", "invalidReasons", "note", "results",
    ]);
    assert.deepEqual(Object.keys(summary.calibration.baseline), ["startHeadroom", "recoveryProbes", "recoveryWaitedMs", "elapsedMs", ...Object.keys(summaryOf()), "rateLimitHeadroom"]);
    assert.deepEqual(summary, {
      schemaVersion: 1, benchmark: "openai-live-overload", generatedAt: "2026-12-01T00:00:00.000Z", mode: "calibrate", purpose: PURPOSE, runtime: { model: "gpt-5.6-luna" },
      // Three gates at 0.0000176, 0.0000088 and 0.0000088, the baseline at 0.0002112 and two stages at 0.000088.
      budget: { ...BUDGET, measuredSuccessfulUsageCostUsd: 0.0004224, note: NOTE },
      calibration: {
        strategy: "sustained", rpsSteps: [10, 20, 30, 40], stageMs: 10_000, baselineRequests: 24, baselineRps: 4, latencyFactor: 2, minThroughputRatio: 0.85, throughputRatioRole: "diagnostic_only_drain_inclusive",
        rateLimitHeadroomRatio: 0.05, rateLimitHeadroomSamples: 3, stopOnPressure: true,
        baseline: {
          startHeadroom: baselineGate.startHeadroom, recoveryProbes: 2, recoveryWaitedMs: 130.5, elapsedMs: 1234.5, ...baseline.summary,
          rateLimitHeadroom: { thresholdRatio: 0.05, requests: { samples: 2, minRatio: 0.03, p10Ratio: 0.03, lowSamples: 1 }, tokens: { samples: 2, minRatio: 0.9999, p10Ratio: 1, lowSamples: 0 }, lowRequestSamples: 1, lowTokenSamples: 0 },
        },
        rateLimitIsolation: { targetRatio: 0.99, timeoutMs: 120_000, maxProbes: 6, passed: true, gates: [baselineGate, gateOf(), gateOf()] },
        pressureDetected: true, pressureStepRps: 20, invalidCalibration: false, invalidReasons: [],
        note: "Use the first pressure RPS as a starting point for a later mixed-workload compare load; calibration itself is not arm-comparison evidence.",
        results: steps,
      },
    });
  });

  test("the note says which of the three ways it ended", () => {
    assert.equal(summarize().calibration.note, "No configured sustained-pressure criterion fired. Increase only after reviewing measured spend and provider/account limits.");
    assert.equal(summarize({ pressureDetected: true }).calibration.note, "Use the first pressure RPS as a starting point for a later mixed-workload compare load; calibration itself is not arm-comparison evidence.");
    assert.equal(summarize({ invalidCalibration: true, pressureDetected: true }).calibration.note, "Calibration stopped because non-overload provider failures invalidate pressure inference.");
  });

  test("the reasons a calibration is invalid are listed once each", () => {
    assert.deepEqual(summarize({ invalidCalibration: true, invalidReasons: ["b", "a", "b", "a", "c"] }).calibration.invalidReasons, ["b", "a", "c"]);
  });

  test("the isolation passed only if every stage has a gate and every gate passed", () => {
    assert.equal(summarize().calibration.rateLimitIsolation.passed, true);
    const failed = gateOf({ passed: false, failureReason: "recovery_probe_provider" });
    assert.equal(summarize({ recoveryGates: [baselineGate, gateOf(), failed] }).calibration.rateLimitIsolation.passed, false);
    // The gate that failed is of a stage that then did not run: one more gate than the baseline and the stages together.
    assert.equal(summarize({ recoveryGates: [baselineGate, gateOf(), gateOf(), failed] }).calibration.rateLimitIsolation.passed, false);
    assert.equal(summarize({ recoveryGates: [baselineGate, gateOf(), gateOf(), gateOf()] }).calibration.rateLimitIsolation.passed, false);
    assert.equal(summarize({ recoveryGates: [baselineGate], stepResults: [] }).calibration.rateLimitIsolation.passed, true);
  });

  test("with no stage, the cost is the baseline's and its gate's", () => {
    assert.equal(summarize({ recoveryGates: [baselineGate], stepResults: [] }).budget.measuredSuccessfulUsageCostUsd, 0.0002288);
  });
});

describe("pacedStageSender", () => {
  const sample = calibrationSampleRequest(SAMPLE);

  test("offers the rate on a fixed schedule, each request named after the stage and its turn", async () => {
    const sender = scriptedSender();
    const started = performance.now();
    const stage = await pacedStageSender({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:9/v1/chat/completions" })({ offeredRps: 50, requestCount: 4, sampleRequest: sample, stageLabel: "rps-50" });
    const took = performance.now() - started;
    assert.ok(took >= 55 && took < 2000, `the last of four requests at 50 a second leaves 60 ms in, and this took ${took}`);
    assert.deepEqual(sender.calls.map((call) => ({ ...call, dispatchDelayMs: 0 })), [1, 2, 3, 4].map((turn) => ({
      arm: "direct",
      request: { requestId: `rps-50-0000${turn}`, workloadClass: "calibration", maxOutputTokens: 8, prompt: `OpenAI overload calibration. Reply exactly: rps-50-0000${turn}-ok. ${"x".repeat(33)}` },
      url: "http://127.0.0.1:9/v1/chat/completions", identityToken: null, run: 1, scheduledOffsetMs: (turn - 1) * 20, dispatchDelayMs: 0,
    })));
    for (const call of sender.calls) assert.ok(call.dispatchDelayMs >= 0 && call.dispatchDelayMs < 1000);
    assert.deepEqual(Object.keys(stage), ["elapsedMs", "records", "summary"]);
    assert.deepEqual(stage.records.map((record) => record.requestId), ["rps-50-00001", "rps-50-00002", "rps-50-00003", "rps-50-00004"]);
    assert.ok(stage.elapsedMs >= 55 && +stage.elapsedMs.toFixed(2) === stage.elapsedMs);
    assert.deepEqual(stage.summary, summarizeRecords(stage.records, stage.elapsedMs));
  });

  test("keeps the records in the order the requests were scheduled, whatever order they come back in", async () => {
    // The first request is the slowest to answer.
    const sender = scriptedSender(async (call, index) => { await new Promise((resolve) => setTimeout(resolve, index === 1 ? 60 : 1)); return index === 2 ? rejected429(call) : index === 3 ? failedRecord(call, 400) : okRecord(call); });
    const stage = await pacedStageSender({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:9/x" })({ offeredRps: 100, requestCount: 3, sampleRequest: sample, stageLabel: "baseline" });
    assert.deepEqual(stage.records.map((record) => [record.requestId, record.status]), [["baseline-00001", 200], ["baseline-00002", 429], ["baseline-00003", 400]]);
    assert.deepEqual([stage.summary.offered, stage.summary.success, stage.summary.provider429s, stage.summary.providerOtherFailures], [3, 1, 1, 1]);
    assert.ok(stage.elapsedMs >= 55, "the stage lasts until its slowest response");
  });

  test("a stage of one request sends it at once", async () => {
    const sender = scriptedSender();
    const stage = await pacedStageSender({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:9/x" })({ offeredRps: 0.4, requestCount: 1, sampleRequest: sample, stageLabel: "rps-0.4" });
    assert.deepEqual([sender.calls.length, sender.calls[0].scheduledOffsetMs, sender.calls[0].request.requestId], [1, 0, "rps-0.4-00001"]);
    assert.ok(stage.elapsedMs < 1000);
  });
});
