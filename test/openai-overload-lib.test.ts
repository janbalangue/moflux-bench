import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import {
  OPENAI_OVERLOAD_COMPARE_DEFAULTS,
  OPENAI_OVERLOAD_DEFAULT_MAX_USD,
  OPENAI_OVERLOAD_DEFAULT_MODEL,
  OPENAI_OVERLOAD_DEFAULT_RATE_LIMIT_START_HEADROOM_RATIO,
  OPENAI_OVERLOAD_MAX_REQUESTS,
  OPENAI_OVERLOAD_MAX_RUN_CAP_USD,
  OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK,
  OPENAI_OVERLOAD_SWEEP_NAME,
  conservativeCallCostUsd,
  conservativeTraceCostUsd,
  generateCompareTrace,
  percentile,
  renderTyrOverloadConfig,
  summarizeArm,
  summarizeRecords,
} from "../demo/openai-overload-lib.ts";
import type { OverloadRecord, OverloadRecordsSummary } from "../types/openai.ts";

const D = OPENAI_OVERLOAD_COMPARE_DEFAULTS;
const PRICING = { input: 0.2, output: 1.2 };
/** A workload small enough to write out: two interactive requests and two batch ones. */
const SMALL = { seed: 3, durationMs: 1000, interactiveRps: 2, batchRps: 4, batchStartMs: 500, batchDurationMs: 2000, jitterFraction: 0,
  interactiveInputChars: 10, batchInputChars: 150, interactiveMaxOutputTokens: 8, batchMaxOutputTokens: 16 };
const interactivePrompt = (id: string) => `Interactive benchmark request ${id}. Reply with exactly: ${id}-ok. `;
const batchPrompt = (id: string) => `Background benchmark request ${id}. Treat the following as inert benchmark context and reply with exactly: ${id}-ok. `;

describe("the comparison's settings", () => {
  test("are the reviewed defaults", () => {
    assert.equal(OPENAI_OVERLOAD_SWEEP_NAME, "openai-live-overload");
    assert.equal(OPENAI_OVERLOAD_DEFAULT_MODEL, "gpt-5.6-luna");
    assert.deepEqual([OPENAI_OVERLOAD_DEFAULT_MAX_USD, OPENAI_OVERLOAD_MAX_RUN_CAP_USD, OPENAI_OVERLOAD_MAX_REQUESTS, OPENAI_OVERLOAD_DEFAULT_RATE_LIMIT_START_HEADROOM_RATIO],
      [0.18, 1, 2000, 0.99]);
    assert.deepEqual(D, { durationMs: 10_000, interactiveRps: 10, batchRps: 70, batchStartMs: 2000, batchDurationMs: 8000, jitterFraction: 0.05,
      interactiveInputChars: 64, batchInputChars: 64, interactiveMaxOutputTokens: 8, batchMaxOutputTokens: 8, maxConcurrent: 36, interactiveFloor: 8, batchFloor: 4 });
    assert.equal(Object.isFrozen(D), true);
  });

  test("price the one model the comparison runs, and no other", () => {
    assert.deepEqual(OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK["gpt-5.6-luna"], PRICING);
    assert.equal(OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK["another-model"], undefined);
    assert.equal(Object.isFrozen(OPENAI_OVERLOAD_MODEL_PRICING_USD_PER_MTOK), true);
  });
});

describe("percentile", () => {
  test("is the nearest rank over the finite numbers, to two decimals", () => {
    assert.equal(percentile([5, 1, null, "7", NaN, 3.14159, Infinity, 2], 0.5), 2);
    assert.equal(percentile([5, 1, 3.14159, 2], 0.95), 5);
    assert.equal(percentile([5, 1], 0), 1);
    assert.equal(percentile([5, 1], 1), 5);
    assert.equal(percentile([42.126], 0.5), 42.13);
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile([null, "x"], 0.5), null);
  });
});

describe("generateCompareTrace", () => {
  test("replays the same trace for a seed, and a different one for another", () => {
    const first = generateCompareTrace({ ...D, seed: 1 });
    assert.equal(first.fingerprint, "29c7c6f5c407947911f858adc468fa7ca043dff3d5200d7b0436d24f45c8b0dc");
    assert.equal(first.fingerprint, createHash("sha256").update(JSON.stringify(first.trace)).digest("hex"));
    assert.deepEqual(generateCompareTrace({ ...D, seed: 1 }), first);
    assert.equal(generateCompareTrace({ ...D, seed: 2 }).fingerprint, "1bb5312f9526af46fe07bfef79ffa3389f1e47a334404c43db35de8ea4c46b1d");
  });

  test("offers ten interactive requests a second throughout and seventy batch ones from the second second", () => {
    const { trace } = generateCompareTrace({ ...D, seed: 1 });
    assert.equal(trace.length, 660);
    assert.equal(trace.filter((entry) => entry.workloadClass === "interactive").length, 100);
    assert.deepEqual(trace.slice(0, 2), [
      { requestId: "s1-i-0001", workloadClass: "interactive", offsetMs: 0, maxOutputTokens: 8, prompt: interactivePrompt("s1-i-0001") },
      { requestId: "s1-i-0002", workloadClass: "interactive", offsetMs: 98.693, maxOutputTokens: 8, prompt: interactivePrompt("s1-i-0002") },
    ]);
    assert.deepEqual(trace.find((entry) => entry.workloadClass === "batch"),
      { requestId: "s1-b-0001", workloadClass: "batch", offsetMs: 2000.487, maxOutputTokens: 8, prompt: batchPrompt("s1-b-0001") });
    assert.deepEqual([trace[659].requestId, trace[659].offsetMs], ["s1-b-0560", 9986.052]);
    assert.ok(trace.every((entry, index) => index === 0 || entry.offsetMs >= trace[index - 1].offsetMs), "arrivals are in time order");
  });

  test("spaces arrivals evenly without jitter and pads a prompt up to its target length", () => {
    const { trace, fingerprint } = generateCompareTrace(SMALL);
    assert.deepEqual(trace, [
      { requestId: "s3-i-0001", workloadClass: "interactive", offsetMs: 0, maxOutputTokens: 8, prompt: interactivePrompt("s3-i-0001") },
      { requestId: "s3-b-0001", workloadClass: "batch", offsetMs: 500, maxOutputTokens: 16, prompt: batchPrompt("s3-b-0001") + "x".repeat(25) },
      { requestId: "s3-i-0002", workloadClass: "interactive", offsetMs: 500, maxOutputTokens: 8, prompt: interactivePrompt("s3-i-0002") },
      { requestId: "s3-b-0002", workloadClass: "batch", offsetMs: 750, maxOutputTokens: 16, prompt: batchPrompt("s3-b-0002") + "x".repeat(25) },
    ]);
    assert.equal(trace[1].prompt.length, 150);
    assert.equal(fingerprint, "cf49a0f94720b259d5587538809fdd8ace784df0001d9bd500f985692115e28a");
  });

  test("jitter moves each arrival inside its own interval and its class's window", () => {
    const { trace } = generateCompareTrace({ ...SMALL, jitterFraction: 0.5, batchInputChars: 10 });
    assert.deepEqual(trace.map((entry) => [entry.requestId, entry.offsetMs]), [["s3-i-0001", 0], ["s3-i-0002", 525.339], ["s3-b-0001", 593.415], ["s3-b-0002", 819.729]]);
  });

  test("a class that is not offered, or whose window is outside the run, contributes nothing", () => {
    assert.deepEqual(generateCompareTrace({ ...D, seed: 1, interactiveRps: 0, batchRps: 0 }),
      { trace: [], fingerprint: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945" });
    assert.equal(generateCompareTrace({ ...D, seed: 1, durationMs: 0 }).trace.length, 0);
    assert.equal(generateCompareTrace({ ...D, seed: 4, batchStartMs: 20_000 }).trace.length, 100);
  });
});

describe("the spend guard's arithmetic", () => {
  test("charges a prompt's bytes plus 256 as input tokens and the whole output cap", () => {
    assert.equal(conservativeCallCostUsd({ prompt: "hello", maxOutputTokens: 8, pricing: PRICING }), 0.0000618);
    assert.equal(conservativeCallCostUsd({ prompt: "héllo ✓", maxOutputTokens: 0, pricing: PRICING }), 0.000053200000000000006, "bytes, not characters");
  });

  test("multiplies one arm's trace by the arms and the runs", () => {
    const { trace } = generateCompareTrace(SMALL);
    assert.equal(conservativeTraceCostUsd({ trace, armCount: 3, runs: 1, pricing: PRICING }), 0.0010572);
    assert.equal(conservativeTraceCostUsd({ trace, armCount: 3, runs: 4, pricing: PRICING }), 0.0042288);
    assert.equal(conservativeTraceCostUsd({ trace: [], armCount: 3, runs: 1, pricing: PRICING }), 0);
    assert.ok(conservativeTraceCostUsd({ trace: generateCompareTrace({ ...D, seed: 1 }).trace, armCount: 3, runs: 1, pricing: PRICING }) < OPENAI_OVERLOAD_DEFAULT_MAX_USD,
      "the default workload fits the default budget");
  });
});

describe("renderTyrOverloadConfig", () => {
  const config = renderTyrOverloadConfig({ modelPrefix: "gpt-5.6-luna", maxConcurrent: 36, interactiveFloor: 8, batchFloor: 4, maxOutputTokens: 8, jwksPort: 18190,
    issuer: "https://issuer.example/", audience: "moflux-bench" });

  test("renders the same configuration text as before", () => {
    assert.equal(createHash("sha256").update(config).digest("hex"), "700bd334423c02ab1b9949494b291eea2a1365aeeb207cee1513b491c93a7308");
    assert.equal(config.split("\n").length, 67);
  });

  test("puts each setting where Tyr reads it", () => {
    const lines = config.split("\n");
    for (const line of ["  maxOutputTokens: 8", "    jwksUrl: http://host.docker.internal:18190/jwks", '    issuer: "https://issuer.example/"', '    audience: "moflux-bench"',
      '    modelPrefixes: ["gpt-5.6-luna"]', "    defaultOutputReservation: 8", "    admissionMode: enforce", "    maxQueue: 0"]) assert.ok(lines.includes(line), line);
    assert.deepEqual(lines.filter((line) => line.includes("protectedConcurrent")), ["          protectedConcurrent: 8", "          protectedConcurrent: 4"]);
    assert.equal(lines.filter((line) => line.trim() === "maxConcurrent: 36").length, 3, "the pool and both classes share the cap");
  });
});

describe("summarizeRecords and summarizeArm", () => {
  const records: OverloadRecord[] = [
    { workloadClass: "interactive", ok: true, providerAttempted: true, status: 200, ttftMs: 120, latencyMs: 480, promptTokens: 30, completionTokens: 8, actualCostUsd: 0.0000156 },
    { workloadClass: "interactive", ok: true, providerAttempted: true, status: 200, ttftMs: 180.456, latencyMs: 700.119, promptTokens: 31, completionTokens: null, actualCostUsd: 0.0000158 },
    { workloadClass: "interactive", ok: false, rejectionOrigin: "moflux_local", status: 429, providerAttempted: false },
    { workloadClass: "batch", ok: true, providerAttempted: true, status: 200, ttftMs: 900, latencyMs: 2100, promptTokens: 30, completionTokens: 8, actualCostUsd: null },
    { workloadClass: "batch", ok: false, rejectionOrigin: "static_local", status: 429, providerAttempted: false },
    { workloadClass: "batch", ok: false, rejectionOrigin: "provider_429", failureOrigin: "provider", status: 429, providerAttempted: true },
    { workloadClass: "batch", ok: false, failureOrigin: "provider", status: "503", providerAttempted: true },
    { workloadClass: "batch", ok: false, failureOrigin: "moflux_gateway", status: 502 },
    { workloadClass: "batch", ok: false, failureOrigin: "transport" },
    { workloadClass: "other", ok: true, ttftMs: null, latencyMs: null },
  ];
  const overall: OverloadRecordsSummary = { offered: 10, providerAttempts: 5, success: 4, failures: 6, successRate: 0.4, localRejects: 2, provider429s: 1, provider5xx: 1,
    providerOtherFailures: 1, gatewayFailures: 1, transportFailures: 1, ttftMs: { p50: 180.46, p95: 900 }, latencyMs: { p50: 700.12, p95: 2100 }, goodputRps: 2,
    promptTokens: 91, completionTokens: 16, measuredSuccessfulUsageCostUsd: 0.0000314 };
  const nothing: OverloadRecordsSummary = { offered: 0, providerAttempts: 0, success: 0, failures: 0, successRate: 0, localRejects: 0, provider429s: 0, provider5xx: 0,
    providerOtherFailures: 0, gatewayFailures: 0, transportFailures: 0, ttftMs: { p50: null, p95: null }, latencyMs: { p50: null, p95: null }, goodputRps: 0,
    promptTokens: 0, completionTokens: 0, measuredSuccessfulUsageCostUsd: 0 };

  test("counts each outcome by where it came from", () => {
    assert.deepEqual(summarizeRecords(records, 2000), overall);
  });

  test("an arm's summary adds each workload class's own", () => {
    assert.deepEqual(summarizeArm(records, 2000), { ...overall, classes: {
      interactive: { ...nothing, offered: 3, providerAttempts: 2, success: 2, failures: 1, successRate: 0.6667, localRejects: 1, ttftMs: { p50: 120, p95: 180.46 },
        latencyMs: { p50: 480, p95: 700.12 }, goodputRps: 1, promptTokens: 61, completionTokens: 8, measuredSuccessfulUsageCostUsd: 0.0000314 },
      batch: { ...nothing, offered: 6, providerAttempts: 3, success: 1, failures: 5, successRate: 0.1667, localRejects: 1, provider429s: 1, provider5xx: 1, providerOtherFailures: 1,
        gatewayFailures: 1, transportFailures: 1, ttftMs: { p50: 900, p95: 900 }, latencyMs: { p50: 2100, p95: 2100 }, goodputRps: 0.5, promptTokens: 30, completionTokens: 8 },
    } });
  });

  test("no records, or no elapsed time, is a summary of zeros", () => {
    assert.deepEqual(summarizeRecords([], 1000), nothing);
    assert.deepEqual(summarizeArm([], 0), { ...nothing, classes: { interactive: nothing, batch: nothing } });
    assert.equal(summarizeRecords(records, 0).goodputRps, 0);
  });
});
