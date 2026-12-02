import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  assertBurstCalibrationOptions,
  burstCalibrationPlan,
  burstCalibrationSummary,
  burstPressureReasons,
  burstStepSender,
  parseCsvIntegers,
} from "../demo/openai-overload-burst-lib.ts";
import type { BurstStep } from "../demo/openai-overload-burst-lib.ts";
import { calibrationSampleRequest } from "../demo/openai-overload-recovery-lib.ts";
import type { OverloadRecordsSummary } from "../types/openai.ts";
import { PRICING, failedRecord, okRecord, scriptedSender, summaryOf } from "./openai-overload-support.ts";

// Every expected value and message here was recorded from the code as it stood in the JavaScript openai-overload script at v0.54.0.

const OPTIONS = { requestsPerWorker: 2, inputChars: 400, maxOutputTokens: 24, latencyFactor: 2 };
const CONTEXT = { model: "gpt-5.6-luna", mode: "calibrate", pricing: PRICING, maxUsd: 0.18 };
const STEPS = [1, 2, 4, 8, 12, 16];
const BUDGET = burstCalibrationPlan({ steps: STEPS, ...OPTIONS, ...CONTEXT }).budget;

describe("parseCsvIntegers", () => {
  test("reads a list of positive whole numbers", () => {
    for (const [value, expected] of [["1,2,4,8,12,16", [1, 2, 4, 8, 12, 16]], ["3", [3]], [" 4 , 5 ", [4, 5]], ["1e3,0x10,007", [1000, 16, 7]]] as const) {
      assert.deepEqual(parseCsvIntegers(value, "--calibration-steps"), expected);
    }
  });

  test("refuses a list with anything else in it, under the option's name", () => {
    for (const value of ["", "0", "-1", "1.5", "many", "1,,2", "1,2,", "9007199254740993", "Infinity"]) {
      assert.throws(() => parseCsvIntegers(value, "--calibration-steps"), { message: "--calibration-steps must be a comma-separated list of positive integers" }, JSON.stringify(value));
    }
    assert.throws(() => parseCsvIntegers("x", "--other"), { message: "--other must be a comma-separated list of positive integers" });
  });
});

describe("assertBurstCalibrationOptions", () => {
  const check = (change: Partial<typeof OPTIONS>) => () => assertBurstCalibrationOptions({ ...OPTIONS, ...change });

  test("accepts the defaults and every limit itself", () => {
    check({})();
    for (const change of [{ requestsPerWorker: 1 }, { requestsPerWorker: 20 }, { inputChars: 64 }, { inputChars: 20_000 }, { maxOutputTokens: 1 }, { maxOutputTokens: 1024 }, { latencyFactor: 1 }, { latencyFactor: 1000 }]) check(change)();
  });

  test("refuses a whole-number setting outside its range, or one that is not whole", () => {
    for (const [field, option, low, high] of [["requestsPerWorker", "--calibration-requests-per-worker", 1, 20], ["inputChars", "--calibration-input-chars", 64, 20_000],
      ["maxOutputTokens", "--calibration-max-output-tokens", 1, 1024]] as const) {
      for (const value of [low - 1, high + 1, low + 0.5, NaN]) assert.throws(check({ [field]: value }), { message: `${option} must be an integer from ${low} to ${high}` }, `${field} ${value}`);
    }
  });

  test("refuses a latency factor under 1, and has no upper limit for it", () => {
    for (const latencyFactor of [0.99, 0, -1, NaN, Infinity]) assert.throws(check({ latencyFactor }), { message: "--latency-factor must be >= 1" }, String(latencyFactor));
  });
});

describe("burstCalibrationPlan", () => {
  test("plans every worker's requests at each concurrency", () => {
    const plan = burstCalibrationPlan({ steps: STEPS, ...OPTIONS, ...CONTEXT });
    assert.deepEqual(plan.sampleRequest, calibrationSampleRequest({ inputChars: 400, maxOutputTokens: 24 }));
    assert.equal(plan.worstCaseUsd, 0.013760000000000001);
    assert.deepEqual(Object.entries(plan.budget), [
      ["model", "gpt-5.6-luna"], ["mode", "calibrate"], ["strategy", "burst"], ["plannedRequests", 86], ["pricingUsdPerMillionTokens", PRICING], ["worstCaseUsd", 0.01376], ["hardRunCapUsd", 0.18],
    ]);
  });

  test("a smaller plan costs less", () => {
    const plan = burstCalibrationPlan({ steps: [1, 3], requestsPerWorker: 1, inputChars: 80, maxOutputTokens: 8, ...CONTEXT });
    assert.equal(plan.worstCaseUsd, 0.0003192);
    assert.deepEqual(plan.budget, { model: "gpt-5.6-luna", mode: "calibrate", strategy: "burst", plannedRequests: 4, pricingUsdPerMillionTokens: PRICING, worstCaseUsd: 0.000319, hardRunCapUsd: 0.18 });
  });

  test("refuses a plan over the experiment's request cap", () => {
    assert.throws(() => burstCalibrationPlan({ steps: [1000, 1], ...OPTIONS, ...CONTEXT }), { message: "calibration plans 2002 requests; hard cap is 2000" });
    assert.equal(burstCalibrationPlan({ steps: [1000], ...OPTIONS, ...CONTEXT }).budget.plannedRequests, 2000);
  });

  test("a plan with no steps sends nothing", () => {
    const plan = burstCalibrationPlan({ steps: [], ...OPTIONS, ...CONTEXT });
    assert.deepEqual([plan.budget.plannedRequests, plan.worstCaseUsd, plan.budget.worstCaseUsd], [0, 0, 0]);
  });
});

describe("burstStepSender", () => {
  const sample = calibrationSampleRequest({ inputChars: 128, maxOutputTokens: 8 });

  test("sends every worker's requests straight to the provider, named after the concurrency and their turn", async () => {
    const sender = scriptedSender();
    const step = await burstStepSender({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:9/v1/chat/completions" })({ concurrency: 2, requestsPerWorker: 2, sampleRequest: sample });
    assert.deepEqual([...sender.calls].sort((a, b) => (a.request.requestId < b.request.requestId ? -1 : 1)), [1, 2, 3, 4].map((turn) => ({
      arm: "direct",
      // The id is padded and the reply the prompt asks for is not.
      request: { requestId: `c2-000${turn}`, workloadClass: "calibration", maxOutputTokens: 8, prompt: `OpenAI overload calibration. Reply exactly: c2-${turn}-ok. ${"x".repeat(33)}` },
      url: "http://127.0.0.1:9/v1/chat/completions", identityToken: null, run: 1, scheduledOffsetMs: 0, dispatchDelayMs: 0,
    })));
    assert.deepEqual(Object.keys(step), ["records", "elapsedMs"]);
    assert.deepEqual(step.records.map((record) => record.requestId).sort(), ["c2-0001", "c2-0002", "c2-0003", "c2-0004"]);
    assert.ok(step.elapsedMs >= 0);
  });

  test("keeps as many requests in flight as the concurrency, and no more", async () => {
    let inFlight = 0, most = 0;
    const sender = scriptedSender(async (call) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return okRecord(call);
    });
    const step = await burstStepSender({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:9/x" })({ concurrency: 3, requestsPerWorker: 4, sampleRequest: sample });
    assert.deepEqual([sender.calls.length, step.records.length, most], [12, 12, 3]);
    assert.ok(step.elapsedMs >= 35, "four rounds of 10 ms each");
  });

  test("the records are in the order the responses came back", async () => {
    // The first request sent is the slowest to answer.
    const sender = scriptedSender(async (call, index) => { await new Promise((resolve) => setTimeout(resolve, index === 1 ? 40 : 1)); return index === 2 ? failedRecord(call, 500) : okRecord(call); });
    const step = await burstStepSender({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:9/x" })({ concurrency: 3, requestsPerWorker: 1, sampleRequest: sample });
    assert.equal(step.records[step.records.length - 1].requestId, "c3-0001");
    assert.deepEqual(step.records.map((record) => record.status).sort(), [200, 200, 500]);
  });
});

describe("burstPressureReasons", () => {
  const reasons = (summary: Partial<OverloadRecordsSummary>, change: { baselineP95?: number | null; concurrency?: number; steps?: number[]; latencyFactor?: number } = {}) =>
    burstPressureReasons({ summary: summaryOf(summary), baselineP95: 25, concurrency: 2, steps: [1, 2, 4], latencyFactor: 2, ...change });

  test("a rejection, a server error and a lost request are each pressure", () => {
    assert.deepEqual(reasons({}), []);
    assert.deepEqual(reasons({ provider429s: 1 }), ["provider_429"]);
    assert.deepEqual(reasons({ provider5xx: 1 }), ["provider_5xx"]);
    assert.deepEqual(reasons({ transportFailures: 1 }), ["transport_failure"]);
    assert.deepEqual(reasons({ provider429s: 1, provider5xx: 2, transportFailures: 3, ttftMs: { p50: 20, p95: 50 } }), ["provider_429", "provider_5xx", "transport_failure", "ttft_inflation"]);
  });

  test("a p95 time to first token that reaches the baseline's times the factor is pressure", () => {
    assert.deepEqual(reasons({ ttftMs: { p50: 20, p95: 50 } }), ["ttft_inflation"]);
    assert.deepEqual(reasons({ ttftMs: { p50: 20, p95: 49.99 } }), []);
    assert.deepEqual(reasons({ ttftMs: { p50: 20, p95: 50 } }, { latencyFactor: 2.01 }), []);
  });

  test("but never for the first concurrency, and not without a baseline or a p95 of its own", () => {
    assert.deepEqual(reasons({ ttftMs: { p50: 20, p95: 500 } }, { concurrency: 1 }), []);
    assert.deepEqual(reasons({ ttftMs: { p50: 20, p95: 500 } }, { concurrency: 4, steps: [4, 8] }), []);
    assert.deepEqual(reasons({ ttftMs: { p50: 20, p95: 500 } }, { baselineP95: null }), []);
    assert.deepEqual(reasons({ ttftMs: { p50: null, p95: null } }), []);
    // A slower latency by itself is not a burst's signal.
    assert.deepEqual(reasons({ latencyMs: { p50: 30, p95: 4000 } }), []);
  });
});

describe("burstCalibrationSummary", () => {
  const step = (concurrency: number, change: Partial<BurstStep> = {}): BurstStep => ({ concurrency, elapsedMs: 123.45, ...summaryOf({ measuredSuccessfulUsageCostUsd: 0.0000176 * concurrency }), pressureReasons: [], ...change });
  const summarize = (change: Partial<Parameters<typeof burstCalibrationSummary>[0]> = {}) => burstCalibrationSummary({
    generatedAt: "2026-12-01T00:00:00.000Z", model: "gpt-5.6-luna", budget: BUDGET, steps: [1, 2, 4], requestsPerWorker: 2, latencyFactor: 2, stopOnPressure: true, baselineP95: 25.5,
    pressureDetected: false, pressureStep: null, stepResults: [step(1), step(2), step(4)], ...change,
  });

  test("records the settings, every step it ran and what the successes cost", () => {
    const steps = [step(1), step(2, { provider429s: 1, pressureReasons: ["provider_429"] })];
    const summary = summarize({ stepResults: steps, pressureDetected: true, pressureStep: 2 });
    assert.deepEqual(Object.keys(summary), ["schemaVersion", "benchmark", "generatedAt", "mode", "purpose", "runtime", "budget", "calibration"]);
    assert.deepEqual(Object.keys(summary.calibration), ["strategy", "steps", "requestsPerWorker", "latencyFactor", "stopOnPressure", "baselineTtftP95Ms", "pressureDetected", "pressureStep", "note", "results"]);
    assert.deepEqual(summary, {
      schemaVersion: 1, benchmark: "openai-live-overload", generatedAt: "2026-12-01T00:00:00.000Z", mode: "calibrate",
      purpose: "Legacy bounded direct-provider concurrent-burst calibration retained for backward compatibility.", runtime: { model: "gpt-5.6-luna" },
      budget: { ...BUDGET, measuredSuccessfulUsageCostUsd: 0.0000528,
        note: "Measured cost includes only successful responses with final usage; the pre-run guard assumes every planned request reaches maximum usage." },
      calibration: {
        strategy: "burst", steps: [1, 2, 4], requestsPerWorker: 2, latencyFactor: 2, stopOnPressure: true, baselineTtftP95Ms: 25.5, pressureDetected: true, pressureStep: 2,
        note: "Legacy burst calibration found a pressure signal; sustained calibration is preferred for selecting compare load.",
        results: steps,
      },
    });
  });

  test("without pressure the note says so, and a run with no measured baseline records null", () => {
    const summary = summarize({ baselineP95: null });
    assert.equal(summary.calibration.note, "Legacy burst calibration found no pressure signal; sustained calibration is preferred before increasing concurrency further.");
    assert.deepEqual([summary.calibration.baselineTtftP95Ms, summary.calibration.pressureStep, summary.budget.measuredSuccessfulUsageCostUsd], [null, null, 0.0001232]);
  });

  test("a run that reached no step cost nothing", () => {
    assert.deepEqual((({ budget, calibration }) => [budget.measuredSuccessfulUsageCostUsd, calibration.results])(summarize({ stepResults: [] })), [0, []]);
  });
});
