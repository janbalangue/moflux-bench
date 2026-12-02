import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CALIBRATION_RESPONSE_PLACEHOLDER,
  calibrationSampleRequest,
  checkedRateLimitIsolation,
  parseResetDurationMs,
  parseRetryAfterMs,
  rateLimitRecovery,
  rateLimitSnapshot,
  recoveryProbeSampleRequest,
  summarizeRateLimitHeadroom,
} from "../demo/openai-overload-recovery-lib.ts";
import type { ProviderCall } from "../demo/openai-overload-provider-lib.ts";
import type { RateLimitHeaders, RequestRecord } from "../types/openai.ts";
import { HEALTHY, failedRecord, okRecord, rejected429, scriptedSender, transportRecord } from "./openai-overload-support.ts";

// Every expected value and message here was recorded from the code as it stood in the JavaScript openai-overload script at v0.54.0.
// The gate's probes are answered from a script, and its waits are noted instead of slept, except where a test says otherwise.

const BASE = "OpenAI overload calibration. Reply exactly: calibration-response-placeholder-0000000000000000. ";
const metric = (limit: number | null, remaining: number | null, ratio: number | null, reset: string | null, resetMs: number | null) => ({ limit, remaining, ratio, reset, resetMs });
const LOW_REQUESTS: RateLimitHeaders = { ...HEALTHY, remainingRequests: "10", resetRequests: "20ms" };
const LOW_TOKENS: RateLimitHeaders = { ...HEALTHY, remainingTokens: "5000", resetTokens: "30ms" };
const LOW_BOTH: RateLimitHeaders = { limitRequests: "100", remainingRequests: "3", resetRequests: "10ms", limitTokens: "100000", remainingTokens: "2000", resetTokens: "15ms" };
const OPTIONS = { targetRatio: 0.99, timeoutMs: 60_000, maxProbes: 3 };

/** A gate whose probes get `answers` in turn (the last one again after that), with its waits noted. */
function gate(answers: readonly ((call: ProviderCall) => RequestRecord)[], directUrl = "http://127.0.0.1:1/v1/chat/completions") {
  const waits: number[] = [];
  const sender = scriptedSender((call, index) => answers[Math.min(index, answers.length) - 1](call));
  const wait = rateLimitRecovery({ providerRequest: sender.providerRequest, directUrl, sleep: async (ms) => { waits.push(ms); } });
  return { wait, waits, calls: sender.calls };
}
const withHeaders = (rateLimit: RateLimitHeaders | undefined, change: Partial<RequestRecord> = {}) => (call: ProviderCall): RequestRecord => ({ ...okRecord(call), rateLimit, ...change });

describe("parseResetDurationMs", () => {
  test("adds up the units of a duration", () => {
    for (const [value, expected] of [["1s", 1000], ["250ms", 250], ["6m0s", 360_000], ["1h2m3.5s", 3_723_500], ["0.5s", 500], ["1m", 60_000], [" 250 MS ", 250], ["1 s 2 ms", 1002], ["1h1h", 7_200_000], ["0s", 0]] as const) {
      assert.equal(parseResetDurationMs(value), expected, value);
    }
  });

  test("is null for anything that is not wholly a duration", () => {
    for (const value of ["", " ", "soon", "5", "1s later", "s", "1.s", "-1s", "1e3ms", "00:01", null, undefined, 7, ["1s"]]) {
      assert.equal(parseResetDurationMs(value), null, JSON.stringify(value));
    }
  });
});

describe("parseRetryAfterMs", () => {
  test("reads a number as seconds", () => {
    for (const [value, expected] of [["0", 0], ["1", 1000], ["0.05", 50], ["120", 120_000], ["1e2", 100_000], ["0x10", 16_000], [" 2 ", 2000]] as const) assert.equal(parseRetryAfterMs(value), expected, value);
  });

  test("reads a date as the time from now, and never as a wait below zero", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1, 12, 0, 0) });
    assert.equal(parseRetryAfterMs("Tue, 01 Dec 2026 12:00:30 GMT"), 30_000);
    assert.equal(parseRetryAfterMs("2026-12-01T12:01:00Z"), 60_000);
    assert.equal(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT"), 0);
    // A negative number is not a count of seconds. It is read as a date, and as one it is the year 1 BC.
    assert.equal(parseRetryAfterMs("-1"), 0);
  });

  test("is null for what is neither", () => {
    for (const value of ["", " ", "later", "Infinity", null, undefined, 3]) assert.equal(parseRetryAfterMs(value), null, JSON.stringify(value));
  });
});

describe("rateLimitSnapshot", () => {
  test("gives each limit, what is left of it and when it resets", () => {
    assert.deepEqual(rateLimitSnapshot({ ...HEALTHY, resetTokens: "6m0s" }), {
      requests: metric(100, 99, 0.99, "1ms", 1),
      tokens: metric(100_000, 99_990, 0.9999, "6m0s", 360_000),
    });
  });

  test("rounds the share to four places and never lets it pass 1", () => {
    assert.deepEqual(rateLimitSnapshot({ limitRequests: "3", remainingRequests: "1", resetRequests: "soon", limitTokens: "100", remainingTokens: "250", resetTokens: "1h2m3.5s" }), {
      requests: metric(3, 1, 0.3333, "soon", null),
      tokens: metric(100, 250, 1, "1h2m3.5s", 3_723_500),
    });
  });

  test("has no share without a usable limit", () => {
    assert.deepEqual(rateLimitSnapshot({ limitRequests: "many", remainingRequests: "250", resetRequests: " 250 MS ", limitTokens: "0", remainingTokens: "0", resetTokens: "" }), {
      requests: metric(null, 250, null, " 250 MS ", 250),
      tokens: metric(null, 0, null, "", null),
    });
  });

  test("reads a remaining header that was not sent as nothing left", () => {
    // Number(null) is 0. With the limit present this looks like a limit that is used up, not like a missing header.
    assert.deepEqual(rateLimitSnapshot({ limitRequests: "100", remainingRequests: null, resetRequests: "1s", limitTokens: null, remainingTokens: null, resetTokens: null }), {
      requests: metric(100, 0, 0, "1s", 1000),
      tokens: metric(null, 0, null, null, null),
    });
  });

  test("is all null for a record that has no headers at all", () => {
    const nothing = { requests: metric(null, null, null, null, null), tokens: metric(null, null, null, null, null) };
    assert.deepEqual(rateLimitSnapshot(undefined), nothing);
    assert.deepEqual(rateLimitSnapshot(null), nothing);
    assert.deepEqual(rateLimitSnapshot({}), nothing);
  });
});

describe("checkedRateLimitIsolation", () => {
  test("returns settings inside the limits as they are", () => {
    for (const options of [{ targetRatio: 0.99, timeoutMs: 120_000, maxProbes: 6 }, { targetRatio: 1, timeoutMs: 1000, maxProbes: 1 }, { targetRatio: 0.000001, timeoutMs: 600_000, maxProbes: 20 }]) {
      assert.deepEqual(checkedRateLimitIsolation(options), options);
    }
  });

  test("refuses a target share that is not above 0 and at most 1", () => {
    for (const targetRatio of [0, -0.1, 1.01, NaN, Infinity]) {
      assert.throws(() => checkedRateLimitIsolation({ ...OPTIONS, targetRatio }), { message: "--rate-limit-start-headroom-ratio must be > 0 and <= 1" });
    }
  });

  test("refuses a timeout that is not a whole number from 1000 to 600000", () => {
    for (const timeoutMs of [999, 600_001, 1000.5, NaN]) {
      assert.throws(() => checkedRateLimitIsolation({ ...OPTIONS, timeoutMs }), { message: "--rate-limit-recovery-timeout-ms must be an integer from 1000 to 600000" });
    }
  });

  test("refuses a probe count that is not a whole number from 1 to 20", () => {
    for (const maxProbes of [0, 21, 2.5, NaN]) {
      assert.throws(() => checkedRateLimitIsolation({ ...OPTIONS, maxProbes }), { message: "--rate-limit-recovery-max-probes must be an integer from 1 to 20" });
    }
  });

  test("names the first setting that is wrong", () => {
    assert.throws(() => checkedRateLimitIsolation({ targetRatio: 2, timeoutMs: 1, maxProbes: 0 }), { message: "--rate-limit-start-headroom-ratio must be > 0 and <= 1" });
    assert.throws(() => checkedRateLimitIsolation({ targetRatio: 1, timeoutMs: 1, maxProbes: 0 }), { message: "--rate-limit-recovery-timeout-ms must be an integer from 1000 to 600000" });
  });
});

describe("the sample requests", () => {
  test("a calibration request is padded to its size and asks for the placeholder", () => {
    assert.equal(CALIBRATION_RESPONSE_PLACEHOLDER, "calibration-response-placeholder-0000000000000000");
    assert.equal(BASE.length, 95);
    assert.deepEqual(calibrationSampleRequest({ inputChars: 128, maxOutputTokens: 8 }), { requestId: "calibration", workloadClass: "calibration", prompt: `${BASE}${"x".repeat(33)}`, maxOutputTokens: 8 });
    assert.equal(calibrationSampleRequest({ inputChars: 20_000, maxOutputTokens: 1024 }).prompt.length, 20_000);
  });

  test("a size at or under the instruction's own length adds no padding", () => {
    for (const inputChars of [0, 10, 80, 95]) {
      assert.deepEqual(calibrationSampleRequest({ inputChars, maxOutputTokens: 3 }), { requestId: "calibration", workloadClass: "calibration", prompt: BASE, maxOutputTokens: 3 });
    }
    assert.equal(calibrationSampleRequest({ inputChars: 96, maxOutputTokens: 3 }).prompt, `${BASE}x`);
  });

  test("a recovery probe is the smallest of them", () => {
    assert.deepEqual(recoveryProbeSampleRequest(), { requestId: "calibration", workloadClass: "calibration", prompt: BASE, maxOutputTokens: 8 });
  });
});

describe("rateLimitRecovery", () => {
  test("passes at the first probe when both limits are at the target", async () => {
    const { wait, waits, calls } = gate([okRecord]);
    const result = await wait({ label: "compare-run-1-direct", options: OPTIONS });
    assert.deepEqual(Object.keys(result), ["label", "passed", "targetRatio", "probes", "waitedMs", "startHeadroom", "measuredSuccessfulUsageCostUsd", "observations"]);
    assert.deepEqual({ ...result, waitedMs: 0 }, {
      label: "compare-run-1-direct", passed: true, targetRatio: 0.99, probes: 1, waitedMs: 0,
      startHeadroom: { requests: metric(100, 99, 0.99, "1ms", 1), tokens: metric(100_000, 99_990, 0.9999, "1ms", 1) },
      measuredSuccessfulUsageCostUsd: 0.0000088,
      observations: [{ probe: 1, status: 200, provider429: false, failureOrigin: null, retryAfter: null, requests: metric(100, 99, 0.99, "1ms", 1), tokens: metric(100_000, 99_990, 0.9999, "1ms", 1) }],
    });
    assert.ok(result.waitedMs >= 0 && +result.waitedMs.toFixed(2) === result.waitedMs);
    assert.deepEqual(waits, []);
    assert.equal(calls.length, 1);
  });

  test("sends each probe straight to the provider, named after the gate and its turn", async () => {
    const { wait, calls } = gate([withHeaders(LOW_BOTH), okRecord], "http://127.0.0.1:9/v1/chat/completions");
    await wait({ label: "calibration rps 2.5/first", options: OPTIONS });
    assert.deepEqual(calls, [1, 2].map((turn) => ({
      arm: "direct",
      request: {
        requestId: `rate-limit-probe-calibration-rps-2-5-first-${turn}`, workloadClass: "calibration", maxOutputTokens: 8,
        prompt: `OpenAI overload calibration. Reply exactly: rate-limit-probe-calibration-rps-2-5-first-${turn}-ok. `,
      },
      url: "http://127.0.0.1:9/v1/chat/completions", identityToken: null, run: 0, scheduledOffsetMs: 0, dispatchDelayMs: 0,
    })));
  });

  test("waits out a limit that is low by its own reset, and probes again", async () => {
    for (const [headers, expectedWait] of [[LOW_REQUESTS, 250], [{ ...LOW_REQUESTS, resetRequests: "1s" }, 1100], [{ ...LOW_TOKENS, resetTokens: "2s" }, 2100], [{ ...LOW_BOTH, resetRequests: "1s", resetTokens: "3s" }, 3100],
      [{ ...LOW_BOTH, resetRequests: "soon", resetTokens: "" }, 250]] as const) {
      const { wait, waits } = gate([withHeaders(headers), okRecord]);
      const result = await wait({ label: "gate", options: OPTIONS });
      assert.deepEqual([result.passed, result.probes, result.observations.length, result.measuredSuccessfulUsageCostUsd], [true, 2, 2, 0.0000176]);
      assert.deepEqual(waits, [expectedWait]);
    }
  });

  test("a limit that is high enough is not waited for, however far off its reset", async () => {
    const { wait, waits } = gate([withHeaders({ ...LOW_REQUESTS, resetRequests: "30ms", resetTokens: "1h" }), okRecord]);
    await wait({ label: "gate", options: OPTIONS });
    assert.deepEqual(waits, [250]);
  });

  test("a 429 is waited out by its retry-after, and is not a failure of the gate", async () => {
    for (const [retryAfter, expectedWait] of [["2", 2100], ["0.05", 250], ["later", 250], [null, 250]] as const) {
      const { wait, waits } = gate([(call) => ({ ...rejected429(call), retryAfter }), okRecord]);
      const result = await wait({ label: "gate", options: OPTIONS });
      assert.deepEqual([result.passed, result.probes, result.measuredSuccessfulUsageCostUsd], [true, 2, 0.0000088]);
      assert.deepEqual(result.observations[0], { probe: 1, status: 429, provider429: true, failureOrigin: null, retryAfter, requests: metric(100, 99, 0.99, "1ms", 1), tokens: metric(100_000, 99_990, 0.9999, "1ms", 1) });
      assert.deepEqual(waits, [expectedWait]);
    }
  });

  test("the longest of the waits is taken, and none runs past the timeout", async () => {
    const { wait, waits } = gate([(call) => ({ ...rejected429(call), rateLimit: { ...LOW_BOTH, resetRequests: "1s", resetTokens: "2s" }, retryAfter: "5" }), okRecord]);
    await wait({ label: "gate", options: OPTIONS });
    assert.deepEqual(waits, [5100]);
    const short = gate([withHeaders({ ...LOW_REQUESTS, resetRequests: "1h" }), okRecord]);
    await short.wait({ label: "gate", options: { ...OPTIONS, timeoutMs: 2000 } });
    assert.equal(short.waits.length, 1);
    assert.ok(short.waits[0] > 1900 && short.waits[0] <= 2000);
  });

  test("ends at once when a probe has no rate-limit headers to read", async () => {
    for (const rateLimit of [undefined, { ...HEALTHY, limitTokens: null }, { ...HEALTHY, limitRequests: "0" }, { ...HEALTHY, limitRequests: "many" }]) {
      const { wait, waits, calls } = gate([withHeaders(rateLimit), okRecord]);
      const result = await wait({ label: "gate", options: OPTIONS });
      assert.deepEqual(Object.keys(result), ["label", "passed", "targetRatio", "probes", "waitedMs", "startHeadroom", "measuredSuccessfulUsageCostUsd", "failureReason", "observations"]);
      assert.deepEqual([result.passed, result.probes, result.failureReason, result.measuredSuccessfulUsageCostUsd], [false, 1, "missing_rate_limit_headers", 0.0000088]);
      assert.deepEqual(result.startHeadroom, rateLimitSnapshot(rateLimit));
      assert.deepEqual([waits, calls.length], [[], 1]);
    }
  });

  test("a probe that got no answer has no headers either", async () => {
    const { wait } = gate([transportRecord]);
    const result = await wait({ label: "gate", options: OPTIONS });
    assert.deepEqual([result.passed, result.failureReason, result.measuredSuccessfulUsageCostUsd], [false, "missing_rate_limit_headers", 0]);
    assert.deepEqual(result.observations, [{ probe: 1, status: null, provider429: false, failureOrigin: "transport", retryAfter: null, requests: metric(null, null, null, null, null), tokens: metric(null, null, null, null, null) }]);
  });

  test("ends at once when a probe fails for a reason that is not a 429", async () => {
    for (const status of [500, 400]) {
      const { wait, waits } = gate([(call) => failedRecord(call, status), okRecord]);
      const result = await wait({ label: "gate", options: OPTIONS });
      assert.deepEqual([result.passed, result.probes, result.failureReason], [false, 1, "recovery_probe_provider"]);
      assert.deepEqual(waits, []);
    }
    const late = gate([withHeaders(LOW_BOTH), (call) => ({ ...failedRecord(call, 503), failureOrigin: "moflux_gateway" })]);
    assert.deepEqual((({ passed, probes, failureReason }) => [passed, probes, failureReason])(await late.wait({ label: "gate", options: OPTIONS })), [false, 2, "recovery_probe_moflux_gateway"]);
  });

  test("gives up after the last probe, with the limits as that probe saw them", async () => {
    const { wait, waits, calls } = gate([withHeaders(LOW_BOTH)]);
    const result = await wait({ label: "gate", options: OPTIONS });
    assert.deepEqual(Object.keys(result), ["label", "passed", "targetRatio", "probes", "waitedMs", "startHeadroom", "measuredSuccessfulUsageCostUsd", "failureReason", "observations"]);
    assert.deepEqual([result.passed, result.probes, result.failureReason, result.measuredSuccessfulUsageCostUsd], [false, 3, "rate_limit_headroom_not_recovered", 0.0000264]);
    assert.deepEqual(result.startHeadroom, { requests: metric(100, 3, 0.03, "10ms", 10), tokens: metric(100_000, 2000, 0.02, "15ms", 15) });
    assert.deepEqual([waits, calls.length], [[250, 250], 3]);
  });

  test("gives up when the timeout has passed, before the probes run out", async () => {
    const slow = scriptedSender(async (call) => { await new Promise((resolve) => setTimeout(resolve, 15)); return withHeaders(LOW_BOTH)(call); });
    const waits: number[] = [];
    const wait = rateLimitRecovery({ providerRequest: slow.providerRequest, directUrl: "http://127.0.0.1:1/x", sleep: async (ms) => { waits.push(ms); } });
    const result = await wait({ label: "gate", options: { targetRatio: 0.99, timeoutMs: 10, maxProbes: 20 } });
    assert.deepEqual([result.passed, result.probes, result.failureReason, waits], [false, 1, "rate_limit_headroom_not_recovered", []]);
    assert.ok(result.waitedMs >= 10);
  });

  test("the target decides what counts as recovered", async () => {
    const sixty: RateLimitHeaders = { ...HEALTHY, remainingRequests: "60", remainingTokens: "70000" };
    assert.equal((await gate([withHeaders(sixty)]).wait({ label: "gate", options: { ...OPTIONS, targetRatio: 0.6 } })).passed, true);
    assert.equal((await gate([withHeaders(sixty)]).wait({ label: "gate", options: { ...OPTIONS, targetRatio: 0.61, maxProbes: 1 } })).passed, false);
    assert.equal((await gate([withHeaders({ ...HEALTHY, remainingRequests: "100", remainingTokens: "100000" })]).wait({ label: "gate", options: { ...OPTIONS, targetRatio: 1 } })).passed, true);
  });

  test("with no probes allowed it fails without sending one", async () => {
    const { wait, calls } = gate([okRecord]);
    const result = await wait({ label: "gate", options: { ...OPTIONS, maxProbes: 0 } });
    assert.deepEqual({ ...result, waitedMs: 0 }, { label: "gate", passed: false, targetRatio: 0.99, probes: 0, waitedMs: 0, startHeadroom: null, measuredSuccessfulUsageCostUsd: 0,
      failureReason: "rate_limit_headroom_not_recovered", observations: [] });
    assert.equal(calls.length, 0);
  });

  test("waits for real when it is not given another way to", async () => {
    const sender = scriptedSender((call, index) => (index === 1 ? withHeaders(LOW_REQUESTS)(call) : okRecord(call)));
    const wait = rateLimitRecovery({ providerRequest: sender.providerRequest, directUrl: "http://127.0.0.1:1/x" });
    const result = await wait({ label: "gate", options: OPTIONS });
    assert.deepEqual([result.passed, result.probes], [true, 2]);
    assert.ok(result.waitedMs >= 240);
  });
});

describe("summarizeRateLimitHeadroom", () => {
  const headers = (limitRequests: string | null, remainingRequests: string | null, limitTokens: string | null, remainingTokens: string | null): { rateLimit: RateLimitHeaders } =>
    ({ rateLimit: { limitRequests, remainingRequests, resetRequests: null, limitTokens, remainingTokens, resetTokens: null } });

  test("counts the responses that reported a limit at or under the threshold", () => {
    assert.deepEqual(summarizeRateLimitHeadroom([
      headers("100", "99", "1000", "20"), headers("100", "5", "1000", "500"), headers("100", "3", "1000", "1000"), headers("100", null, null, "7"), {}, headers("0", "0", "many", "1"),
    ], { thresholdRatio: 0.05 }), {
      thresholdRatio: 0.05,
      requests: { samples: 4, minRatio: 0, p10Ratio: 0, lowSamples: 3 },
      tokens: { samples: 3, minRatio: 0.02, p10Ratio: 0.02, lowSamples: 1 },
      lowRequestSamples: 3,
      lowTokenSamples: 1,
    });
  });

  test("has nothing to count without records, or without headers on them", () => {
    const nothing = { thresholdRatio: 0.5, requests: { samples: 0, minRatio: null, p10Ratio: null, lowSamples: 0 }, tokens: { samples: 0, minRatio: null, p10Ratio: null, lowSamples: 0 }, lowRequestSamples: 0, lowTokenSamples: 0 };
    assert.deepEqual(summarizeRateLimitHeadroom([], { thresholdRatio: 0.5 }), nothing);
    assert.deepEqual(summarizeRateLimitHeadroom([{}, {}], { thresholdRatio: 0.5 }), nothing);
  });

  test("the threshold is inclusive, and at 0 only a limit that is used up is low", () => {
    const records = [headers("100", "50", "100", "0"), headers("100", "51", "100", "1")];
    assert.deepEqual((({ lowRequestSamples, lowTokenSamples }) => [lowRequestSamples, lowTokenSamples])(summarizeRateLimitHeadroom(records, { thresholdRatio: 0.5 })), [1, 2]);
    assert.deepEqual((({ lowRequestSamples, lowTokenSamples }) => [lowRequestSamples, lowTokenSamples])(summarizeRateLimitHeadroom(records, { thresholdRatio: 0 })), [0, 1]);
  });

  test("a share above 1 is kept as it is here, and the tenth percentile is of the shares", () => {
    const records = Array.from({ length: 10 }, (_, index) => headers("100", String(100 - index * 10), "10", "25"));
    assert.deepEqual(summarizeRateLimitHeadroom(records, { thresholdRatio: 0.2 }), {
      thresholdRatio: 0.2,
      requests: { samples: 10, minRatio: 0.1, p10Ratio: 0.1, lowSamples: 2 },
      tokens: { samples: 10, minRatio: 2.5, p10Ratio: 2.5, lowSamples: 0 },
      lowRequestSamples: 2,
      lowTokenSamples: 0,
    });
  });
});
