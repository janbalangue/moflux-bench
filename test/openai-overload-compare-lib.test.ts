import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  armLine,
  checkCompareOptions,
  comparePlan,
  compareSummary,
  parseArms,
  runCompareArm,
} from "../demo/openai-overload-compare-lib.ts";
import type { ArmGate, ArmResult, ComparePolicy, CompareWorkload, RunResult } from "../demo/openai-overload-compare-lib.ts";
import { OPENAI_OVERLOAD_COMPARE_DEFAULTS, summarizeArm } from "../demo/openai-overload-lib.ts";
import type { ProviderCall } from "../demo/openai-overload-provider-lib.ts";
import type { CompareTraceEntry, RequestRecord } from "../types/openai.ts";
import { PRICING, failedRecord, gateOf, okRecord, rejected429, scriptedSender, transportRecord } from "./openai-overload-support.ts";

// Every expected value, message and printed line here was recorded from the code as it stood in the JavaScript openai-overload script at v0.54.0.

const D = OPENAI_OVERLOAD_COMPARE_DEFAULTS;
const WORKLOAD: CompareWorkload = {
  durationMs: D.durationMs, interactiveRps: D.interactiveRps, batchRps: D.batchRps, batchStartMs: D.batchStartMs, batchDurationMs: D.batchDurationMs, jitterFraction: D.jitterFraction,
  interactiveInputChars: D.interactiveInputChars, batchInputChars: D.batchInputChars, interactiveMaxOutputTokens: D.interactiveMaxOutputTokens, batchMaxOutputTokens: D.batchMaxOutputTokens,
};
const SMALL: CompareWorkload = { durationMs: 1000, interactiveRps: 2, batchRps: 1, batchStartMs: 0, batchDurationMs: 1000, jitterFraction: 0, interactiveInputChars: 80, batchInputChars: 80,
  interactiveMaxOutputTokens: 8, batchMaxOutputTokens: 8 };
const POLICY: ComparePolicy = { staticCap: D.maxConcurrent, mofluxMaxConcurrent: D.maxConcurrent, interactiveFloor: D.interactiveFloor, batchFloor: D.batchFloor };
const OPTIONS = { runs: 1, seed: 1, ...WORKLOAD, ...POLICY, cooldownMs: 2000, jwksPort: 18_113 };
const ISOLATION = { targetRatio: 0.99, timeoutMs: 120_000, maxProbes: 6 };
const CONTEXT = { model: "gpt-5.6-luna", mode: "compare", pricing: PRICING, maxUsd: 0.18 };
const ALL = ["direct", "static", "moflux"];
const FULL_FLOORS = "WARNING: protected floors consume all configured concurrency; no shared slots remain for cross-class borrowing.";
const ZERO_FLOOR = "WARNING: a zero protected floor weakens the workload-isolation experiment.";

describe("parseArms", () => {
  test("reads the arms in the order given", () => {
    assert.deepEqual(parseArms("direct,static,moflux"), ["direct", "static", "moflux"]);
    assert.deepEqual(parseArms(" moflux , direct "), ["moflux", "direct"]);
    assert.deepEqual(parseArms("static,,"), ["static"]);
  });

  test("refuses an arm it does not know, and an empty list", () => {
    for (const value of ["direct,other", "DIRECT", "", ",", "true"]) assert.throws(() => parseArms(value), { message: "--arms must contain only direct, static, moflux" }, JSON.stringify(value));
  });

  test("refuses an arm named twice", () => {
    assert.throws(() => parseArms("direct,static,direct"), { message: "--arms must not contain duplicates" });
  });
});

describe("checkCompareOptions", () => {
  const check = (change: Partial<typeof OPTIONS>) => () => checkCompareOptions({ ...OPTIONS, ...change });

  test("accepts the canonical workload without a warning", () => {
    assert.deepEqual(check({})(), []);
  });

  test("accepts every limit itself", () => {
    for (const change of [{ runs: 10 }, { seed: 2 ** 53 - 1 }, { durationMs: 120_000 }, { durationMs: 1000, batchStartMs: 0, batchDurationMs: 1000 }, { interactiveRps: 0 }, { batchRps: 0 }, { interactiveRps: 100, batchRps: 100 },
      { batchStartMs: 9999, batchDurationMs: 1 }, { jitterFraction: 0 }, { jitterFraction: 0.5 }, { interactiveInputChars: 20_000 }, { batchInputChars: 50_000 }, { interactiveMaxOutputTokens: 1024 }, { batchMaxOutputTokens: 1 },
      { staticCap: 1000, mofluxMaxConcurrent: 1000 }, { cooldownMs: 0 }, { cooldownMs: 300_000 }, { jwksPort: 1024 }, { jwksPort: 65_535 }]) {
      assert.deepEqual(check(change)(), [], JSON.stringify(change));
    }
  });

  test("refuses a run count, a seed or a duration outside its range", () => {
    for (const runs of [0, 11, 1.5, NaN]) assert.throws(check({ runs }), { message: "--runs must be an integer from 1 to 10" });
    for (const seed of [0, -3, 1.5, 2 ** 53]) assert.throws(check({ seed }), { message: "--seed must be a positive integer" });
    for (const durationMs of [999, 120_001, 1000.5]) assert.throws(check({ durationMs }), { message: "--duration-ms must be 1000..120000" });
  });

  test("refuses a rate outside 0 to 100, and a workload with no rate at all", () => {
    for (const rate of [-0.1, 100.1, NaN]) {
      assert.throws(check({ interactiveRps: rate }), { message: "--interactive-rps must be between 0 and 100" });
      assert.throws(check({ batchRps: rate }), { message: "--batch-rps must be between 0 and 100" });
    }
    assert.throws(check({ interactiveRps: 0, batchRps: 0 }), { message: "at least one workload RPS must be > 0" });
  });

  test("refuses a batch window that does not lie inside the run", () => {
    for (const batchStartMs of [-1, 10_000, 0.5]) assert.throws(check({ batchStartMs }), { message: "--batch-start-ms must be within the run duration" });
    for (const change of [{ batchDurationMs: 0 }, { batchDurationMs: 8001 }, { batchStartMs: 9999, batchDurationMs: 2 }, { batchDurationMs: 1.5 }]) {
      assert.throws(check(change), { message: "--batch-duration-ms must fit within the run duration" });
    }
  });

  test("refuses a jitter outside 0 to 0.5", () => {
    for (const jitterFraction of [-0.01, 0.51, NaN]) assert.throws(check({ jitterFraction }), { message: "--jitter-fraction must be between 0 and 0.5" });
  });

  test("refuses a size, a cap, a floor, a pause or a port outside its range, or one that is not whole", () => {
    for (const [field, option, low, high] of [["interactiveInputChars", "--interactive-input-chars", 64, 20_000], ["batchInputChars", "--batch-input-chars", 64, 50_000],
      ["interactiveMaxOutputTokens", "--interactive-max-output-tokens", 1, 1024], ["batchMaxOutputTokens", "--batch-max-output-tokens", 1, 1024], ["staticCap", "--static-cap", 1, 1000],
      ["mofluxMaxConcurrent", "--moflux-max-concurrent", 1, 1000], ["interactiveFloor", "--interactive-floor", 0, 1000], ["batchFloor", "--batch-floor", 0, 1000], ["cooldownMs", "--arm-cooldown-ms", 0, 300_000],
      ["jwksPort", "--jwks-port", 1024, 65_535]] as const) {
      for (const value of [low - 1, high + 1, low + 0.5, NaN]) assert.throws(check({ [field]: value }), { message: `${option} must be an integer from ${low} to ${high}` }, `${field} ${value}`);
    }
  });

  test("refuses caps that differ, and floors that add up to more than the cap", () => {
    assert.throws(check({ staticCap: 4, mofluxMaxConcurrent: 5 }), { message: "--static-cap and --moflux-max-concurrent must match for the primary comparison" });
    assert.throws(check({ staticCap: 4, mofluxMaxConcurrent: 4, interactiveFloor: 3, batchFloor: 2 }), { message: "interactive and batch protected floors must not exceed --moflux-max-concurrent" });
  });

  test("warns when the floors leave nothing to share, and when a class has no floor", () => {
    assert.deepEqual(check({ staticCap: 4, mofluxMaxConcurrent: 4, interactiveFloor: 3, batchFloor: 1 })(), [FULL_FLOORS]);
    assert.deepEqual(check({ batchFloor: 0 })(), [ZERO_FLOOR]);
    assert.deepEqual(check({ interactiveFloor: 0 })(), [ZERO_FLOOR]);
    assert.deepEqual(check({ staticCap: 3, mofluxMaxConcurrent: 3, interactiveFloor: 3, batchFloor: 0 })(), [FULL_FLOORS, ZERO_FLOOR]);
  });

  test("names the first setting that is wrong", () => {
    assert.throws(check({ runs: 0, seed: 0, durationMs: 1 }), { message: "--runs must be an integer from 1 to 10" });
    assert.throws(check({ jwksPort: 1, staticCap: 4, mofluxMaxConcurrent: 5 }), { message: "--jwks-port must be an integer from 1024 to 65535" });
  });
});

describe("comparePlan", () => {
  test("plans the canonical comparison: one trace through three arms, and the most probes its gates may use", () => {
    const plan = comparePlan({ arms: ALL, runs: 1, seed: 1, workload: WORKLOAD, rateLimitIsolation: ISOLATION, ...CONTEXT });
    assert.deepEqual(plan.traces.map((entry) => [entry.fingerprint, entry.trace.length]), [["29c7c6f5c407947911f858adc468fa7ca043dff3d5200d7b0436d24f45c8b0dc", 660]]);
    assert.equal(plan.worstCaseUsd, 0.16832039999999818);
    assert.deepEqual(Object.entries(plan.budget), [
      ["model", "gpt-5.6-luna"], ["mode", "compare"], ["arms", ALL], ["runs", 1], ["plannedRequests", 1998], ["workloadRequests", 1980], ["recoveryProbeBudget", 18],
      ["pricingUsdPerMillionTokens", PRICING], ["worstCaseUsd", 0.16832], ["hardRunCapUsd", 0.18],
    ]);
  });

  test("each run replays its own trace, generated from the next seed", () => {
    const plan = comparePlan({ arms: ["static", "moflux"], runs: 2, seed: 7, workload: SMALL, rateLimitIsolation: { ...ISOLATION, maxProbes: 2 }, ...CONTEXT });
    assert.deepEqual(plan.traces.map((entry) => ({ fingerprint: entry.fingerprint, requests: entry.trace.map((request) => `${request.requestId}@${request.offsetMs}`) })), [
      { fingerprint: "84814edeac7c7aad896d4319686a657d18471a6fb75691c683ad195b16f77341", requests: ["s7-b-0001@0", "s7-i-0001@0", "s7-i-0002@500"] },
      { fingerprint: "45c5f76c64529c27bb76d3b793bb3328475ec4d6927ddea3a702557d2852f60b", requests: ["s8-b-0001@0", "s8-i-0001@0", "s8-i-0002@500"] },
    ]);
    assert.equal(plan.worstCaseUsd, 0.0015960000000000002);
    assert.deepEqual(plan.budget, { model: "gpt-5.6-luna", mode: "compare", arms: ["static", "moflux"], runs: 2, plannedRequests: 20, workloadRequests: 12, recoveryProbeBudget: 8,
      pricingUsdPerMillionTokens: PRICING, worstCaseUsd: 0.001596, hardRunCapUsd: 0.18 });
  });

  test("refuses a plan over the experiment's request cap, probes included", () => {
    assert.throws(() => comparePlan({ arms: ALL, runs: 2, seed: 1, workload: WORKLOAD, rateLimitIsolation: ISOLATION, ...CONTEXT }),
      { message: "compare plans up to 3996 requests including recovery probes; hard cap is 2000" });
    // The canonical plan is 1,980 requests and three gates of six probes. One more probe a gate takes it over the cap.
    assert.throws(() => comparePlan({ arms: ALL, runs: 1, seed: 1, workload: WORKLOAD, rateLimitIsolation: { ...ISOLATION, maxProbes: 7 }, ...CONTEXT }),
      { message: "compare plans up to 2001 requests including recovery probes; hard cap is 2000" });
  });
});

describe("runCompareArm", () => {
  const entry = (requestId: string, workloadClass: string, offsetMs: number): CompareTraceEntry => ({ requestId, workloadClass, offsetMs, maxOutputTokens: 8, prompt: `Reply with exactly: ${requestId}-ok. ` });
  const TRACE = [entry("s1-b-0001", "batch", 0), entry("s1-i-0001", "interactive", 0), entry("s1-i-0002", "interactive", 40)];
  const TOKENS = { interactive: "int.er.active", batch: "ba.t.ch" };
  const ADDRESSES = { directUrl: "http://127.0.0.1:9/direct", mofluxUrl: "http://127.0.0.1:9/tyr" };
  /** A sender that takes `ms` to answer. */
  const slow = (ms: number, answer: (call: ProviderCall) => RequestRecord = okRecord) => scriptedSender(async (call) => { await new Promise((resolve) => setTimeout(resolve, ms)); return answer(call); });
  const sentTo = (calls: readonly ProviderCall[]) => calls.map((call) => ({ ...call, dispatchDelayMs: 0 }));

  test("the direct arm sends every request to the provider, at its own offset", async () => {
    const sender = slow(5);
    const { records, elapsedMs } = await runCompareArm({ arm: "direct", trace: TRACE, runNumber: 3, staticCap: 1, identityTokens: TOKENS, providerRequest: sender.providerRequest, ...ADDRESSES });
    assert.deepEqual(sentTo(sender.calls), TRACE.map((request) => ({ arm: "direct", request, url: "http://127.0.0.1:9/direct", identityToken: null, run: 3, scheduledOffsetMs: request.offsetMs, dispatchDelayMs: 0 })));
    for (const call of sender.calls) assert.ok(call.dispatchDelayMs >= 0 && call.dispatchDelayMs < 1000);
    assert.deepEqual(records.map((record) => [record.requestId, record.status, record.run]), [["s1-b-0001", 200, 3], ["s1-i-0001", 200, 3], ["s1-i-0002", 200, 3]]);
    assert.ok(elapsedMs >= 40, `the last request leaves 40 ms in, and the arm took ${elapsedMs}`);
  });

  test("the MoFlux arm sends every request to Tyr, with its class's identity", async () => {
    const sender = slow(5);
    await runCompareArm({ arm: "moflux", trace: TRACE, runNumber: 1, staticCap: 1, identityTokens: TOKENS, providerRequest: sender.providerRequest, ...ADDRESSES });
    assert.deepEqual(sender.calls.map((call) => [call.request.requestId, call.url, call.identityToken, call.arm]), [
      ["s1-b-0001", "http://127.0.0.1:9/tyr", "ba.t.ch", "moflux"], ["s1-i-0001", "http://127.0.0.1:9/tyr", "int.er.active", "moflux"], ["s1-i-0002", "http://127.0.0.1:9/tyr", "int.er.active", "moflux"],
    ]);
  });

  test("the static arm turns a request away while its cap is in flight, and never sends it", async () => {
    const sender = slow(15);
    const { records } = await runCompareArm({ arm: "static", trace: TRACE, runNumber: 2, staticCap: 1, identityTokens: TOKENS, providerRequest: sender.providerRequest, ...ADDRESSES });
    assert.deepEqual(sender.calls.map((call) => [call.request.requestId, call.url, call.identityToken]), [["s1-b-0001", "http://127.0.0.1:9/direct", null], ["s1-i-0002", "http://127.0.0.1:9/direct", null]]);
    assert.deepEqual(Object.keys(records[1]), ["run", "arm", "requestId", "workloadClass", "scheduledOffsetMs", "dispatchDelayMs", "ok", "status", "providerAttempted", "rejectionOrigin", "failureOrigin", "admissionReason", "admissionClass", "error"]);
    assert.deepEqual({ ...records[1], dispatchDelayMs: 0 }, {
      run: 2, arm: "static", requestId: "s1-i-0001", workloadClass: "interactive", scheduledOffsetMs: 0, dispatchDelayMs: 0, ok: false, status: 429, providerAttempted: false,
      rejectionOrigin: "static_local", failureOrigin: null, admissionReason: "concurrency_limit", admissionClass: null, error: "static local concurrency cap",
    });
    assert.deepEqual(records.map((record) => record.status), [200, 429, 200]);
  });

  test("a slot is free again as soon as its request has an answer, whatever the answer", async () => {
    const sender = slow(15, (call) => failedRecord(call, 500));
    const { records } = await runCompareArm({ arm: "static", trace: TRACE, runNumber: 1, staticCap: 1, identityTokens: TOKENS, providerRequest: sender.providerRequest, ...ADDRESSES });
    assert.deepEqual(records.map((record) => [record.status, record.rejectionOrigin]), [[500, null], [429, "static_local"], [500, null]]);
  });

  test("a request that is still in flight when the next arrives holds its slot", async () => {
    const { records } = await runCompareArm({ arm: "static", trace: TRACE, runNumber: 1, staticCap: 1, identityTokens: TOKENS, providerRequest: slow(120).providerRequest, ...ADDRESSES });
    assert.deepEqual(records.map((record) => record.rejectionOrigin), [null, "static_local", "static_local"]);
  });

  test("a cap as wide as the arrivals turns nothing away", async () => {
    const sender = slow(120);
    const { records } = await runCompareArm({ arm: "static", trace: TRACE, runNumber: 1, staticCap: 3, identityTokens: TOKENS, providerRequest: sender.providerRequest, ...ADDRESSES });
    assert.deepEqual([records.map((record) => record.status), sender.calls.length], [[200, 200, 200], 3]);
  });

  test("an empty trace is an arm with no records", async () => {
    const { records, elapsedMs } = await runCompareArm({ arm: "direct", trace: [], runNumber: 1, staticCap: 1, identityTokens: {}, providerRequest: scriptedSender().providerRequest, ...ADDRESSES });
    assert.deepEqual(records, []);
    assert.ok(elapsedMs >= 0 && elapsedMs < 1000);
  });
});

describe("armLine", () => {
  const call = (arm: string, workloadClass: string): ProviderCall => ({ arm, request: { requestId: "x", workloadClass, prompt: "", maxOutputTokens: 8 }, url: "", identityToken: null, run: 1, scheduledOffsetMs: 0, dispatchDelayMs: 0 });

  test("says how each class fared, and how many requests were turned away", () => {
    const records = [okRecord(call("static", "interactive")), okRecord(call("static", "interactive")), rejected429(call("static", "interactive")), okRecord(call("static", "batch")),
      { ...failedRecord(call("static", "batch"), 429), rejectionOrigin: "static_local", failureOrigin: null, providerAttempted: false }, { ...failedRecord(call("static", "batch"), 429), rejectionOrigin: "static_local", failureOrigin: null, providerAttempted: false }];
    assert.equal(armLine("static", summarizeArm(records, 1000)), "static: interactive 2/3 (66.7%), batch 1/3 (33.3%), localRejects=2, provider429=1");
  });

  test("a class with no requests is 0 of 0", () => {
    assert.equal(armLine("direct", summarizeArm([okRecord(call("direct", "interactive"))], 1000)), "direct: interactive 1/1 (100.0%), batch 0/0 (0.0%), localRejects=0, provider429=0");
    assert.equal(armLine("moflux", summarizeArm([], 0)), "moflux: interactive 0/0 (0.0%), batch 0/0 (0.0%), localRejects=0, provider429=0");
  });
});

describe("compareSummary", () => {
  const call = (arm: string, workloadClass: string): ProviderCall => ({ arm, request: { requestId: `${arm}-${workloadClass}`, workloadClass, prompt: "", maxOutputTokens: 8 }, url: "", identityToken: null, run: 1, scheduledOffsetMs: 0, dispatchDelayMs: 0 });
  const ok = (arm: string, workloadClass: string): RequestRecord => ({ ...okRecord(call(arm, workloadClass)), admissionClass: arm === "moflux" ? workloadClass : null });
  const local = (arm: string, workloadClass: string): RequestRecord => ({ ...failedRecord(call(arm, workloadClass), 429), rejectionOrigin: arm === "moflux" ? "moflux_local" : "static_local", failureOrigin: null, providerAttempted: false,
    admissionClass: arm === "moflux" ? workloadClass : null });
  const armOf = (records: RequestRecord[], change: Partial<ArmResult> = {}): ArmResult => ({ fingerprint: "trace-1", startHeadroom: gateOf().startHeadroom, recoveryProbes: 1, recoveryWaitedMs: 12.5, elapsedMs: 1000, summary: summarizeArm(records, 1000), records, ...change });
  const runOf = (arms: Record<string, ArmResult>, change: Partial<RunResult> = {}): RunResult => ({ run: 1, seed: 1, fingerprint: "trace-1", armOrder: Object.keys(arms), arms, ...change });
  const gates = (...arms: string[]): ArmGate[] => arms.map((arm) => ({ run: 1, arm, ...gateOf() }));
  /** A run in which the direct arm met a 429, the static arm turned a request away and Tyr turned one away and classified the rest. */
  const PRESSURED = () => runOf({
    direct: armOf([ok("direct", "interactive"), rejected429(call("direct", "batch"))]),
    static: armOf([ok("static", "interactive"), local("static", "batch")]),
    moflux: armOf([ok("moflux", "interactive"), local("moflux", "batch")]),
  });
  const BUDGET = comparePlan({ arms: ALL, runs: 1, seed: 1, workload: SMALL, rateLimitIsolation: ISOLATION, ...CONTEXT }).budget;
  const summarize = (change: Partial<Parameters<typeof compareSummary>[0]> = {}) => compareSummary({
    generatedAt: "2026-12-01T00:00:00.000Z", model: "gpt-5.6-luna", tyrVersion: "0.35.0", arms: ALL, runs: 1, seed: 1, workload: SMALL, traces: [{ fingerprint: "trace-1" }], policy: { staticCap: 3, mofluxMaxConcurrent: 3, interactiveFloor: 1, batchFloor: 1 },
    budget: BUDGET, worstCaseUsd: 0.002155, maxUsd: 0.18, rateLimitIsolation: ISOLATION, recoveryGates: gates(...ALL), allRunResults: [PRESSURED()], caughtError: undefined, generatedTyrConfig: null, ...change,
  });
  const WARNING = "Do not claim a provider-overload efficacy result unless conclusiveProviderOverloadComparison is true. A clean run with no direct-provider pressure is compatibility/load evidence, not proof that MoFlux improved behavior under OpenAI overload.";

  test("records the workload, the policies, the budget, the gates, each arm's aggregate and every run", () => {
    const run = PRESSURED();
    const summary = summarize({ allRunResults: [run] });
    assert.deepEqual(Object.keys(summary), ["schemaVersion", "benchmark", "generatedAt", "mode", "purpose", "runtime", "workload", "policies", "budget", "rateLimitIsolation", "aggregate", "interpretation", "runs", "acceptance"]);
    assert.deepEqual(summary, {
      schemaVersion: 1, benchmark: "openai-live-overload", generatedAt: "2026-12-01T00:00:00.000Z", mode: "compare",
      purpose: "Matched real-OpenAI mixed-workload comparison of no control, an undifferentiated static cap, and Tyr protected admission classes. Single-node data-plane evidence; it does not exercise Latchflo fleet coordination.",
      runtime: { tyr: "0.35.0", model: "gpt-5.6-luna" },
      workload: { runs: 1, seed: 1, durationMs: 1000, interactiveRps: 2, batchRps: 1, batchStartMs: 0, batchDurationMs: 1000, jitterFraction: 0, interactiveInputChars: 80, batchInputChars: 80,
        interactiveMaxOutputTokens: 8, batchMaxOutputTokens: 8, traceFingerprints: ["trace-1"], retryPolicy: "none" },
      policies: {
        static: { maxConcurrent: 3, maxQueue: 0 },
        moflux: { maxConcurrent: 3, maxQueue: 0, admissionClasses: { interactive: { protectedConcurrent: 1, maxConcurrent: 3 }, batch: { protectedConcurrent: 1, maxConcurrent: 3 } },
          note: "This first live experiment isolates protected concurrency. It does not enable a Tyr in-flight token budget or Latchflo coordination." },
      },
      // Three gates and three successful requests at 0.0000088 each.
      budget: { ...BUDGET, measuredSuccessfulUsageCostUsd: 0.0000528,
        note: "Measured cost includes recovery probes plus successful workload responses that returned final usage. The conservative pre-run guard reserves the maximum configured recovery probes and assumes every planned request reaches its configured maximum; it does not know account-wide spend." },
      rateLimitIsolation: { targetRatio: 0.99, timeoutMs: 120_000, maxProbes: 6, expectedGates: 3, passed: true, gates: gates(...ALL) },
      aggregate: { direct: run.arms.direct.summary, static: run.arms.static.summary, moflux: run.arms.moflux.summary },
      interpretation: { directProviderPressureObserved: true, localAdmissionContentionObserved: true, mofluxAdmissionClassProof: true, rateLimitIsolationPassed: true, conclusiveProviderOverloadComparison: true,
        inconclusiveReasons: [], warning: WARNING },
      runs: [run],
      acceptance: { executionCompleted: true, spendGuardPassed: true, matchedTraceByRun: true, mofluxAdmissionClassProof: true, rateLimitIsolationPassed: true },
    });
  });

  test("a clean run is not conclusive, and says what it lacked", () => {
    const clean = runOf({ direct: armOf([ok("direct", "interactive")]), static: armOf([ok("static", "interactive")]), moflux: armOf([ok("moflux", "interactive")]) });
    assert.deepEqual(summarize({ allRunResults: [clean] }).interpretation, {
      directProviderPressureObserved: false, localAdmissionContentionObserved: false, mofluxAdmissionClassProof: true, rateLimitIsolationPassed: true, conclusiveProviderOverloadComparison: false,
      inconclusiveReasons: ["no strict direct-provider overload signal (429, 5xx, or transport failure) was observed", "no local admission contention was observed"], warning: WARNING,
    });
  });

  test("a 5xx or a lost request on the direct arm is pressure too, and a failure that is not overload is not", () => {
    const direct = (record: RequestRecord) => summarize({ allRunResults: [runOf({ ...PRESSURED().arms, direct: armOf([record]) })] }).interpretation.directProviderPressureObserved;
    assert.equal(direct(failedRecord(call("direct", "batch"), 503)), true);
    assert.equal(direct(transportRecord(call("direct", "batch"))), true);
    assert.equal(direct(failedRecord(call("direct", "batch"), 400)), false);
    assert.equal(direct(ok("direct", "batch")), false);
  });

  test("contention on any one arm counts", () => {
    const only = (arm: string) => summarize({ allRunResults: [runOf({ direct: armOf([rejected429(call("direct", "batch"))]), static: armOf([arm === "static" ? local("static", "batch") : ok("static", "batch")]),
      moflux: armOf([arm === "moflux" ? local("moflux", "batch") : ok("moflux", "batch")]) })] }).interpretation;
    assert.deepEqual([only("static").localAdmissionContentionObserved, only("moflux").localAdmissionContentionObserved, only("neither").localAdmissionContentionObserved], [true, true, false]);
    assert.equal(only("moflux").conclusiveProviderOverloadComparison, true);
  });

  test("Tyr must give every response its request's class, except one that never reached it or that the gateway failed", () => {
    const proof = (record: RequestRecord) => summarize({ allRunResults: [runOf({ ...PRESSURED().arms, moflux: armOf([ok("moflux", "interactive"), record]) })] });
    assert.equal(proof({ ...ok("moflux", "interactive"), admissionClass: "batch" }).interpretation.mofluxAdmissionClassProof, false);
    assert.equal(proof({ ...ok("moflux", "interactive"), admissionClass: null }).interpretation.mofluxAdmissionClassProof, false);
    assert.equal(proof({ ...failedRecord(call("moflux", "batch"), 500), admissionClass: null }).interpretation.mofluxAdmissionClassProof, false);
    assert.equal(proof(transportRecord(call("moflux", "batch"))).interpretation.mofluxAdmissionClassProof, true);
    assert.equal(proof({ ...failedRecord(call("moflux", "batch"), 503), failureOrigin: "moflux_gateway", admissionClass: null }).interpretation.mofluxAdmissionClassProof, true);
    const failed = proof({ ...ok("moflux", "interactive"), admissionClass: "batch" });
    assert.deepEqual(failed.interpretation.inconclusiveReasons, ["Tyr did not return the expected bounded admission class for every classified response"]);
    assert.deepEqual([failed.interpretation.conclusiveProviderOverloadComparison, failed.acceptance.mofluxAdmissionClassProof], [false, false]);
  });

  test("every arm of every run needs a gate that passed", () => {
    const missing = summarize({ recoveryGates: gates("direct", "static") });
    assert.deepEqual([missing.rateLimitIsolation.expectedGates, missing.rateLimitIsolation.passed, missing.acceptance.rateLimitIsolationPassed, missing.interpretation.conclusiveProviderOverloadComparison], [3, false, false, false]);
    assert.deepEqual(missing.interpretation.inconclusiveReasons, ["one or more comparison arms did not begin with verified recovered provider rate-limit headroom"]);
    const failed = summarize({ recoveryGates: [...gates("direct", "static"), { run: 1, arm: "moflux", ...gateOf({ passed: false, failureReason: "missing_rate_limit_headers" }) }] });
    assert.equal(failed.rateLimitIsolation.passed, false);
    assert.equal(summarize({ runs: 2, recoveryGates: gates(...ALL) }).rateLimitIsolation.expectedGates, 6);
    assert.equal(summarize({ runs: 2, recoveryGates: [...gates(...ALL), ...gates(...ALL)], allRunResults: [PRESSURED(), PRESSURED()] }).rateLimitIsolation.passed, true);
  });

  test("a run that was stopped is never conclusive, and carries the error last", () => {
    const stopped = summarize({ caughtError: new Error("rate-limit recovery failed before run 1 static: missing_rate_limit_headers") });
    assert.deepEqual([stopped.interpretation.conclusiveProviderOverloadComparison, stopped.acceptance.executionCompleted, stopped.interpretation.inconclusiveReasons], [false, false, []]);
    assert.deepEqual(Object.keys(stopped).slice(-2), ["acceptance", "error"]);
    assert.equal(stopped.error, "rate-limit recovery failed before run 1 static: missing_rate_limit_headers");
  });

  test("where the Tyr configuration was written is recorded before the error", () => {
    const written = summarize({ generatedTyrConfig: "results/runs/openai-live-overload/x/tyr-overload.yaml", caughtError: new Error("stopped") });
    assert.deepEqual(Object.keys(written).slice(-3), ["acceptance", "generatedTyrConfig", "error"]);
    assert.equal(written.generatedTyrConfig, "results/runs/openai-live-overload/x/tyr-overload.yaml");
    assert.equal(Object.hasOwn(summarize({ generatedTyrConfig: "" }), "generatedTyrConfig"), false);
  });

  test("an arm that did not run has an empty aggregate, and the arms that did keep theirs", () => {
    const partial = runOf({ direct: armOf([rejected429(call("direct", "batch"))]) }, { armOrder: ALL });
    const summary = summarize({ allRunResults: [partial], recoveryGates: gates("direct", "static"), caughtError: new Error("stopped") });
    assert.deepEqual(summary.aggregate.static, summarizeArm([], 0));
    assert.deepEqual(summary.aggregate.moflux, summarizeArm([], 0));
    assert.deepEqual(summary.aggregate.direct, summarizeArm(partial.arms.direct.records, 1000));
    assert.deepEqual(summarize({ allRunResults: [], recoveryGates: [] }).aggregate, { direct: summarizeArm([], 0), static: summarizeArm([], 0), moflux: summarizeArm([], 0) });
  });

  test("the aggregate of an arm is over all of its runs", () => {
    const second = runOf({ direct: armOf([ok("direct", "batch")], { elapsedMs: 500 }), static: armOf([ok("static", "batch")]), moflux: armOf([ok("moflux", "batch")]) }, { run: 2, seed: 2 });
    const summary = summarize({ runs: 2, allRunResults: [PRESSURED(), second], recoveryGates: [...gates(...ALL), ...gates(...ALL)] });
    assert.deepEqual(summary.aggregate.direct, summarizeArm([...PRESSURED().arms.direct.records, ...second.arms.direct.records], 1500));
    // Six gates and six successful requests at 0.0000088 each.
    assert.equal(summary.budget.measuredSuccessfulUsageCostUsd, 0.0001056);
  });

  test("an arm that was left out has no policy, no aggregate and no say", () => {
    const run = runOf({ static: armOf([ok("static", "interactive"), local("static", "batch")]) });
    const summary = summarize({ arms: ["static"], allRunResults: [run], recoveryGates: gates("static") });
    assert.deepEqual([summary.runtime.tyr, summary.policies.moflux, summary.policies.static, Object.keys(summary.aggregate)], [null, null, { maxConcurrent: 3, maxQueue: 0 }, ["static"]]);
    // Without a direct arm a comparison is never conclusive, and no reason is listed for it.
    assert.deepEqual(summary.interpretation, { directProviderPressureObserved: false, localAdmissionContentionObserved: true, mofluxAdmissionClassProof: true, rateLimitIsolationPassed: true,
      conclusiveProviderOverloadComparison: false, inconclusiveReasons: [], warning: WARNING });
    assert.equal(summarize({ arms: ["direct", "moflux"], allRunResults: [runOf({ direct: PRESSURED().arms.direct, moflux: PRESSURED().arms.moflux })], recoveryGates: gates("direct", "moflux") }).policies.static, null);
  });

  test("the acceptance checks the plan's cost against the cap, and each arm's trace against its run's", () => {
    assert.equal(summarize({ worstCaseUsd: 0.18 }).acceptance.spendGuardPassed, true);
    assert.equal(summarize({ worstCaseUsd: 0.180001 }).acceptance.spendGuardPassed, false);
    const other = runOf({ ...PRESSURED().arms, static: armOf([local("static", "batch")], { fingerprint: "another" }) });
    assert.equal(summarize({ allRunResults: [other] }).acceptance.matchedTraceByRun, false);
    assert.equal(summarize({ allRunResults: [] }).acceptance.matchedTraceByRun, true);
  });
});
