import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { redactDiagnostic } from "../load/diagnostics-lib.ts";
import { dig, isRecord } from "../load/json-lib.ts";
import { summarizeServerErrorCauses, zeroCapacityEnvelope } from "../load/rejection-lib.ts";
import { blindBackoffMs, chooseRetryDelay, hintedBackoffMs, numericHeader, retryHintMs } from "../load/retry-policy.ts";

const response = (headers: Record<string, string> = {}) => ({ headers: new Headers(headers) });

describe("json-lib", () => {
  test("isRecord accepts objects and arrays and nothing else", () => {
    assert.equal(isRecord({}), true);
    assert.equal(isRecord([]), true);
    for (const value of [null, undefined, 0, "text", true]) assert.equal(isRecord(value), false);
  });

  test("dig reads a nested field like an optional chain", () => {
    const body = { error: { detail: { tokenBudget: { budget: 0 } }, list: [{ id: "a" }] } };
    assert.equal(dig(body, "error", "detail", "tokenBudget", "budget"), 0);
    assert.equal(dig(body, "error", "list", "0", "id"), "a");
    assert.equal(dig(body), body);
    assert.equal(dig(body, "error", "missing", "deeper"), undefined);
  });

  test("dig yields undefined through anything that is not an object", () => {
    assert.equal(dig(null, "error"), undefined);
    assert.equal(dig(undefined, "error"), undefined);
    assert.equal(dig("text", "length"), undefined);
    assert.equal(dig({ choices: "abc" }, "choices", "0", "delta"), undefined);
    assert.equal(dig(7, "toFixed"), undefined);
  });
});

describe("redactDiagnostic", () => {
  test("replaces every listed secret, longest first", () => {
    assert.equal(redactDiagnostic("prefix: abcdef", ["abcdef"]), "prefix: [REDACTED]");
    assert.equal(redactDiagnostic("key abc and abcdef", ["abc", "abcdef"]), "key [REDACTED] and [REDACTED]");
    assert.equal(redactDiagnostic("nothing secret", ["", null, undefined]), "nothing secret");
  });

  test("redacts bearer tokens and credential fields it was not told about", () => {
    assert.equal(redactDiagnostic("authorization: Bearer abc.def-ghi rest"), "authorization: Bearer [REDACTED] rest");
    assert.equal(
      redactDiagnostic('{"apiKey":"k-1","note":"kept","password":"p"}'),
      '{"apiKey":"[REDACTED]","note":"kept","password":"[REDACTED]"}',
    );
  });

  test("serializes a value that is not a string before redacting it", () => {
    assert.equal(redactDiagnostic({ secret: "s3", id: 4 }), '{\n  "secret": "[REDACTED]",\n  "id": 4\n}');
    assert.equal(redactDiagnostic({ token: "tok-1" }, ["tok-1"]), '{\n  "token": "[REDACTED]"\n}');
  });
});

describe("zeroCapacityEnvelope", () => {
  test("is true only for zero concurrency, zero queue and a zero or absent token budget", () => {
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 0 }), true, "concurrency-only pools");
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0 }), true);
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 0, tokenBudget: { budget: 0 } }), true);
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 0, tokenBudget: null }), true);
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 2 }), false);
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, maxQueue: 0, tokenBudget: { budget: 1 } }), false);
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 0, tokenBudget: 5 }), false);
    assert.equal(zeroCapacityEnvelope({ maxQueue: 0, tokenBudget: { budget: 0 } }), false, "absent concurrency is not zero");
    assert.equal(zeroCapacityEnvelope({ maxConcurrent: 8, maxQueue: 0 }), false);
  });

  test("is false for anything that is not a detail object", () => {
    for (const detail of [null, undefined, "detail", 0]) assert.equal(zeroCapacityEnvelope(detail), false);
  });
});

describe("summarizeServerErrorCauses", () => {
  test("counts by cause code, then error type, then status", () => {
    const counts = summarizeServerErrorCauses([
      { status: 502, body: JSON.stringify({ error: { type: "upstream_error", cause: { code: "ECONNRESET" } } }) },
      { status: 502, body: JSON.stringify({ error: { type: "upstream_error", cause: { code: "ECONNRESET" } } }) },
      { status: 500, body: JSON.stringify({ error: { cause: { code: "ETIMEDOUT" } } }) },
      { status: 503, body: JSON.stringify({ error: { type: "overloaded" } }) },
      { status: 504, body: "gateway timeout" },
      { body: "" },
      {},
    ]);
    assert.deepEqual(counts, {
      "upstream_error:ECONNRESET": 2,
      "error:ETIMEDOUT": 1,
      overloaded: 1,
      http_504: 1,
      http_unknown: 2,
    });
    assert.equal(Object.isFrozen(counts), true);
  });

  test("treats a missing list as empty", () => {
    assert.deepEqual(summarizeServerErrorCauses(undefined), {});
    assert.deepEqual(summarizeServerErrorCauses(null), {});
    assert.deepEqual(summarizeServerErrorCauses([]), {});
  });
});

describe("retry policy", () => {
  test("numericHeader reads a non-negative number or nothing", () => {
    assert.equal(numericHeader(response({ "retry-after": "2" }), "retry-after"), 2);
    assert.equal(numericHeader(response({ "retry-after": "0" }), "retry-after"), 0);
    assert.equal(numericHeader(response({ "retry-after": " " }), "retry-after"), null);
    assert.equal(numericHeader(response({ "retry-after": "-1" }), "retry-after"), null);
    assert.equal(numericHeader(response({ "retry-after": "soon" }), "retry-after"), null);
    assert.equal(numericHeader(response(), "retry-after"), null);
    assert.equal(numericHeader(undefined, "retry-after"), null);
    assert.equal(numericHeader({}, "retry-after"), null);
  });

  test("retryHintMs prefers milliseconds and scales seconds", () => {
    assert.equal(retryHintMs(response({ "x-admission-retry-after-ms": "900", "retry-after": "2" })), 900);
    assert.equal(retryHintMs(response({ "retry-after": "2" })), 2000);
    assert.equal(retryHintMs(response()), null, "absent headers are not a zero hint");
    assert.equal(retryHintMs(response({ "retry-after": new Date(0).toUTCString() })), null, "an HTTP date is ignored");
    assert.equal(retryHintMs(undefined), null);
    assert.equal(retryHintMs(null), null);
  });

  test("blind backoff doubles per attempt and scales with jitter", () => {
    assert.equal(blindBackoffMs(250, 0, 1), 250);
    assert.equal(blindBackoffMs(250, 2, 1), 1000);
    assert.equal(blindBackoffMs(250, 1, 0.5), 250);
  });

  test("a hint is a floor under the blind backoff, with bounded jitter", () => {
    assert.equal(hintedBackoffMs(20, 0, 1, 900), 910);
    assert.equal(hintedBackoffMs(20, 0, 0.5, 900), 900);
    assert.equal(hintedBackoffMs(250, 3, 1, 100), 2000, "the blind wait wins when it is longer");
  });

  test("chooseRetryDelay reports which policy decided the wait", () => {
    const hinted = chooseRetryDelay({
      response: response({ "x-admission-retry-after-ms": "900" }), honorRetryHints: true, baseMs: 20, attempt: 0, jitter: 1,
    });
    assert.deepEqual(hinted, { kind: "hinted", waitMs: 910, blindMs: 20, hintMs: 900, applied: true });
    const unmoved = chooseRetryDelay({
      response: response({ "x-admission-retry-after-ms": "1" }), honorRetryHints: true, baseMs: 250, attempt: 2, jitter: 1,
    });
    assert.deepEqual(unmoved, { kind: "hinted", waitMs: 1000, blindMs: 1000, hintMs: 1, applied: false });
    const ignored = chooseRetryDelay({
      response: response({ "x-admission-retry-after-ms": "900" }), honorRetryHints: false, baseMs: 20, attempt: 0, jitter: 1,
    });
    assert.deepEqual(ignored, { kind: "blind", waitMs: 20, blindMs: 20, hintMs: null, applied: false });
    const absent = chooseRetryDelay({ response: undefined, honorRetryHints: true, baseMs: 20, attempt: 1, jitter: 1.5 });
    assert.deepEqual(absent, { kind: "blind", waitMs: 60, blindMs: 60, hintMs: null, applied: false });
  });
});
