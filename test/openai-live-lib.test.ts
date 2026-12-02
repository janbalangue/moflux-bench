import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  conservativeSpend,
  isFiniteNumber,
  parseStream,
  percentile,
  promptFor,
  summarizeArm,
} from "../demo/openai-live-lib.ts";
import type { LiveRecord } from "../demo/openai-live-lib.ts";
import { sse } from "./support.ts";

// Every expected value here was recorded from these functions as they stood in the JavaScript openai-live script at v0.54.0.

/** A streamed response delivered `size` bytes at a time. */
function chunked(text: string, size: number): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
      controller.close();
    },
  }));
}

const responsesBody = sse(
  { type: "response.output_text.delta", delta: "moflux-" },
  { type: "response.output_text.delta", delta: "1-ok" },
  { type: "response.completed", response: { usage: { input_tokens: 23, output_tokens: 9 } } },
  "[DONE]",
);
const chatBody = sse(
  { choices: [{ delta: { content: "moflux-1-ok" } }] },
  { choices: [], usage: { prompt_tokens: 21, completion_tokens: 7 } },
  "[DONE]",
);

describe("promptFor", () => {
  test("names the pair twice, so both arms of a pair are sent the same text", () => {
    assert.equal(promptFor(1), "MoFlux live benchmark pair 1. Reply with exactly: moflux-1-ok");
    assert.equal(promptFor(1000), "MoFlux live benchmark pair 1000. Reply with exactly: moflux-1000-ok");
  });
});

describe("conservativeSpend", () => {
  const pricing = { input: 0.2, output: 1.2 };

  test("charges every call its longest prompt in bytes, a 256-token envelope and its whole output allowance", () => {
    assert.deepEqual(conservativeSpend({ requestsPerArm: 8, maxOutputTokens: 32, pricing }),
      { conservativeInputTokensPerCall: 317, plannedCalls: 16, worstCaseUsd: 0.0016288000000000001 });
  });

  test("the prompt grows with the digits of the last pair", () => {
    assert.deepEqual(conservativeSpend({ requestsPerArm: 100, maxOutputTokens: 32, pricing }),
      { conservativeInputTokensPerCall: 321, plannedCalls: 200, worstCaseUsd: 0.02052 });
    assert.deepEqual(conservativeSpend({ requestsPerArm: 1000, maxOutputTokens: 32, pricing }),
      { conservativeInputTokensPerCall: 323, plannedCalls: 2000, worstCaseUsd: 0.20600000000000002 });
  });

  test("a free model costs nothing however many calls are planned", () => {
    assert.equal(conservativeSpend({ requestsPerArm: 1000, maxOutputTokens: 1024, pricing: { input: 0, output: 0 } }).worstCaseUsd, 0);
  });
});

describe("parseStream", () => {
  test("a Responses stream: text deltas, then the usage the completed event reports", async () => {
    const read = await parseStream(chunked(responsesBody, 7), performance.now(), "responses");
    assert.deepEqual({ ...read, ttftMs: null }, { ttftMs: null, promptTokens: 23, completionTokens: 9, textChars: 11 });
    assert.ok(isFiniteNumber(read.ttftMs) && read.ttftMs >= 0, "the first text sets the time to first token");
  });

  test("a Chat Completions stream: content deltas, then the final usage frame", async () => {
    const read = await parseStream(chunked(chatBody, 7), performance.now(), "chat-completions");
    assert.deepEqual({ ...read, ttftMs: null }, { ttftMs: null, promptTokens: 21, completionTokens: 7, textChars: 11 });
    assert.ok(isFiniteNumber(read.ttftMs));
  });

  test("the result does not depend on how the bytes were split", async () => {
    for (const size of [1, 7, 100_000]) {
      const read = await parseStream(chunked(responsesBody, size), 0, "responses");
      assert.deepEqual([read.promptTokens, read.completionTokens, read.textChars], [23, 9, 11], `chunks of ${size}`);
    }
  });

  test("a stream read as the other API has neither text nor usage", async () => {
    const empty = { ttftMs: null, promptTokens: null, completionTokens: null, textChars: 0 };
    assert.deepEqual(await parseStream(chunked(chatBody, 7), 0, "responses"), empty);
    assert.deepEqual(await parseStream(chunked(responsesBody, 7), 0, "chat-completions"), empty);
  });

  test("usage without text leaves the time to first token unset", async () => {
    const body = sse({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 0 } } });
    assert.deepEqual(await parseStream(chunked(body, 7), 0, "responses"),
      { ttftMs: null, promptTokens: 5, completionTokens: 0, textChars: 0 });
  });

  test("text without usage leaves the token counts unset", async () => {
    const read = await parseStream(chunked(sse({ type: "response.output_text.delta", delta: "hello" }), 7), 0, "responses");
    assert.deepEqual([read.promptTokens, read.completionTokens, read.textChars], [null, null, 5]);
  });

  test("the last usage reported wins", async () => {
    const body = sse(
      { type: "response.output_text.delta", delta: "a" },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } },
      { type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 4 } } },
    );
    const read = await parseStream(chunked(body, 7), 0, "responses");
    assert.deepEqual([read.promptTokens, read.completionTokens, read.textChars], [3, 4, 1]);
  });

  test("frames that are not JSON, comments, other fields and empty data lines are skipped", async () => {
    const body = `data: {not json\n\n: comment\n\nevent: x\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\r\ndata:\n\ndata: [DONE]\n\n`;
    const read = await parseStream(chunked(body, 7), 0, "responses");
    assert.deepEqual([read.promptTokens, read.completionTokens, read.textChars], [null, null, 2]);
  });

  test("a frame the stream ended in the middle of is not read", async () => {
    const body = `${sse({ type: "response.output_text.delta", delta: "kept" })}data: ${JSON.stringify({ type: "response.output_text.delta", delta: "dropped" })}`;
    assert.equal((await parseStream(chunked(body, 7), 0, "responses")).textChars, 4);
  });

  test("an empty stream and a response without a body read as nothing", async () => {
    const empty = { ttftMs: null, promptTokens: null, completionTokens: null, textChars: 0 };
    assert.deepEqual(await parseStream(chunked("", 7), 0, "responses"), empty);
    assert.deepEqual(await parseStream(new Response(null), 0, "responses"), empty);
  });
});

describe("percentile", () => {
  test("is the nearest rank over the finite values, rounded to two places", () => {
    const tenths = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    assert.equal(percentile(tenths, 0.5), 50);
    assert.equal(percentile(tenths, 0.95), 100);
    assert.equal(percentile([1.234, 5.678, 9.1011], 0.5), 5.68);
    assert.equal(percentile([3, 1, 2], 0), 1);
    assert.equal(percentile([3, 1, 2], 1), 3);
  });

  test("ignores what is not a finite number, and is null when nothing is left", () => {
    assert.equal(percentile([NaN, 4, Infinity, 2, "3", null, undefined, -1], 0.5), 2);
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile(["a", null], 0.95), null);
  });

  test("a quantile outside 0 to 1 is held to the first or the last value", () => {
    assert.equal(percentile([3, 1, 2], -1), 1);
    assert.equal(percentile([3, 1, 2], 2), 3);
  });
});

describe("summarizeArm", () => {
  const success = (extra: Partial<LiveRecord> = {}): LiveRecord =>
    ({ ok: true, ttftMs: 120.5, latencyMs: 900.25, promptTokens: 21, completionTokens: 7, actualCostUsd: 0.0000126, ...extra });

  test("counts, percentiles over the successes, token totals and the measured cost", () => {
    const records = [success(), success({ ttftMs: 80, latencyMs: 700, actualCostUsd: 0.00002 }), success({ ttftMs: 300.129, latencyMs: 1500.555 })];
    assert.deepEqual(summarizeArm(records), {
      requests: 3,
      success: 3,
      failures: 0,
      successRate: 1,
      ttftMs: { p50: 120.5, p95: 300.13 },
      latencyMs: { p50: 900.25, p95: 1500.56 },
      promptTokens: 63,
      completionTokens: 21,
      actualCostUsd: 0.0000452,
    });
  });

  test("a failed request counts as a request and contributes nothing else", () => {
    const records = [success(), { ok: false }, success({ promptTokens: null, completionTokens: 9 }), { ok: false }];
    assert.deepEqual(summarizeArm(records), {
      requests: 4,
      success: 2,
      failures: 2,
      successRate: 0.5,
      ttftMs: { p50: 120.5, p95: 120.5 },
      latencyMs: { p50: 900.25, p95: 900.25 },
      promptTokens: 21,
      completionTokens: 16,
      actualCostUsd: 0.0000252,
    });
  });

  test("the cost is unknown as soon as one success has none", () => {
    assert.equal(summarizeArm([success(), success({ actualCostUsd: undefined })]).actualCostUsd, null);
    assert.equal(summarizeArm([success(), success({ actualCostUsd: NaN })]).actualCostUsd, null);
  });

  test("no requests, and no successes, are a rate of zero with no percentiles", () => {
    const nothing = { success: 0, successRate: 0, ttftMs: { p50: null, p95: null }, latencyMs: { p50: null, p95: null }, promptTokens: 0, completionTokens: 0, actualCostUsd: 0 };
    assert.deepEqual(summarizeArm([]), { requests: 0, failures: 0, ...nothing });
    assert.deepEqual(summarizeArm([{ ok: false }, { ok: false }]), { requests: 2, failures: 2, ...nothing });
  });
});

describe("isFiniteNumber", () => {
  test("is true for a finite number only", () => {
    assert.deepEqual([0, -1.5, NaN, Infinity, "1", null, undefined].map(isFiniteNumber), [true, true, false, false, false, false, false]);
  });
});
